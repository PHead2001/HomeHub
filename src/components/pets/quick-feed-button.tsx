'use client';

import * as React from 'react';
import { Clock, CloudOff, Loader2, Utensils } from 'lucide-react';
import { isPendingEntry } from './pending-sync';
import { Button, type ButtonProps } from '@/components/ui/button';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { playFeedback } from '@/lib/feedback';
import { ShortcutHint } from '@/components/ui/shortcut-hint';
import { useAuth } from '@/hooks/use-auth';
import { feedingHeadline, formatPortion, type FeedingEntry, type FeedingPlan, type FeedingStatus, type QuickFeedFood } from '@/lib/pets/care';
import type { KnownFeedings } from '@/lib/pets/feed-decision';
import { earlierDayOf } from '@/lib/pets/feed-earlier';
import { newFeedOpId } from '@/lib/pets/feed-plan';
import { feedTarget, formatClock, type MealStatus, type planForDay } from '@/lib/pets/meal-plan';
import type { FeedPetResult } from '@/lib/pets/feed-operation';
import type { FoodType } from '@/lib/pets/types';
import { cn } from '@/lib/utils';
import { usePointerFine } from './use-pets-layout';
import { FeedAgainDialog, useFeedAction, type FeedAction, type FeedSuccess } from './use-feed-action';
import { FeedEarlierDialog, type FeedEarlierChoice } from './feed-earlier-dialog';
import { FeedPressFill, useFeedPress } from './feed-press';
import { useNow } from './use-now';
import styles from './pets.module.css';

const PAWS = [
  { x: '-34px', y: '-30px', r: '-20deg' },
  { x: '-12px', y: '-42px', r: '-6deg' },
  { x: '12px', y: '-44px', r: '8deg' },
  { x: '34px', y: '-30px', r: '22deg' },
  { x: '0px', y: '-24px', r: '0deg' },
];

export function PawBurst({ className }: { className?: string }) {
  return (
    <span className={cn(styles.burst, className)} aria-hidden data-testid="paw-burst">
      {PAWS.map((paw, index) => (
        <svg
          key={index}
          viewBox="0 0 24 24"
          className={cn(styles.paw, 'fill-primary')}
          style={{ '--paw-x': paw.x, '--paw-y': paw.y, '--paw-rotate': paw.r, animationDelay: `${index * 30}ms` } as React.CSSProperties}
        >
          <ellipse cx="12" cy="15.5" rx="5" ry="4.2" />
          <circle cx="5.5" cy="9.5" r="2.2" />
          <circle cx="9.5" cy="5.5" r="2.2" />
          <circle cx="14.5" cy="5.5" r="2.2" />
          <circle cx="18.5" cy="9.5" r="2.2" />
        </svg>
      ))}
    </span>
  );
}

export type QuickFeedOptions = {
  petId: string;
  petName: string;
  plan: FeedingPlan;
  /**
   * The shared status (PE-22h): with meal slots the feed is for the target slot
   * ("Feed dinner · 1 can") and logs that slot's portion (PE-22c/d). Null while
   * loading or unavailable (the legacy plan's portion is shown).
   */
  meal?: MealStatus | null;
  /** Today's status; null when it could not be loaded (no goal or celebration claims then). */
  status: FeedingStatus | null;
  /** Food type to log (`quickFeedFood`): not ready while the feeding history loads. */
  food: QuickFeedFood;
  /** Last feed and today's count from the loaded logs (the check's fallback while a pet has no feeding state). */
  known?: KnownFeedings | null;
  /** The pet's plan source, for "When did <pet> eat?" (the meal a chosen time counts for). */
  pet?: Parameters<typeof planForDay>[0];
  /** The loaded feedings (null while loading or unavailable), for the same. */
  logs?: FeedingEntry[] | null;
};

/** "When did <pet> eat?" on a feed controller: the dialog's open state and its save. */
export type EarlierFeedController = {
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Logs one feeding at the chosen time through the shared feed operation (`opId`: one dialog, one feeding). */
  feedAt: (choice: FeedEarlierChoice, opId?: string | null) => Promise<FeedPetResult | null>;
};

