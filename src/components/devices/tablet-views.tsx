'use client';

// What the tablet shows in its main area (docs/modules/devices/README.md, "Tablet
// shell"). Home is the household resting view: the dashboard drawn for the household
// (the house, the household brief with household totals and no greeting by name, the
// tiles of the sections that are on; HP-3b, HP-21, HP-32b, WT-5a). The section views are
// read-only except Chores and Calendar, whose chore rows have Done and Take (device actions,
// F4a), Pets, whose photo cards have Log feeding (and hold), Care and History (F4b-1, PE3-4), Maintenance (M8b:
// tablet-maintenance.tsx, the personal page's Needs doing with Done, Snooze and Log service)
// and Shopping (tablet-shopping.tsx, kitchen mode: tick and quick add, SH-11), built from the
// same live household data, so they show only what the tablet's rules let it read.

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Bell, CalendarDays, Check, CheckSquare, Clock, Flame, Hand, HeartPulse, History, PawPrint, Star, UtensilsCrossed } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useFeedAction } from '@/components/pets/use-feed-action';
import { FeedEarlierDialog } from '@/components/pets/feed-earlier-dialog';
import { FeedPressFill, useFeedPress } from '@/components/pets/feed-press';
import type { FeedAction } from '@/components/pets/use-feed-action';
import { usePetLogs } from '@/components/pets/pet-log-api';
import type { PetFeedingLog } from '@/lib/pets/types';
import { useUnsavedInput } from '@/hooks/use-shell-busy';
import { playFeedback } from '@/lib/feedback';
import { formatPortion } from '@/lib/pets/care';
import type { PetState } from '@/lib/dashboard/facts';
import { DashboardLoading } from '@/components/dashboard/dashboard-loading';
import { cn } from '@/lib/utils';
import {
  calendarTimeline,
  choresFinished,
  choresSection,
  petsSection,
  tabletPetCard,
  tabletPetColumns,
  type TimelineEntry,
} from '@/lib/devices/tablet-sections';
import { useTablet } from './tablet-context';
import { PersonDoneMoment } from '@/components/chores/person-done-moment';
import { HouseCleanMoment } from '@/components/chores/house-clean-moment';
import { allDoneTransition, cleanHouseRooms, clearedAssignees, houseCleanShown, houseCleanStorageKey, markHouseCleanShown, personDoneStorageKey, personDoneTitle, type CleanRoom } from '@/lib/chores/house-clean';
import { houseCleanReady } from '@/lib/dashboard/celebration';
import { GENERAL_ROOM_ID, UNKNOWN_ROOM_ID, type ChoreFacts } from '@/lib/dashboard/facts';
import type { SectionState } from '@/lib/dashboard/dashboard-store';
import { householdToday } from '@/lib/household-day';
import { TabletMaintenanceView } from './tablet-maintenance';
import { TabletShoppingView } from './tablet-shopping';
import { TabletMedicationChips, TabletPetSheet, usePetDocument, useTabletPetMedication, type Tab as TabletPetTab } from './tablet-pet-sheet';
import { PetPhoto } from '@/components/pets/pet-photo';
import { FeedingRing } from '@/components/pets/feeding-ring';
import { useTabletSubmit } from './use-tablet-submit';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useBackCloses } from '@/hooks/use-back-closes';

// Every section view reads the UNCAPPED section facts (`data.sectionFacts`, SECTION_LIMITS)
// through the selectors of src/lib/devices/tablet-sections.ts, a list's own live items, or the
// tablet's own notice listeners; never the dashboard's preview facts. Long lists
// scroll inside the main area (the page itself never scrolls). A unit test reads this file
// and fails if it reads the preview facts.

const Dashboard = dynamic(() => import('@/components/dashboard/dashboard').then((mod) => mod.Dashboard), { ssr: false, loading: () => <DashboardLoading /> });

function Section({ title, icon: Icon, testId, children, empty, wide }: { title: string; icon: typeof Bell; testId: string; children: ReactNode; empty?: string | null; wide?: boolean }) {
  return (
    <section className={cn('mx-auto space-y-4 p-6', wide ? 'max-w-none' : 'max-w-5xl')} data-testid={testId} aria-labelledby={`${testId}-title`}>
      <h1 id={`${testId}-title`} className="flex items-center gap-3 font-headline text-3xl font-bold">
        <Icon aria-hidden className="h-7 w-7 text-primary" />
        {title}
      </h1>
      {empty ? <p className="text-lg text-muted-foreground">{empty}</p> : children}
    </section>
  );
}

