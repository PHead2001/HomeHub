'use client';

// Chores on a registered wall tablet (docs/modules/devices/README.md, "Tablet shell", Chores;
// docs/modules/chores/README.md; audit 3 CH3-1, CH3-5, CH3-6, CH3-8). Rows show their step
// progress ("0/3 steps") and open the chore's sheet (notes, steps as big tick boxes, Done after
// the last, who did it last and when); today's work is grouped with this tablet's room first;
// a compact "This week" strip and a short "+12 for Sam" after Done. Every write is a device
// action through the shell's `runAction` ("Who's here?" first, a PIN when the points-PIN
// setting asks): `chores.steps.tick` for one step, `chores.complete` for the last open step
// and Done (the photo-proof rule and the points apply there, once), `chores.take`, each with
// its Undo. The data are the uncapped section facts (`ChoreEntry.details`).

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Check, ChevronDown, ChevronRight, Flame, Hand, PartyPopper } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { useBackCloses } from '@/hooks/use-back-closes';
import { SPRING_UI } from '@/lib/motion';
import { playFeedback } from '@/lib/feedback';
import { cn } from '@/lib/utils';
import type { ChoreEntry } from '@/lib/dashboard/facts';
import { householdToday } from '@/lib/household-day';
import {
  choreGroups,
  doneReward,
  isDueNow,
  lastDoneLabel,
  openChoreEntry,
  settledSteps,
  shownSteps,
  type PendingStep,
  rewardLine,
  stepTapAction,
  stepsLabel,
  weekStrip,
} from '@/lib/devices/tablet-sections';
import type { RosterPerson } from '@/lib/devices/roster';
import { useTablet } from './tablet-context';
import { PersonFace } from './who-is-here';

/** How long "+12 for Sam" stays (it never blocks a tap or takes focus). */
export const REWARD_MS = 2500;

type ChoreScope = { open: (choreId: string) => void; celebrate: (line: string) => void };
const ChoreScopeContext = createContext<ChoreScope>({ open: () => undefined, celebrate: () => undefined });

/** The row a list shows: a section entry (with `details`) or a room's short entry. */
export type TabletChore = Pick<ChoreEntry, 'id' | 'task' | 'overdue' | 'assigneeKey'> & Partial<Pick<ChoreEntry, 'due' | 'details'>>;

/** Every open chore the section facts know (today's work, the week's, a room's undated ones), by id. */
const useOpenChore = (choreId: string | null): ChoreEntry | null => {
  const { data } = useTablet();
  return choreId ? openChoreEntry(data.sectionFacts ?? {}, choreId) : null;
};

/**
 * Done for one chore (`chores.complete`): after the server completed it, the celebration says
 * what it earned the person credited ("+12 for Sam", `doneReward` from the strip as it was
 * before the tap, so the daily cap counts what they had); nothing for a queued, uncertain,
 * already-done or refused completion.
 */
function useCompleteChore() {
  const { runAction, data } = useTablet();
  const { celebrate } = useContext(ChoreScopeContext);
  return useCallback(async (chore: TabletChore, options: { onReverted?: () => void } = {}) => {
    const before = weekStrip(data.sectionFacts ?? {});
    const outcome = await runAction({ capability: 'chores.complete', label: chore.task, intent: { choreId: chore.id }, onReverted: options.onReverted });
    const answer = (outcome.data ?? {}) as { outcome?: { status?: unknown; completion?: { completedByUid?: unknown; completedByName?: unknown } } };
    if (!outcome.ok || outcome.queued || outcome.uncertain || answer.outcome?.status !== 'completed') return outcome;
    const uid = typeof answer.outcome.completion?.completedByUid === 'string' ? answer.outcome.completion.completedByUid : '';
    const name = typeof answer.outcome.completion?.completedByName === 'string' ? answer.outcome.completion.completedByName : '';
    celebrate(rewardLine(chore.details ? doneReward(chore as ChoreEntry, uid, before) : { kind: 'none' }, name));
    playFeedback('complete');
    return outcome;
  }, [runAction, data.sectionFacts, celebrate]);
}