/** Where a feeding was started (the paw burst plays from that control): the Feed button. */
export type FeedSource = 'tap';

/** Focuses the pet's Feed button (`data-feed-button`), when it is on the page. */
function focusFeedButton(petId: string) {
  if (typeof document === 'undefined') return;
  const id = typeof CSS !== 'undefined' ? CSS.escape(petId) : petId;
  document.querySelector<HTMLButtonElement>(`[data-feed-button="${id}"]:not([disabled])`)?.focus();
}

export type QuickFeedController = {
  /** The member may log feedings (`pets.addLogs`). */
  allowed: boolean;
  saving: boolean;
  portion: string;
  /** The meal and portion the button names ("dinner · 0.5 cans"; the portion alone without slots). */
  label: string;
  /** The meal slot a feed now is for ("Dinner"), null without slots or on an off-day. */
  slotName: string | null;
  /** Food type the feeding is logged with (the latest feeding's, else Dry). */
  foodType: FoodType;
  /** False until the feeding history has loaded; `feed` does nothing until then. */
  ready: boolean;
  /** Dry is used because the history could not be read. */
  foodFallback: boolean;
  /** Which control shows the paw burst, and a key that restarts it. */
  burst: { key: number; source: FeedSource } | null;
  /** The shared feed operation's UI state ("Feed again?" prompt, accept, cancel). */
  action: FeedAction;
  /** Focuses this pet's Feed button: after "Feed again?" closes and after Undo (PE-20e). */
  returnFocus: () => void;
  /** Logs one feeding, or opens "Feed again?"; resolves with the operation's result (null when nothing ran). */
  feed: (source: FeedSource) => Promise<FeedPetResult | null>;
  /** "When did <pet> eat?" (press and hold Feed, the clock button, right-click, Shift+Enter, the actions menu). */
  earlier?: EarlierFeedController;
};

/**
 * The quick feeding behind one-tap feeding and the `?feed=1`
 * confirm (H09): logs the planned portion with the latest food type through the
 * shared feed operation (`feedPet`, via `useFeedAction`), which first checks
 * whether someone fed the pet in the last 90 minutes or today is complete and
 * then asks "Feed again?". On success it plays opt-in feedback, starts the paw
 * burst (never under reduced motion), and the toast offers Undo for 10 s to
 * everyone who can log. A call while a feeding is saving is ignored.
 */