const Row = ({ title, detail, tone, testId }: { title: string; detail?: string | null; tone?: 'warn' | 'ok' | null; testId?: string }) => (
  <li className="flex min-h-14 items-center justify-between gap-4 rounded-xl border border-border bg-card px-4 py-3" data-testid={testId}>
    <span className="min-w-0 text-lg font-medium">{title}</span>
    {detail && <span className={cn('shrink-0 text-sm', tone === 'warn' ? 'font-semibold text-destructive' : tone === 'ok' ? 'text-primary' : 'text-muted-foreground')}>{detail}</span>}
  </li>
);

const loadingOr = (ready: boolean, failed: boolean): string | null =>
  failed ? "This couldn't be loaded right now. It tries again on its own." : ready ? null : 'Loading…';

/** Done and Take for one chore on the tablet ("Who's here?" first, a PIN when the points-PIN setting asks). */
function ChoreActions({ chore }: { chore: { id: string; task: string; assigneeKey?: string } }) {
  const { runAction } = useTablet();
  const [busy, setBusy] = useState<'complete' | 'take' | null>(null);
  const run = async (kind: 'complete' | 'take') => {
    if (busy) return;
    setBusy(kind);
    try {
      await runAction(kind === 'complete'
        ? { capability: 'chores.complete', label: chore.task, intent: { choreId: chore.id } }
        : { capability: 'chores.take', label: chore.task, intent: { choreId: chore.id } });
    } finally {
      setBusy(null);
    }
  };
  const button = 'inline-flex min-h-12 min-w-12 items-center justify-center gap-2 rounded-lg border border-border px-4 text-base font-medium disabled:opacity-60';
  return (
    <span className="flex shrink-0 gap-2">
      {chore.assigneeKey === '' && (
        <button type="button" className={button} disabled={busy !== null} onClick={() => void run('take')} aria-label={`Take ${chore.task}`} data-testid={`tablet-chore-take-${chore.id}`}>
          <Hand aria-hidden className="h-5 w-5" /> Take
        </button>
      )}
      <button type="button" className={cn(button, 'border-primary/40 text-primary')} disabled={busy !== null} onClick={() => void run('complete')} aria-label={`Mark ${chore.task} done`} data-testid={`tablet-chore-done-${chore.id}`}>
        <Check aria-hidden className="h-5 w-5" /> Done
      </button>
    </span>
  );
}

const ChoreRow = ({ chore, detail }: { chore: { id: string; task: string; overdue: boolean; assigneeKey?: string }; detail: string }) => (
  <li className="flex min-h-14 items-center justify-between gap-4 rounded-xl border border-border bg-card px-4 py-3" data-testid={`tablet-chore-${chore.id}`}>
    <span className="min-w-0">
      <span className="block text-lg font-medium">{chore.task}</span>
      {detail && <span className={cn('block text-sm', chore.overdue ? 'font-semibold text-destructive' : 'text-muted-foreground')}>{detail}</span>}
    </span>
    <ChoreActions chore={chore} />
  </li>
);

/**
 * CH-22 on the wall tablet: when everything one person had in the household's live
 * list of today's work leaves it (completed here or on a phone; also in a room view)
 * while other chores remain, "Your chores are
 * done, Sam!" shows once per person per household day. It writes nothing. The list
 * holds only open chores, so a person's last chore deleted or reassigned elsewhere
 * also clears them; on a tablet that is rare (it cannot delete chores).
 */
function usePersonDoneOnTablet(list: ReadonlyArray<{ assigneeKey?: string; assignee?: string | null }> | null) {
  const { householdId, household } = useTablet();
  const previous = useRef<typeof list>(null);
  const [title, setTitle] = useState<string | null>(null);
  useEffect(() => {
    const before = previous.current;
    previous.current = list;
    if (!before || !list) return;
    const day = householdToday(household?.timeZone);
    for (const key of clearedAssignees(before, list)) {
      const storage = personDoneStorageKey(householdId, key, day);
      if (houseCleanShown(storage)) continue;
      markHouseCleanShown(storage);
      setTitle(personDoneTitle(before.find(chore => chore.assigneeKey === key)?.assignee));
      playFeedback('celebrate');
      return;
    }
  }, [list, householdId, household?.timeZone]);
  const close = useCallback(() => setTitle(null), []);
  return <PersonDoneMoment title={title} onDone={close} />;
}