const actionButton = 'inline-flex min-h-12 min-w-12 items-center justify-center gap-2 rounded-lg border border-border px-4 text-base font-medium disabled:opacity-60';

/** Done and Take for one chore on the tablet ("Who's here?" first, a PIN when the points-PIN setting asks). */
function ChoreActions({ chore }: { chore: TabletChore }) {
  const { runAction } = useTablet();
  const complete = useCompleteChore();
  const [busy, setBusy] = useState<'complete' | 'take' | null>(null);
  const run = async (kind: 'complete' | 'take') => {
    if (busy) return;
    setBusy(kind);
    try {
      if (kind === 'complete') await complete(chore);
      else await runAction({ capability: 'chores.take', label: chore.task, intent: { choreId: chore.id } });
    } finally {
      setBusy(null);
    }
  };
  return (
    <span className="flex shrink-0 gap-2">
      {chore.assigneeKey === '' && (
        <button type="button" className={actionButton} disabled={busy !== null} onClick={() => void run('take')} aria-label={`Take ${chore.task}`} data-testid={`tablet-chore-take-${chore.id}`}>
          <Hand aria-hidden className="h-5 w-5" /> Take
        </button>
      )}
      <button type="button" className={cn(actionButton, 'border-primary/40 text-primary')} disabled={busy !== null} onClick={() => void run('complete')} aria-label={`Mark ${chore.task} done`} data-testid={`tablet-chore-done-${chore.id}`}>
        <Check aria-hidden className="h-5 w-5" /> Done
      </button>
    </span>
  );
}

/**
 * One chore row: its name (and the detail line) is a button that opens the chore's sheet
 * (CH3-8), with "0/3 steps" beside it (CH3-1); Take and Done are separate buttons (no nesting,
 * 48 px targets that never overlap).
 */
export function ChoreRow({ chore, detail }: { chore: TabletChore; detail: string }) {
  const { open } = useContext(ChoreScopeContext);
  const steps = chore.details ? stepsLabel(chore as ChoreEntry) : null;
  return (
    <li className="flex min-h-14 items-center justify-between gap-3 rounded-xl border border-border bg-card py-1 pl-1 pr-3" data-testid={`tablet-chore-${chore.id}`}>
      <button
        type="button"
        className="flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-2 text-left"
        onClick={() => open(chore.id)}
        aria-haspopup="dialog"
        data-testid={`tablet-chore-open-${chore.id}`}
      >
        <span className="min-w-0 flex-1">
          <span className="block text-lg font-medium">{chore.task}</span>
          {detail && <span className={cn('block text-sm', chore.overdue ? 'font-semibold text-destructive' : 'text-muted-foreground')}>{detail}</span>}
        </span>
        {chore.details?.noReward && (
          <span className="shrink-0 rounded-full bg-muted px-3 py-1 text-sm font-medium" data-testid={`tablet-chore-no-points-${chore.id}`}>No points</span>
        )}
        {steps && (
          <span className="shrink-0 rounded-full bg-muted px-3 py-1 text-sm font-medium tabular-nums" data-testid={`tablet-chore-steps-${chore.id}`}>{steps}</span>
        )}
        <ChevronRight aria-hidden className="h-5 w-5 shrink-0 text-muted-foreground" />
      </button>
      <ChoreActions chore={chore} />
    </li>
  );
}

const without = <T,>(pending: Record<string, T>, step: string) => {
  const next = { ...pending };
  delete next[step];
  return next;
};

/**
 * A chore's sheet on the tablet (CH3-8, CH3-1): what it is (rooms, who, when), its notes, its
 * steps as big tick boxes (face level, each with Undo; the last open one completes the chore,
 * as on the Chores page), Done after the steps, and who did it last and when. It follows the
 * live chore: a step ticked on a phone shows here, and a chore completed anywhere closes it.
 */