export function useQuickFeed({ petId, petName, plan, meal, food, known }: QuickFeedOptions): QuickFeedController {
  const { foodType, ready, fallback: foodFallback } = food;
  const reducedMotion = useReducedMotion();
  const [burst, setBurst] = React.useState<QuickFeedController['burst']>(null);
  const sourceRef = React.useRef<FeedSource>('tap');
  const { household } = useAuth();
  const timeZone = household?.timeZone ?? null;
  // The last earlier-time choice, for the toast (also when Retry runs it again).
  const earlierRef = React.useRef<FeedEarlierChoice | null>(null);
  const [earlierOpen, setEarlierOpen] = React.useState(false);
  const returnFocus = React.useCallback(() => focusFeedButton(petId), [petId]);
  // With slots the target slot's portion; the operation re-checks the slot and logs its portion.
  const target = meal ? feedTarget(meal) : { label: formatPortion(plan.amount, plan.unit), slotName: null, amount: plan.amount, unit: plan.unit };
  const portion = formatPortion(target.amount, target.unit);
  // Today's count comes from the operation's committed state, not from this device's view.
  const reachedGoal = (result: FeedSuccess) => result.status === 'saved' && (result.slot
    ? Boolean(result.mealsComplete)
    : Boolean(plan.perDay) && result.countToday === plan.perDay);
  const action = useFeedAction(petId, petName, {
    onFed: (result) => {
      playFeedback(reachedGoal(result) ? 'celebrate' : 'complete');
      if (!reducedMotion) setBurst({ key: Date.now(), source: sourceRef.current });
    },
    describe: (result) => {
      const earlier = earlierRef.current;
      if (earlier?.backdatedAt) {
        // A chosen earlier time: when, and the meal and portion it counts for (household zone).
        const day = earlierDayOf(earlier.at, new Date(), timeZone);
        const when = `${day === 'yesterday' ? 'yesterday ' : ''}at ${formatClock(earlier.at, timeZone)}`;
        return {
          title: `${petName} fed ${when}`,
          description: `${earlier.slotName ? `${earlier.slotName}: ` : earlier.extra ? 'Extra feeding: ' : ''}${formatPortion((result.portion ?? earlier.portion).amount, (result.portion ?? earlier.portion).unit)} logged.`,
        };
      }
      // What was actually written: the slot and portion the operation chose.
      const logged = result.portion ? formatPortion(result.portion.amount, result.portion.unit) : portion;
      const meal = result.slot ? `${result.slot.name}: ` : '';
      return {
        title: reachedGoal(result) ? `${petName} is all fed for today` : `${petName} fed`,
        description: foodFallback ? `${meal}${logged} of dry food logged (last feeding unavailable).` : `${meal}${logged} logged.`,
      };
    },
    returnFocus,
  });
  const { allowed, run, saving } = action;

  React.useEffect(() => {
    if (!burst) return;
    const timer = window.setTimeout(() => setBurst(null), 1100);
    return () => window.clearTimeout(timer);
  }, [burst]);

  const feed = React.useCallback(async (source: FeedSource) => {
    // Never log before the history says which food the pet eats.
    if (!allowed || !ready || saving) return null;
    sourceRef.current = source;
    earlierRef.current = null;
    return run({ portion: { amount: target.amount, unit: target.unit }, portionFromSlot: true, food: foodType, known });
  }, [allowed, ready, saving, run, target.amount, target.unit, foodType, known]);

  const feedAt = React.useCallback(async (choice: FeedEarlierChoice, opId?: string | null) => {
    if (!allowed || !ready || saving) return null;
    sourceRef.current = 'tap';
    earlierRef.current = choice;
    // The operation logs the planned portion (portionFromSlot): for a backdated entry the plan in
    // force at the chosen time, for a live one (within a minute of now) the meal Feed would pick;
    // `choice.portion` is only the fallback when the plan says nothing.
    return run(
      { portion: choice.portion, portionFromSlot: true, food: foodType, known, ...(choice.backdatedAt ? { backdatedAt: choice.backdatedAt } : {}) },
      opId ? { opId } : undefined,
    );
  }, [allowed, ready, saving, run, foodType, known]);
  const earlier = React.useMemo<EarlierFeedController>(() => ({ open: earlierOpen, setOpen: setEarlierOpen, feedAt }), [earlierOpen, feedAt]);

  return { allowed, saving, portion, label: target.label, slotName: target.slotName, foodType, ready, foodFallback, burst, action, feed, returnFocus, earlier };
}

/**
 * The confirm step of the "Log feeding" home-screen shortcut (`/pets?feed=1`):
 * names the pet, portion and food type with the last feeding ("Fed 12 min ago by
 * Sam"), and logs only on "Log feeding". A launcher shortcut never logs silently;
 * the Feed button itself is one tap. When the shared operation asks "Feed
 * again?", the question replaces the step in place (Feed again / Cancel).
 */