/**
 * CH3-2: "House is clean" on the tablet's Chores view, only on the change from work left
 * to none (a tap here or a phone finishing the last chore), never because the view was
 * opened on an already finished day. Shared once-per-household-day key with Home and the
 * Chores page, and the same gate (live data, nothing overdue or missed), so the moment is
 * never repeated or shown for a cached list.
 */
function useHouseCleanOnTablet(open: number | null, chores: ChoreFacts | undefined, state: SectionState | undefined) {
  const { householdId, household } = useTablet();
  const sawWork = useRef(false);
  const [rooms, setRooms] = useState<CleanRoom[] | null>(null);
  useEffect(() => {
    const step = allDoneTransition(sawWork.current, open, Boolean(chores) && houseCleanReady(state, chores));
    sawWork.current = step.sawWork;
    if (!step.celebrate || !chores) return;
    const key = houseCleanStorageKey(householdId, householdToday(household?.timeZone));
    if (houseCleanShown(key)) return;
    markHouseCleanShown(key);
    const real = chores.rooms.filter((room) => room.id !== GENERAL_ROOM_ID && room.id !== UNKNOWN_ROOM_ID);
    const worked = new Set(real.filter((room) => room.doneToday > 0).map((room) => room.id));
    setRooms(cleanHouseRooms(real.map((room) => ({ id: room.id, name: room.name, icon: room.icon })), worked));
    playFeedback('celebrate');
  }, [open, chores, state, householdId, household?.timeZone]);
  const close = useCallback(() => setRooms(null), []);
  return <HouseCleanMoment open={rooms !== null} rooms={rooms ?? []} onDone={close} />;
}

const Stat = ({ icon: Icon, label, testId }: { icon: typeof Bell; label: string; testId: string }) => (
  <li className="flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-lg font-medium" data-testid={testId}>
    <Icon aria-hidden className="h-5 w-5 text-primary" />
    {label}
  </li>
);

/**
 * CH3-2: the tablet's Chores once nothing is left for today. With chores done today: "All
 * done for today", the count, the points and the household's streak (while the leaderboard
 * is shown), who did what, and what comes next. With nothing scheduled today: the plain
 * sentence and what comes next, with no celebration and no streak.
 */