function TabletChoreSheet({ choreId, onClose }: { choreId: string; onClose: () => void }) {
  const { runAction, household } = useTablet();
  const entry = useOpenChore(choreId);
  const complete = useCompleteChore();
  // Each step's state while its own action is on its way (or waiting offline): shown while the
  // live chore still has the step as it was at the tap, and retired once the live chore has it
  // as asked, so a later change on a phone is shown as it is.
  const [pending, setPending] = useState<Record<string, PendingStep>>({});
  const [busy, setBusy] = useState<string | null>(null);
  useBackCloses(true, onClose);
  // Completed (here, on a phone, or by its last step) or gone: it leaves the open lists and the sheet closes.
  const seen = useRef(false);
  useEffect(() => {
    if (entry) seen.current = true;
    else if (seen.current) onClose();
  }, [entry, onClose]);
  if (!entry) return null;
  const details = entry.details;
  const live = details?.steps ?? [];
  // Retire what the live chore now confirms (during render, never in an effect: one more render, then none to retire).
  const settled = settledSteps(live, pending);
  if (settled.length > 0) {
    setPending((current) => settledSteps(live, current).reduce((next, name) => without(next, name), current));
  }
  const steps = shownSteps(live, pending);
  // The entry as the sheet shows it: the last-step decision counts this tablet's own changes still on their way (offline too).
  const shown: ChoreEntry = details ? { ...entry, details: { ...details, steps } } : entry;
  const due = isDueNow(entry);

  const tap = async (name: string, done: boolean) => {
    if (busy) return;
    const action = stepTapAction(shown, name, done);
    setBusy(name);
    setPending((current) => ({ ...current, [name]: { want: !done, from: done } }));
    try {
      // Either way, an action taken back (a queued one undone before it was sent included) clears this step's override.
      const outcome = action.capability === 'chores.complete'
        ? await complete(entry, { onReverted: () => setPending((current) => without(current, name)) })
        : await runAction({
          capability: 'chores.steps.tick',
          label: `${entry.task}: ${name}`,
          intent: { choreId: entry.id, step: name, done: action.done },
          onReverted: () => setPending((current) => without(current, name)),
        });
      if (!outcome.ok && !outcome.queued) setPending((current) => without(current, name));
    } finally {
      setBusy(null);
    }
  };

  const finish = async () => {
    if (busy) return;
    setBusy('done');
    try {
      await complete(entry);
    } finally {
      setBusy(null);
    }
  };

  const today = householdToday(household?.timeZone);
  const facts = [entry.room, entry.assignee ?? (entry.assigneeKey ? null : 'Unassigned'), entry.dueLabel, details?.noReward ? 'No points' : null].filter(Boolean).join(' · ');
  return (
    <Dialog open onOpenChange={(value) => { if (!value) onClose(); }}>
      <DialogContent className="flex max-h-[calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px))] max-w-2xl flex-col gap-4 overflow-hidden" data-testid="tablet-chore-sheet">
        <DialogHeader>
          <DialogTitle className="font-headline text-2xl">{entry.task}</DialogTitle>
          <DialogDescription className={cn('text-base', entry.overdue && 'font-semibold text-destructive')}>{facts}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pr-1">
          {details?.notes && (
            <section aria-labelledby="tablet-chore-notes-title" className="space-y-1">
              <h3 id="tablet-chore-notes-title" className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Notes</h3>
              <p className="whitespace-pre-line text-lg" data-testid="tablet-chore-notes">{details.notes}</p>
            </section>
          )}
          {steps.length > 0 && (
            <section aria-labelledby="tablet-chore-steps-title" className="space-y-2">
              <h3 id="tablet-chore-steps-title" className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
                Steps <span className="tabular-nums" data-testid="tablet-chore-sheet-progress">{stepsLabel(shown)}</span>
              </h3>
              <ul className="space-y-2">
                {steps.map((step, index) => {
                  const done = step.done;
                  return (
                    <li key={step.name}>
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={done}
                        disabled={busy !== null}
                        onClick={() => void tap(step.name, done)}
                        className="flex min-h-16 w-full items-center gap-4 rounded-xl border border-border bg-card px-4 text-left text-xl disabled:opacity-70"
                        data-testid={`tablet-chore-step-${index}`}
                      >
                        <span aria-hidden className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border-2', done ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/50')}>
                          {done && <Check className="h-6 w-6" />}
                        </span>
                        <span className={cn('min-w-0', done && 'text-muted-foreground line-through')}>{step.name}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          <p className="text-base text-muted-foreground" data-testid="tablet-chore-last-done">
            {details?.lastDone ? `Last done: ${lastDoneLabel(details.lastDone, today)}` : 'Not done in the last 90 days.'}
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className="min-h-12 rounded-lg border border-border px-5 text-base" onClick={onClose} data-testid="tablet-chore-sheet-close">Close</button>
          {due && (
            <button type="button" className="inline-flex min-h-12 items-center gap-2 rounded-lg bg-primary px-6 text-base font-semibold text-primary-foreground disabled:opacity-60" disabled={busy !== null} onClick={() => void finish()} data-testid="tablet-chore-sheet-done">
              <Check aria-hidden className="h-5 w-5" /> Done
            </button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** "+12 for Sam" (CH3-5): a small pill, never focus or a blocked tap; one polite status; no motion under reduced motion. */
function RewardMoment({ line }: { line: { text: string; key: number } | null }) {
  const reduced = useReducedMotion();
  if (typeof document === 'undefined') return null;
  return createPortal(
    <AnimatePresence>
      {line && (
        <motion.div
          key={line.key}
          className="pointer-events-none fixed inset-x-0 top-40 z-[90] flex justify-center px-4"
          initial={reduced ? false : { opacity: 0, y: -8, scale: 0.9 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reduced ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, transition: { duration: 0.2 } }}
          transition={SPRING_UI}
        >
          <p role="status" aria-live="polite" className="flex items-center gap-2 rounded-full border bg-popover px-5 py-3 font-headline text-xl font-bold text-foreground shadow-overlay" data-testid="tablet-chore-reward">
            <PartyPopper aria-hidden className="h-5 w-5 text-primary" />
            {line.text}
          </p>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/** Provides the chore sheet and the Done celebration to the rows inside (Chores and Calendar). */
export function TabletChoreScope({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<string | null>(null);
  const [line, setLine] = useState<{ text: string; key: number } | null>(null);
  const celebrate = useCallback((text: string) => setLine({ text, key: Date.now() }), []);
  useEffect(() => {
    if (!line) return;
    const timer = window.setTimeout(() => setLine(null), REWARD_MS);
    return () => window.clearTimeout(timer);
  }, [line]);
  const close = useCallback(() => setOpen(null), []);
  const [scope] = useState(() => ({ open: (id: string) => setOpen(id), celebrate }));
  return (
    <ChoreScopeContext.Provider value={scope}>
      {children}
      {open && <TabletChoreSheet choreId={open} onClose={close} />}
      <RewardMoment line={line} />
    </ChoreScopeContext.Provider>
  );
}

const fallbackPerson = (uid: string, name: string): RosterPerson => ({ uid, name, role: 'member', kind: 'account', avatarUrl: null });

/**
 * CH3-5: the compact "This week" strip: today's household progress, and while the household
 * shows its leaderboard each member's face, points (stickers for a child account) and streak.
 * Read-only; it never takes more than a line or two.
 */
export function TabletWeekStrip() {
  const { data, person } = useTablet();
  const strip = weekStrip(data.sectionFacts ?? {});
  if (!strip) return null;
  const { done, total } = strip.progress;
  const share = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <section aria-labelledby="tablet-week-title" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border bg-card px-4 py-2" data-testid="tablet-week-strip">
      <h2 id="tablet-week-title" className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">This week</h2>
      <p className="flex items-center gap-2 text-sm font-medium" data-testid="tablet-week-progress">
        <span aria-hidden className="block h-2 w-20 overflow-hidden rounded-full bg-muted">
          <span className="block h-full rounded-full bg-primary" style={{ width: `${share}%` }} />
        </span>
        {total > 0 ? `${done} of ${total} done today` : 'Nothing due today'}
      </p>
      {strip.members && strip.members.length > 0 && (
        <ul className="flex flex-wrap items-center gap-2" aria-label="Points and streaks this week">
          {strip.members.map((member) => (
            <li key={member.uid} className="flex items-center gap-2 rounded-full bg-muted/60 py-1 pl-1 pr-3 text-sm" data-testid={`tablet-week-member-${member.uid}`}>
              <PersonFace person={person(member.uid) ?? fallbackPerson(member.uid, member.name)} size="sm" />
              <span className="font-medium">{member.name}</span>
              <span className="tabular-nums" data-testid={`tablet-week-points-${member.uid}`}>
                {member.stickerMode ? `${member.stickers} ${member.stickers === 1 ? 'sticker' : 'stickers'}` : `${member.points} pts`}
              </span>
              {member.streak > 0 && (
                <span className="flex items-center gap-0.5 tabular-nums" data-testid={`tablet-week-streak-${member.uid}`}>
                  <Flame aria-hidden className="h-4 w-4 text-primary" />
                  {member.streak}
                  <span className="sr-only">-day streak</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const rowDetail = (chore: ChoreEntry, withRoom: boolean) =>
  [withRoom ? chore.room : null, chore.assignee ?? (chore.assigneeKey ? null : 'Unassigned'), chore.dueLabel].filter(Boolean).join(' · ');

/**
 * CH3-6: today's work on a room's tablet: "This room · N remaining" first and open, then
 * "Elsewhere in the house" (collapsed while this room has work; overdue chores elsewhere stay
 * visible), then how many chores are due tomorrow. A tablet whose room matches no room lists
 * everything, as before.
 */
export function TabletChoreGroups() {
  const { data, settings } = useTablet();
  const groups = choreGroups(data.sectionFacts ?? {}, settings.room);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  if (!groups) return null;
  const tomorrow = groups.tomorrow > 0 && (
    <p className="text-base text-muted-foreground" data-testid="tablet-chores-tomorrow">
      Tomorrow · {groups.tomorrow} {groups.tomorrow === 1 ? 'chore' : 'chores'}
    </p>
  );
  if (!groups.here) {
    return (
      <>
        <ul className="space-y-2" data-testid="tablet-chores-all">
          {groups.elsewhere.map((chore) => <ChoreRow key={chore.id} chore={chore} detail={rowDetail(chore, true)} />)}
        </ul>
        {tomorrow}
      </>
    );
  }
  const here = groups.here;
  const open = expanded ?? here.work.length === 0;
  const shown = open ? groups.elsewhere : groups.urgent;
  return (
    <>
      <section aria-labelledby="tablet-chores-here-title" className="space-y-2" data-testid="tablet-chores-here">
        <h2 id="tablet-chores-here-title" className="flex items-baseline gap-2 text-xl font-semibold">
          <span>This room · {here.work.length} remaining</span>
          <span className="text-base font-normal text-muted-foreground">{here.name}</span>
        </h2>
        {here.work.length === 0
          ? <p className="text-lg text-muted-foreground">Nothing left here.</p>
          : <ul className="space-y-2">{here.work.map((chore) => <ChoreRow key={chore.id} chore={chore} detail={rowDetail(chore, false)} />)}</ul>}
      </section>
      {groups.elsewhere.length > 0 && (
        <section aria-labelledby="tablet-chores-elsewhere-title" className="space-y-2" data-testid="tablet-chores-elsewhere">
          <h2 id="tablet-chores-elsewhere-title" className="text-xl font-semibold">
            <button
              type="button"
              className="flex min-h-12 w-full items-center gap-2 rounded-lg text-left"
              aria-expanded={open}
              aria-controls="tablet-chores-elsewhere-list"
              onClick={() => setExpanded(!open)}
              data-testid="tablet-chores-elsewhere-toggle"
            >
              {open ? <ChevronDown aria-hidden className="h-5 w-5" /> : <ChevronRight aria-hidden className="h-5 w-5" />}
              Elsewhere in the house · {groups.elsewhere.length}
              {!open && groups.urgent.length > 0 && <span className="text-base font-normal text-destructive">({groups.urgent.length} overdue)</span>}
            </button>
          </h2>
          {shown.length > 0 && (
            <ul id="tablet-chores-elsewhere-list" className="space-y-2">
              {shown.map((chore) => <ChoreRow key={chore.id} chore={chore} detail={rowDetail(chore, true)} />)}
            </ul>
          )}
        </section>
      )}
      {tomorrow}
    </>
  );
}