export function FeedConfirmPanel({
  petName,
  quick,
  onDone,
  titleId,
  lastFed,
}: {
  petName: string;
  quick: QuickFeedController;
  onDone: () => void;
  titleId: string;
  /** "Fed 12 min ago by Sam", when known. */
  lastFed?: string | null;
}) {
  const { action } = quick;
  if (action.prompt) {
    return (
      <div className="space-y-3" data-testid="feed-again-inline">
        <p id={titleId} role="alert" className="text-sm text-foreground">{action.prompt}</p>
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            className="flex-1"
            disabled={quick.saving}
            onClick={async () => {
              const result = await action.acceptPrompt();
              if (result && result.status !== 'needsConfirm') onDone();
            }}
          >
            {quick.saving ? <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" /> : <Utensils aria-hidden className="mr-2 h-4 w-4" />}
            Feed again
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => { action.cancelPrompt(); onDone(); }}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {quick.ready ? (
        <p id={titleId} className="break-words text-sm text-foreground">
          Log <span className="font-semibold">{quick.portion}</span> of {quick.foodType.toLowerCase()} food for{' '}
          <span className="font-semibold">{petName}</span>{quick.slotName ? `'s ${quick.slotName.toLowerCase()}` : ''}?
          {lastFed && <span className="mt-1 block text-xs text-muted-foreground" data-testid="feed-confirm-last-fed">{lastFed}</span>}
          {quick.foodFallback && (
            <span className="mt-1 block text-xs text-muted-foreground">The last feeding couldn&apos;t be loaded, so this logs dry food.</span>
          )}
        </p>
      ) : (
        <p id={titleId} className="flex items-center gap-2 text-sm text-muted-foreground" role="status" data-testid="feed-confirm-loading">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Checking {petName}&apos;s last feeding…
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          className="flex-1"
          disabled={quick.saving || !quick.ready}
          onClick={async () => {
            const result = await quick.feed('tap');
            // Stays open for "Feed again?" and after a failure (the toast offers Retry).
            if (result && result.status !== 'needsConfirm') onDone();
          }}
        >
          {quick.saving ? <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" /> : <Utensils aria-hidden className="mr-2 h-4 w-4" />}
          Log feeding
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export type QuickFeedButtonProps = QuickFeedOptions & {
  /** A controller shared with the card (its actions menu opens Feed earlier); without one the button owns its own. */
  controller?: QuickFeedController;
  /** Id of the text describing the button (the pet's fed status) for `aria-describedby`. */
  describedBy?: string;
  className?: string;
  size?: ButtonProps['size'];
  variant?: ButtonProps['variant'];
  /** A short "Feed" label (phone rows, PE-13a); the accessible name keeps the portion. */
  compact?: boolean;
};

/**
 * One-tap feeding at the planned portion (section 3 Pets, H09): the tap logs at
 * once and the toast confirms what was logged, with Undo for 10 s for everyone
 * who can log; pressing and holding it (touch, pen) opens Feed earlier. The tap
 * asks first only when the shared operation's last-fed check says so ("Sam fed
 * Rex 12 min ago. Feed again?", in `FeedAgainDialog`), and the
 * "Log feeding" home-screen shortcut always asks (`FeedPickerDialog`), because
 * nothing on a pet was tapped there. The full form stays on the pet page behind
 * "Log with details".
 */
export function QuickFeedButton({ controller, describedBy, className, size, variant = 'default', compact, ...options }: QuickFeedButtonProps) {
  const own = useQuickFeed(options);
  const quick = controller ?? own;
  // The keyboard hint ("Log a feeding from anywhere  F") only with a mouse or trackpad (PE-12d, as HP-19a).
  const fine = usePointerFine();
  const { household } = useAuth();
  const now = useNow();
  const hintId = React.useId();
  const earlier = quick.earlier;
  // One dialog is one feeding: its operation id is made when it opens and reused by every save from it.
  const opIdRef = React.useRef<string | null>(null);
  const earlierOpen = Boolean(earlier?.open);
  React.useEffect(() => {
    if (earlierOpen) opIdRef.current = newFeedOpId();
  }, [earlierOpen]);
  const pressEnabled = Boolean(earlier) && quick.allowed && quick.ready && !quick.saving;
  const { press, handlers } = useFeedPress({ enabled: pressEnabled, onHold: () => earlier?.setOpen(true) });

  if (!quick.allowed) return null;

  // Desktop (fine pointer): a split button, Feed plus a clock that chooses the time; on touch the
  // clock stays where there is room (cards, the pet page) and the compact phone rows rely on the hold.
  const clock = Boolean(earlier) && (fine || !compact);
  // Feeds this device sent or holds that the server has not confirmed (the pending entries, EH-23).
  const pendingFeeds = (options.logs ?? []).filter(isPendingEntry).length;
  const timeZone = household?.timeZone ?? null;

  const button = (
      <Button
        data-feed-button={options.petId}
        data-press-phase={press.phase}
        type="button"
        size={size}
        variant={variant}
        className={cn('w-full min-w-0 select-none [-webkit-touch-callout:none] [touch-action:manipulation]', clock && 'rounded-r-none')}
        onClick={() => void quick.feed('tap')}
        disabled={quick.saving || !quick.ready}
        aria-label={`Feed ${options.petName}, ${quick.label.replace(' · ', ', ')}`}
        aria-describedby={[describedBy, earlier ? hintId : null].filter(Boolean).join(' ') || undefined}
        {...(earlier ? handlers : {})}
      >
        {quick.saving ? <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" /> : <Utensils aria-hidden className="mr-2 h-4 w-4" />}
        {compact ? <span className="min-w-0 truncate">Feed</span> : (
          // "Feed" never truncates: the meal and portion show whole when they fit on the button's
          // one line, else wrap onto a clipped second line and drop out (the accessible name keeps them).
          <span className="flex h-5 min-w-0 flex-wrap items-center gap-x-1 overflow-hidden leading-5" data-feed-label>
            <span className="shrink-0">Feed</span>
            <span className="whitespace-nowrap">{quick.label === quick.portion ? ` · ${quick.portion}` : ` ${quick.label}`}</span>
          </span>
        )}
        <FeedPressFill press={press} />
      </Button>
  );

  return (
    <span className={cn('relative inline-flex', className)}>
      <span className="flex w-full min-w-0">
        {fine ? <ShortcutHint shortcut="log-feeding" label="Log a feeding from anywhere">{button}</ShortcutHint> : button}
        {clock && earlier && (
          <Button
            type="button"
            size="icon"
            variant={variant}
            className={cn('h-[var(--target-min)] w-[var(--target-min)] shrink-0 rounded-l-none border-l', variant === 'default' ? 'border-primary-foreground/30' : 'border-border')}
            aria-label={`Choose feeding time for ${options.petName}`}
            title={fine ? 'Fed earlier? Choose the time' : undefined}
            data-feed-earlier={options.petId}
            disabled={quick.saving || !quick.ready}
            onClick={() => earlier.setOpen(true)}
          >
            <Clock aria-hidden />
          </Button>
        )}
      </span>
      {earlier && (
        <span id={hintId} className="sr-only">
          {fine
            ? `To log an earlier feeding, use the clock button, right-click Feed, or press Shift+Enter.`
            : `Press and hold Feed to log an earlier feeding.`}
        </span>
      )}
      {pendingFeeds > 0 && (
        // A feed this device has not had confirmed yet (on its way, or held offline; EH-23): an
        // honest pending mark over the button, outside the layout so no card or row reflows.
        <span
          role="status"
          className="pointer-events-none absolute -top-2 right-1 z-10 inline-flex items-center gap-1 rounded-full border bg-background px-1.5 text-[11px] font-medium leading-4 text-muted-foreground shadow-sm"
          data-testid="pet-pending-sync"
        >
          <CloudOff aria-hidden className="h-3 w-3" />
          {pendingFeeds === 1 ? 'Not synced yet' : `${pendingFeeds} not synced yet`}
        </span>
      )}
      {quick.burst?.source === 'tap' ? <PawBurst key={quick.burst.key} /> : null}
      <FeedAgainDialog action={quick.action} petName={options.petName} returnFocus={quick.returnFocus} />
      {earlier && (
        <FeedEarlierDialog
          open={earlier.open}
          onOpenChange={earlier.setOpen}
          petName={options.petName}
          timeZone={timeZone}
          pet={options.pet ?? null}
          logs={options.logs ?? null}
          fallbackPortion={{ amount: options.plan.amount, unit: options.plan.unit }}
          lastFed={options.status ? feedingHeadline(options.status, now, timeZone) : null}
          saving={quick.saving}
          onSave={async (choice) => (await earlier.feedAt(choice, opIdRef.current)) !== null}
          onCloseAutoFocus={(event) => { event.preventDefault(); quick.returnFocus(); }}
        />
      )}
    </span>
  );
}