function ChoresFinishedView() {
  const { data } = useTablet();
  const finished = choresFinished(data.sectionFacts ?? {});
  if (!finished) return null;
  const celebrate = finished.scheduled && finished.completed > 0;
  return (
    <div className="space-y-6" data-testid="tablet-chores-finished">
      {celebrate ? (
        <div className="space-y-4">
          <p className="font-headline text-3xl font-bold" data-testid="tablet-chores-all-done">
            All done for today <span aria-hidden>🎉</span>
          </p>
          <ul className="flex flex-wrap gap-2" aria-label="Today">
            <Stat icon={Check} label={`${finished.completed} ${finished.completed === 1 ? 'chore' : 'chores'} done`} testId="tablet-chores-done-count" />
            {finished.points !== null && finished.points > 0 && <Stat icon={Star} label={`${finished.points} ${finished.points === 1 ? 'point' : 'points'} earned`} testId="tablet-chores-points" />}
            {finished.streak !== null && <Stat icon={Flame} label={`${finished.streak}-day streak`} testId="tablet-chores-streak" />}
          </ul>
          {finished.doneToday.length > 0 && (
            <section aria-labelledby="tablet-done-today-title" className="space-y-2">
              <h2 id="tablet-done-today-title" className="text-xl font-semibold">Done today</h2>
              <ul className="space-y-2" data-testid="tablet-chores-done-today">
                {finished.doneToday.map((entry) => (
                  <Row key={entry.id} title={entry.task} detail={[entry.by, entry.room].filter(Boolean).join(' · ')} tone="ok" />
                ))}
              </ul>
            </section>
          )}
        </div>
      ) : (
        <p className="text-lg text-muted-foreground">Nothing is due today.</p>
      )}
      {finished.next.length > 0 && (
        <section aria-labelledby="tablet-next-title" className="space-y-2">
          <h2 id="tablet-next-title" className="text-xl font-semibold">{finished.nextLabel}</h2>
          <ul className="space-y-2" data-testid="tablet-chores-next">
            {finished.next.map((chore) => (
              <Row key={chore.id} title={chore.task} detail={[chore.room, chore.assignee, chore.dueLabel].filter(Boolean).join(' · ')} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function ChoresView({ roomId }: { roomId?: string }) {
  const { data } = useTablet();
  const section = choresSection(data.sectionFacts ?? {}, roomId);
  const failed = data.failed.has('chores');
  const room = section?.kind === 'room' ? section.room : undefined;
  const work = section?.kind === 'today' ? section.work : [];
  const status = loadingOr(Boolean(section), failed);
  // Whole-household work even in a room view: finishing the garage is not "your chores are done".
  const household = choresSection(data.sectionFacts ?? {});
  const personDone = usePersonDoneOnTablet(household?.kind === 'today' ? household.work : null);
  const houseClean = useHouseCleanOnTablet(household?.kind === 'today' ? household.work.length : null, data.sectionFacts?.chores, data.sections.chores);
  return (
    <Section title={room ? `Chores: ${room.name}` : "Today's chores"} icon={CheckSquare} testId="tablet-view-chores" empty={status}>
      {personDone}
      {houseClean}
      {room ? (
        room.chores.length === 0 ? <p className="text-lg text-muted-foreground">Nothing due in {room.name}.</p> : (
          <ul className="space-y-2">
            {room.chores.map((chore) => <ChoreRow key={chore.id} chore={chore} detail={[chore.assignee ?? (chore.assigneeKey ? null : 'Unassigned'), chore.dueLabel].filter(Boolean).join(' · ')} />)}
          </ul>
        )
      ) : work.length === 0 ? (
        <ChoresFinishedView />
      ) : (
        <ul className="space-y-2">
          {work.map((chore) => (
            <ChoreRow key={chore.id} chore={chore} detail={[chore.room, chore.assignee ?? (chore.assigneeKey ? null : 'Unassigned'), chore.dueLabel].filter(Boolean).join(' · ')} />
          ))}
        </ul>
      )}
    </Section>
  );
}

/**
 * One pet on the tablet (PE3-4, owner request): a photo card that reads from across the room.
 * The photo (or the species art) is large and only a picture (no gesture, no context menu, no
 * drag, no touch callout). Beside it: the name with the fed ring, what needs attention (an
 * overdue dose in red, a meal due now in amber, each with an icon and words, and a ring around
 * the card), today's meals ("1 of 2 meals logged"), who fed last and the next meal ("Fed 50 min
 * ago by Mia · Next: dinner at 6:00 pm") and the medication chips (a chip opens Give dose).
 * Under them the large actions: **Log feeding** (**Fed ✓** once today's meals are logged; a tap
 * still logs, and the server asks "Feed again?"; press and hold it, or its clock button, for
 * Feed earlier), **Care** and **History** (one row in two columns; in three columns Log feeding
 * has its own row). Every
 * write is an existing device action for the person chosen in "Who's here?" (PE-17a/b): the
 * feed goes through the shared feed hook, which on a tablet sends `pets.feed` (the server picks
 * the meal slot and its portion); care sends `pets.care.add`; a dose is `pets.dose.give` from
 * Give dose. Each offers Undo for 10 s. The card never moves: the grid keeps the facts' order.
 */
function TabletPetCard({ pet, roomy, onCare, onOpen }: {
  pet: PetState;
  /** Two columns: a larger photo. */
  roomy: boolean;
  onCare: (pet: PetState) => void;
  onOpen: (pet: PetState, options?: { dose?: string; tab?: TabletPetTab }) => void;
}) {
  const action = useFeedAction(pet.id, pet.name, { onFed: () => playFeedback('complete') });
  const medication = useTabletPetMedication(pet.id);
  const view = tabletPetCard(pet, medication);
  const feed = pet.feed;
  const { run: runFeed } = action;
  const run = useCallback(async () => (feed
    ? runFeed({ portion: { amount: feed.amount, unit: feed.unit }, portionFromSlot: feed.portionFromSlot, food: feed.foodType, known: feed.known })
    : null), [runFeed, feed]);
  const portion = feed ? formatPortion(feed.amount, feed.unit) : '';
  // "When did <pet> eat?": press and hold Feed (500 ms), its clock button, right-click or Shift+Enter.
  const [earlier, setEarlier] = useState(false);
  const { press, handlers: pressHandlers } = useFeedPress({ enabled: action.allowed && Boolean(feed) && !action.saving, onHold: () => setEarlier(true) });
  const side = 'inline-flex min-h-12 min-w-0 items-center justify-center gap-2 rounded-lg border border-border px-3 text-base font-medium';
  const AttentionIcon = view.attention?.kind === 'medication' ? AlertTriangle : Clock;
  const feedButtons = (
    <span className="flex min-w-0 flex-1">
      <button
        type="button"
        className={cn(
          'relative inline-flex min-h-14 min-w-0 flex-1 select-none items-center justify-center gap-2 rounded-l-lg border px-3 text-lg font-semibold [-webkit-touch-callout:none] [touch-action:manipulation] disabled:opacity-60',
          view.fedDone ? 'border-success/60 bg-success/10 text-foreground' : 'border-primary bg-primary text-primary-foreground',
        )}
        disabled={!feed || action.saving}
        onClick={() => void run()}
        aria-label={feed ? `${view.fedDone ? 'Fed: log another feeding' : 'Log feeding'} for ${pet.name}, ${portion}` : `Log feeding for ${pet.name} (feeding status unavailable)`}
        aria-describedby={`tablet-feed-hint-${pet.id}`}
        data-testid={`tablet-pet-feed-${pet.id}`}
        data-fed={view.fedDone ? 'true' : undefined}
        data-press-phase={press.phase}
        {...pressHandlers}
      >
        {view.fedDone
          ? <span className="whitespace-nowrap">Fed <span aria-hidden className="text-success">✓</span></span>
          : <><UtensilsCrossed aria-hidden className="h-6 w-6 shrink-0" /> <span className="whitespace-nowrap">Log feeding</span></>}
        <FeedPressFill press={press} />
      </button>
      <button
        type="button"
        className={cn('inline-flex min-h-14 min-w-12 shrink-0 items-center justify-center rounded-r-lg border border-l-0 px-3 disabled:opacity-60', view.fedDone ? 'border-success/60 text-foreground' : 'border-primary text-primary')}
        disabled={!feed || action.saving}
        onClick={() => setEarlier(true)}
        aria-label={`Choose feeding time for ${pet.name}`}
        data-testid={`tablet-pet-feed-earlier-${pet.id}`}
      >
        <Clock aria-hidden className="h-5 w-5" />
      </button>
      <span id={`tablet-feed-hint-${pet.id}`} className="sr-only">Press and hold Log feeding, or use the clock button, to log an earlier feeding.</span>
    </span>
  );
  const chips = action.allowed ? <TabletMedicationChips medication={medication} onGive={(courseId) => onOpen(pet, { dose: courseId })} /> : null;
  const sideButtons = (
    <>
      <button type="button" className={cn(side, !roomy && 'flex-1')} onClick={() => onCare(pet)} aria-label={`Care: log care for ${pet.name}`} data-testid={`tablet-pet-care-${pet.id}`}>
        <HeartPulse aria-hidden className="h-5 w-5 shrink-0" /> Care
      </button>
      <button type="button" className={cn(side, !roomy && 'flex-1')} onClick={() => onOpen(pet, { tab: 'history' })} aria-label={`History for ${pet.name}: feedings and care, medication, notes, weight, profile`} data-testid={`tablet-pet-history-${pet.id}`}>
        <History aria-hidden className="h-5 w-5 shrink-0" /> History
      </button>
    </>
  );
  return (
    <li
      className={cn(
        'flex min-w-0 flex-col gap-2 rounded-2xl border border-border bg-card p-3',
        view.attention && (view.attention.kind === 'medication' ? 'ring-4 ring-destructive/70' : 'ring-4 ring-warning/80'),
      )}
      data-attention={view.attention?.kind}
      data-testid={`tablet-pet-${pet.id}`}
    >
      <span className="flex min-w-0 flex-1 gap-3">
        <span
          className={cn('block aspect-square shrink-0 select-none self-start overflow-hidden rounded-xl [-webkit-touch-callout:none] [&_img]:pointer-events-none', roomy ? 'w-32' : 'w-24')}
          data-testid={`tablet-pet-avatar-${pet.id}`}
          onContextMenu={(event) => event.preventDefault()}
          onDragStart={(event) => event.preventDefault()}
          draggable={false}
        >
          <PetPhoto name={pet.name} type={pet.type} hint={pet.dataAiHint} photoUrl={pet.photoUrl} sizes={roomy ? '160px' : '128px'} className="h-full w-full" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-start gap-2">
            <span className="min-w-0 flex-1 break-words font-headline text-2xl font-bold leading-tight" data-testid={`tablet-pet-name-${pet.id}`}>{pet.name}</span>
            {view.ring && <FeedingRing status={{ fedToday: view.ring.fed, perDay: view.ring.planned, progress: view.ring.progress, complete: view.ring.complete, last: null }} className="h-10 w-10" />}
          </span>
          {view.attention && (
            <span
              className={cn('inline-flex max-w-full items-center gap-1.5 self-start rounded-full px-2.5 py-0.5 text-sm font-semibold', view.attention.kind === 'medication' ? 'bg-destructive text-destructive-foreground' : 'bg-warning text-warning-foreground')}
              data-testid={`tablet-pet-attention-${pet.id}`}
            >
              <AttentionIcon aria-hidden className="h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">{view.attention.label}</span>
            </span>
          )}
          {/* Without a daily goal one fact line carries the count and who fed, so "Fed" never reads twice (PE3-3). */}
          <span className={cn('block break-words text-base font-semibold', pet.fed === null ? 'text-muted-foreground' : 'text-foreground')} data-testid={`tablet-pet-meals-${pet.id}`}>{view.meals}</span>
          {(view.lastFed || view.nextMeal) && (
            <span className="block break-words text-sm text-muted-foreground">
              {view.lastFed && <span data-testid={`tablet-pet-last-fed-${pet.id}`}>{view.lastFed}</span>}
              {view.lastFed && view.nextMeal ? <span aria-hidden> · </span> : null}
              {view.nextMeal && <span data-testid={`tablet-pet-next-meal-${pet.id}`}>{view.nextMeal}</span>}
            </span>
          )}
          {pet.feedingHint && <span className="block text-xs text-muted-foreground">{pet.feedingHint}</span>}
          {roomy && chips}
        </span>
      </span>
      {/* Three columns: the chips take the card's full width, so a chip's status is never cut (PE-16a). */}
      {!roomy && chips}
      {/* Two columns: one row of large actions. Three columns: Log feeding on its own row, Care and History under it. */}
      {action.allowed && (roomy
        ? <span className="flex min-w-0 gap-2">{feedButtons}{sideButtons}</span>
        : <span className="flex min-w-0 flex-col gap-2">{feedButtons}<span className="flex min-w-0 gap-2">{sideButtons}</span></span>)}
      {earlier && feed && <TabletFeedEarlier pet={pet} action={action} onClose={() => setEarlier(false)} />}
    </li>
  );
}

/**
 * "When did <pet> eat?" on the tablet (owner request "Feed earlier"): the shared dialog, with
 * the pet's meal times and recent feedings read live through the tablet's listener while it
 * is open. Saving goes through the shared feed hook, so it is a device action: `pets.feed`
 * with the chosen time (the server picks `pets.feed.backdated`, or the PIN-level `.old` past
 * 12 hours), "Who's here?" first and Undo after, like Feed.
 */
function TabletFeedEarlier({ pet, action, onClose }: { pet: PetState; action: FeedAction; onClose: () => void }) {
  const { householdId, household } = useTablet();
  const feed = pet.feed;
  // The pet's meal times (its document, through the tablet's listener) and its recent feedings
  // (the shared Pets reader the pet sheet uses, both date shapes).
  const profile = usePetDocument(householdId, pet.id);
  const logs = usePetLogs<PetFeedingLog>(householdId, pet.id, 'feeding-logs', 40);
  // One pending save at a time (the tap guard), one opId across its retries until it is applied.
  const form = useTabletSubmit();
  if (!feed) return null;
  return (
    <FeedEarlierDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      petName={pet.name}
      timeZone={household?.timeZone ?? null}
      pet={profile && !profile.failed && profile.value ? (profile.value as Parameters<typeof FeedEarlierDialog>[0]['pet']) : null}
      logs={logs.loading || logs.error ? null : logs.logs}
      fallbackPortion={{ amount: feed.amount, unit: feed.unit }}
      lastFed={pet.headline}
      saving={action.saving || form.busy}
      onSave={async (choice) => {
        let saved = false;
        await form.submit(async (opId) => {
          const result = await action.run({
            portion: choice.portion,
            // The server logs the portion of the plan in force at the chosen time (never this board's target).
            portionFromSlot: true,
            food: feed.foodType,
            known: feed.known,
            ...(choice.backdatedAt ? { backdatedAt: choice.backdatedAt } : {}),
          }, { opId });
          saved = result !== null;
          return { ok: saved };
        });
        return saved;
      }}
    />
  );
}

/** "Log care" on the tablet: an activity and optional notes, sent as `pets.care.add`. */
function TabletCareDialog({ pet, onClose }: { pet: PetState; onClose: () => void }) {
  const { runAction } = useTablet();
  const [activity, setActivity] = useState('');
  const [notes, setNotes] = useState('');
  // One entry per submit (a ref, not only state, holds a double tap), one opId across retries.
  const form = useTabletSubmit();
  const saving = form.busy;
  useUnsavedInput(activity.trim().length > 0 || notes.trim().length > 0);
  const valid = activity.trim().length >= 3 && activity.trim().length <= 80 && notes.length <= 2000;
  const save = async () => {
    if (!valid) return;
    await form.submit(async (opId) => {
      const outcome = await runAction({ capability: 'pets.care.add', opId, label: `${pet.name}: ${activity.trim()}`, subject: pet.name, intent: { petId: pet.id, activity: activity.trim(), notes: notes.trim() } });
      if (outcome.ok) onClose();
      return outcome;
    });
  };
  // Android Back closes this first (emulator evidence D4).
  useBackCloses(true, onClose);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-xl" data-testid="tablet-care-dialog">
        <DialogHeader>
          <DialogTitle className="font-headline text-2xl">Log care for {pet.name}</DialogTitle>
          <DialogDescription>A walk, a brushing, a vet visit. It is saved for the person you choose next.</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <Input value={activity} onChange={(event) => setActivity(event.target.value)} placeholder="Walk, brushing" aria-label="Activity" maxLength={80} className="min-h-12 text-lg" data-testid="tablet-care-activity" autoFocus />
          <Textarea value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Notes (optional)" aria-label="Notes" maxLength={2000} className="min-h-24 text-base" data-testid="tablet-care-notes" />
          <div className="flex justify-end gap-2">
            <button type="button" className="min-h-12 rounded-lg border border-border px-4 text-base" onClick={onClose}>Cancel</button>
            <button type="submit" className="min-h-12 rounded-lg bg-primary px-4 text-base font-medium text-primary-foreground disabled:opacity-60" disabled={!valid || saving} data-testid="tablet-care-save">Save</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PetsView() {
  const { data, settings } = useTablet();
  const pets = petsSection(data.sectionFacts ?? {});
  const status = loadingOr(Boolean(pets), data.failed.has('pets'));
  const [caring, setCaring] = useState<PetState | null>(null);
  const columns = tabletPetColumns(pets?.length ?? 0);
  const [open, setOpen] = useState<{ id: string; name: string; dose?: string | null; tab?: TabletPetTab } | null>(null);
  // A reminder's (or Calendar's) link, `/pets/<id>?tab=medication&dose=<courseId>`: the pet's
  // sheet opens on Medication with Give dose for that course; the link then leaves the address.
  const pathname = usePathname();
  const search = useSearchParams();
  const router = useRouter();
  const linkedPet = pathname?.split('/')[2] ? decodeURIComponent(pathname.split('/')[2]) : null;
  const linkedDose = search?.get('dose') ?? null;
  const linkKey = linkedPet ? `${linkedPet}|${linkedDose ?? ''}` : null;
  const [handledLink, setHandledLink] = useState<string | null>(null);
  // Handled once the pets have loaded (state adjusted during render); a link that left the address can open again.
  // The sheet opens only once the link has left the address (D4): its Back entry then sits on
  // top of /pets, so Back closes it instead of returning to the link and opening it again.
  const [pending, setPending] = useState<{ id: string; name: string; dose?: string | null } | null>(null);
  if (linkKey && linkKey !== handledLink && pets) {
    setHandledLink(linkKey);
    const pet = settings.sections.pets ? pets.find((entry) => entry.id === linkedPet) : undefined;
    setPending(pet ? { id: pet.id, name: pet.name, dose: linkedDose } : null);
  } else if (!linkKey && handledLink) {
    setHandledLink(null);
    if (pending) {
      setOpen(pending);
      setPending(null);
    }
  }
  useEffect(() => {
    if (linkKey && handledLink === linkKey) router.replace('/pets');
  }, [handledLink, linkKey, router]);
  return (
    <Section title="Pets" icon={PawPrint} testId="tablet-view-pets" wide empty={status ?? (pets && pets.length === 0 ? 'No pets yet.' : null)}>
      {/* PE3-4: two columns up to four pets, three from five; the facts' order (by name), never re-sorted by state. */}
      <ul className={cn('grid gap-4', columns === 3 ? 'grid-cols-3' : 'grid-cols-2')} data-columns={columns} data-testid="tablet-pet-grid">
        {pets?.map((pet) => <TabletPetCard key={pet.id} pet={pet} roomy={columns === 2} onCare={setCaring} onOpen={(target, options) => setOpen({ id: target.id, name: target.name, dose: options?.dose, tab: options?.tab })} />)}
      </ul>
      {caring && <TabletCareDialog pet={caring} onClose={() => setCaring(null)} />}
      {open && <TabletPetSheet petId={open.id} petName={open.name} doseCourseId={open.dose} initialTab={open.tab} onClose={() => setOpen(null)} />}
    </Section>
  );
}

const TimelineRow = ({ entry }: { entry: TimelineEntry }) => (entry.kind === 'chore'
  ? (entry.chore.due === 'overdue' || entry.chore.due === 'today'
    // Done (and Take) on what is due, through the device action ("Who's here?" first, CA-8, WT-6);
    // a later chore cannot be completed yet (CH-2), so it stays a plain row.
    ? <ChoreRow chore={entry.chore} detail={[entry.chore.room, entry.chore.assignee ?? (entry.chore.assigneeKey ? null : 'Unassigned'), entry.chore.dueLabel].filter(Boolean).join(' · ')} />
    : <Row title={entry.chore.task} detail={[entry.chore.room, entry.chore.dueLabel].filter(Boolean).join(' · ')} tone={entry.chore.overdue ? 'warn' : null} testId={`tablet-calendar-chore-${entry.chore.id}`} />)
  : <Row title={entry.item.label} detail={entry.item.snoozed ? `${entry.item.detail} · Snoozed` : entry.item.detail} tone={entry.item.overdue ? 'warn' : null} testId="tablet-calendar-maintenance" />);

/**
 * Calendar has no data of its own: upcoming chores and maintenance from the sections that
 * are on, as one timeline sorted by the date each row shows (CA3-1, `calendarTimeline`).
 */
function CalendarView() {
  const { data, settings } = useTablet();
  const groups = calendarTimeline(data.sectionFacts ?? {}, settings.sections);
  const empty = groups.length === 0 ? 'Nothing coming up.' : null;
  return (
    <Section title="Coming up" icon={CalendarDays} testId="tablet-view-calendar" empty={empty}>
      {groups.map((group) => (
        <section key={group.key} aria-labelledby={`tablet-calendar-${group.key}`} className="space-y-2" data-testid={`tablet-calendar-group-${group.key}`}>
          <h2 id={`tablet-calendar-${group.key}`} className="text-xl font-semibold">{group.label}</h2>
          <ul className="space-y-2">
            {group.entries.map((entry) => <TimelineRow key={entry.key} entry={entry} />)}
          </ul>
        </section>
      ))}
    </Section>
  );
}

function NoticesView() {
  const { notices, noticesComplete, household } = useTablet();
  const format = (date: Date | null) => (date ? new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: household?.timeZone }).format(date) : '');
  return (
    <Section title="Household notices" icon={Bell} testId="tablet-view-notices" empty={notices.length === 0 ? 'No household notices.' : null}>
      <ul className="space-y-2">
        {notices.map((notice) => (
          <li key={notice.id} className="rounded-xl border border-border bg-card px-4 py-3" data-testid="tablet-notice">
            <p className="flex items-baseline justify-between gap-4">
              <span className="text-lg font-semibold">{notice.title}</span>
              <span className="shrink-0 text-sm text-muted-foreground">{format(notice.createdAt)}</span>
            </p>
            {notice.message && <p className="text-muted-foreground">{notice.message}</p>}
          </li>
        ))}
      </ul>
      {!noticesComplete && <p className="text-sm text-muted-foreground" data-testid="tablet-notices-window">These are the latest household notices; older ones are in HomeHub on a phone.</p>}
    </Section>
  );
}

export function TabletView() {
  const { view } = useTablet();
  if (view.kind === 'home') return <div data-testid="tablet-view-home"><Dashboard /></div>;
  if (view.kind === 'notices') return <NoticesView />;
  switch (view.section) {
    case 'chores':
      return <ChoresView roomId={view.roomId} />;
    case 'pets':
      return <PetsView />;
    case 'shopping':
      return <TabletShoppingView listId={view.listId} pantry={view.pantry === true} focusItemId={view.itemId} />;
    case 'maintenance':
      return <TabletMaintenanceView />;
    case 'calendar':
      return <CalendarView />;
    default:
      return null;
  }
}
