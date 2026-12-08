// What a wall tablet's section views show (docs/modules/devices/README.md, "Tablet shell").
// Pure selectors over the UNCAPPED section facts (`sectionFacts` from useDashboardData with
// `{ sections: true }`, built with `SECTION_LIMITS`). A tablet section view never renders
// from a dashboard preview fact (`facts`, built with `PREVIEW_LIMITS`): previews show a few
// entries; a section shows everything. Shopping list items come from the list's own live
// items (`neededListItems`); household notices from the tablet's own six queries.

import type { ChoreEntry, ChoreLibraryEntry, DashboardFacts, DoneTodayEntry, MaintenanceItem, PetState, RoomState } from '@/lib/dashboard/facts';
import type { WeekMember } from '@/lib/dashboard/streaks';
import { tickCompletesChore } from '@/lib/chores/steps';
import { DAILY_POINT_CAP } from '../../../functions/src/shared/chore-points';
import type { DeviceSections } from './types';
import type { MedicationDue } from '@/lib/pets/care';
import { medicationAttention } from '@/lib/pets/medication-course';

export type ChoresSection =
  | { kind: 'room'; room: RoomState }
  | { kind: 'today'; work: ChoreEntry[] };

/** Today's chores (overdue and due today, all of them), or one room's open chores within the week. */
export function choresSection(facts: DashboardFacts, roomId?: string): ChoresSection | null {
  const chores = facts.chores;
  if (!chores) return null;
  const room = roomId ? chores.rooms.find((r) => r.id === roomId) : undefined;
  if (room) return { kind: 'room', room };
  return { kind: 'today', work: chores.todayWork ?? [] };
}

/** Folds a room name for matching ("  Kitchen " and "kitchen" are the same room). */
const roomKey = (name: string | null | undefined) => (name ?? '').trim().toLocaleLowerCase();

/**
 * CH3-6: the room of a tablet, from its record's room name (`DeviceSettings.room` is a name, not
 * an id): the household room with that name, or null when none matches (a tablet in "Hallway"
 * with no Hallway room shows the whole house as before).
 */
export function tabletRoomOf(facts: DashboardFacts, roomName: string | null | undefined): { id: string; name: string } | null {
  const key = roomKey(roomName);
  if (!key) return null;
  const room = facts.chores?.rooms.find((entry) => roomKey(entry.name) === key);
  return room ? { id: room.id, name: room.name } : null;
}

/** Whether an entry counts in a room (every room it lists; entries without details: their first room's name). */
const inRoom = (entry: ChoreEntry, room: { id: string; name: string }) =>
  (entry.details ? entry.details.roomIds.includes(room.id) : roomKey(entry.room) === roomKey(room.name));

export type ChoreGroups = {
  /** This tablet's room and its open work for today (overdue first), or null when the tablet's room matches no room. */
  here: { id: string; name: string; work: ChoreEntry[] } | null;
  /** Everything else due today or overdue ("Elsewhere in the house"); everything when `here` is null. */
  elsewhere: ChoreEntry[];
  /** Overdue chores elsewhere: visible even while "Elsewhere" is collapsed. */
  urgent: ChoreEntry[];
  /** Open chores due tomorrow, household-wide (a count). */
  tomorrow: number;
};

/**
 * CH3-6: today's work grouped for a room's tablet: its own room first ("This room · N
 * remaining"), then "Elsewhere in the house" (urgent ones always shown), then a count of
 * tomorrow's chores. A chore in several rooms is this room's when it lists this room.
 */
export function choreGroups(facts: DashboardFacts, roomName: string | null | undefined): ChoreGroups | null {
  const chores = facts.chores;
  if (!chores) return null;
  const work = chores.todayWork ?? [];
  const room = tabletRoomOf(facts, roomName);
  const here = room ? work.filter((entry) => inRoom(entry, room)) : [];
  const elsewhere = room ? work.filter((entry) => !inRoom(entry, room)) : work;
  return {
    here: room ? { ...room, work: here } : null,
    elsewhere,
    urgent: elsewhere.filter((entry) => entry.overdue),
    tomorrow: chores.tomorrowTotal ?? 0,
  };
}

/** "0/3 steps" on a row (CH3-1); null for a chore without steps. */
export const stepsLabel = (entry: ChoreEntry): string | null => {
  const steps = entry.details?.steps ?? [];
  if (steps.length === 0) return null;
  return `${steps.filter((step) => step.done).length}/${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`;
};

/** Whether a chore can be completed today (overdue or due today; CH-2: never a later one). */
export const isDueNow = (entry: Pick<ChoreEntry, 'due'>) => entry.due === 'overdue' || entry.due === 'today';

/**
 * What a tap on one step box sends (CH3-1, as the Chores page, CH-33): untick a ticked step;
 * the last open step of a chore that is due completes the chore (`chores.complete`, which
 * ticks every step, applies the photo-proof rule and credits the points once); any other step
 * is ticked on its own (`chores.steps.tick`).
 */
export function stepTapAction(entry: ChoreEntry, step: string, done: boolean): { capability: 'chores.complete' } | { capability: 'chores.steps.tick'; done: boolean } {
  if (done) return { capability: 'chores.steps.tick', done: false };
  const steps = entry.details?.steps ?? [];
  const record = { subTasks: steps.map((entryStep) => entryStep.name), completedSubTasks: steps.filter((entryStep) => entryStep.done).map((entryStep) => entryStep.name), isCompleted: false };
  if (isDueNow(entry) && tickCompletesChore(record, step)) return { capability: 'chores.complete' };
  return { capability: 'chores.steps.tick', done: true };
}

/**
 * CH3-8: the open chore a tablet's sheet shows, by id, with its details: today's work, the
 * week's list, then a room's entries (an undated chore is listed only in its rooms, so a room
 * view opens it from there). Null when no open chore with that id is known.
 */
export function openChoreEntry(facts: DashboardFacts, choreId: string): ChoreEntry | null {
  const chores = facts.chores;
  if (!chores) return null;
  const listed = [...(chores.todayWork ?? []), ...(chores.upcoming ?? [])].find((entry) => entry.id === choreId);
  if (listed) return listed;
  for (const room of chores.rooms) {
    const entry = room.chores.find((candidate) => candidate.id === choreId && candidate.details);
    if (!entry?.details) continue;
    const first = chores.rooms.find((candidate) => candidate.id === entry.details!.roomIds[0]) ?? room;
    return { ...entry, mine: false, due: entry.due ?? 'none', room: first.name, days: null };
  }
  return null;
}

/** A step's state while the tablet's own tick or untick of it is on its way (or waiting offline): `want` from `from`. */
export type PendingStep = { want: boolean; from: boolean };

/**
 * CH3-1: the steps as the sheet shows them: a step with a pending change of its own shows what
 * was asked while the live chore still has it as it was at the tap; otherwise the live state.
 */
export function shownSteps(steps: ReadonlyArray<{ name: string; done: boolean }>, pending: Readonly<Record<string, PendingStep>>): Array<{ name: string; done: boolean }> {
  return steps.map((step) => {
    const local = pending[step.name];
    return { ...step, done: local && local.from === step.done ? local.want : step.done };
  });
}

/**
 * CH3-1: the pending changes to retire: the live chore now has the step as asked (the write
 * landed, or someone else made the same change), or the step is gone. Once retired, the live
 * chore is the only truth, so a later change on a phone shows at once.
 */
export function settledSteps(steps: ReadonlyArray<{ name: string; done: boolean }>, pending: Readonly<Record<string, PendingStep>>): string[] {
  return Object.keys(pending).filter((name) => {
    const step = steps.find((candidate) => candidate.name === name);
    return !step || step.done === pending[name].want;
  });
}

export type WeekStrip = {
  /** Today's household progress (done of scheduled). */
  progress: { done: number; total: number };
  /** Each member's week (points or stickers, streak), the leaderboard's order; null while the leaderboard is off, unknown or loading. */
  members: WeekMember[] | null;
};

/**
 * CH3-5: the compact "This week" strip on the tablet's Chores: the household's progress today,
 * and, only while the household shows its leaderboard, each member's points and streak.
 */
export function weekStrip(facts: DashboardFacts): WeekStrip | null {
  const chores = facts.chores;
  if (!chores) return null;
  const members = facts.streaks && !facts.streaksHidden ? facts.streaks.members : null;
  return { progress: { done: chores.todayDone, total: chores.todayTotal }, members };
}

export type DoneReward = { kind: 'points'; points: number } | { kind: 'sticker' } | { kind: 'none' };

/**
 * CH3-5: what a completion on the tablet earned the person, for "+12 for Sam": the chore's
 * worth today (`ChoreDetails.worth`, the shared point rules), nothing for a one-time chore they
 * made themselves (CH-20), a sticker for a child account, and never past the daily cap given
 * what they had today before. Unknown (no details, leaderboard off or loading): `none`.
 */
export function doneReward(entry: ChoreEntry, uid: string, strip: WeekStrip | null): DoneReward {
  const details = entry.details;
  const member = strip?.members?.find((candidate) => candidate.uid === uid);
  if (!details || !member || details.noReward || details.noPointsFor === uid) return { kind: 'none' };
  if (member.stickerMode) return { kind: 'sticker' };
  const points = Math.min(details.worth, Math.max(0, DAILY_POINT_CAP - member.todayPoints));
  return points > 0 ? { kind: 'points', points } : { kind: 'none' };
}

/** The celebration's words: "+12 for Sam", "A sticker for Mia", or "Done, Sam!". */
export function rewardLine(reward: DoneReward, name: string): string {
  const who = name.trim() || 'you';
  if (reward.kind === 'points') return `+${reward.points} for ${who}`;
  if (reward.kind === 'sticker') return `A sticker for ${who}`;
  return name.trim() ? `Done, ${name.trim()}!` : 'Done!';
}

/**
 * CH3-8: "Sam · today", "Sam · yesterday" or "Sam · Tue, Dec 2" for the detail sheet's last
 * completion (the household day it fell on); "Done · …" when the name is unknown.
 */
export function lastDoneLabel(last: { by: string | null; day: string }, today: string): string {
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last.day}T00:00:00Z`)) / 86_400_000);
  const when = days === 0 ? 'today' : days === 1 ? 'yesterday'
    : new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${last.day}T12:00:00Z`));
  return `${last.by?.trim() || 'Done'} · ${when}`;
}

/** How many coming chores the finished Chores view lists (CH3-2). */
export const FINISHED_NEXT = 3;

export type ChoresFinished = {
  /** Something was due today (done or not); false: nothing was scheduled, so nothing is celebrated. */
  scheduled: boolean;
  /** Chores completed today. */
  completed: number;
  /** Who did what today, latest first. */
  doneToday: DoneTodayEntry[];
  /** Points the household earned today; null when the leaderboard is off or not loaded. */
  points: number | null;
  /** The household's fair streak in days; null when there is none to show (nothing scheduled, off, not loaded). */
  streak: number | null;
  /** "Coming up tomorrow" when anything is due tomorrow, else "Coming up next". */
  nextLabel: string;
  /** The first `FINISHED_NEXT` open chores after today. */
  next: ChoreEntry[];
};

/**
 * CH3-2: what the tablet's Chores view shows once nothing is left for today: the count
 * done, who did what, the points and the household's streak (both only while the
 * household shows its leaderboard), and what comes next: tomorrow's chores when there are
 * any, else the next three. A household with nothing scheduled today earns no streak.
 */
export function choresFinished(facts: DashboardFacts): ChoresFinished | null {
  const chores = facts.chores;
  if (!chores) return null;
  const scheduled = chores.todayTotal > 0;
  const later = (chores.upcoming ?? []).filter((chore) => (chore.days ?? 0) > 0);
  const tomorrow = later.filter((chore) => chore.days === 1);
  const streaks = facts.streaks;
  return {
    scheduled,
    completed: chores.todayDone,
    doneToday: chores.doneToday ?? [],
    points: streaks && !facts.streaksHidden ? streaks.todayPoints : null,
    streak: scheduled && streaks && !facts.streaksHidden && streaks.household > 0 ? streaks.household : null,
    nextLabel: tomorrow.length > 0 ? 'Coming up tomorrow' : 'Coming up next',
    next: (tomorrow.length > 0 ? tomorrow : later).slice(0, FINISHED_NEXT),
  };
}

export const petsSection = (facts: DashboardFacts): PetState[] | null => facts.pets?.pets ?? null;

/**
 * The Pets view's grid (PE3-4): two columns up to four pets (one row of two, or two by two),
 * three from five on. The cards keep the order `petsSection` gives (by name), so a pet that
 * needs attention is highlighted in place and nobody taps the wrong pet after a reorder.
 */
export const tabletPetColumns = (count: number): 2 | 3 => (count >= 5 ? 3 : 2);

export type TabletPetCard = {
  /** Today's meals: "1 of 2 meals logged", or the one fact line of a pet without a daily goal, or the unavailable line. */
  meals: string;
  /** "Fed 50 min ago by Mia"; null when `meals` already says who fed (PE3-3) or the history is unknown. */
  lastFed: string | null;
  /** The next meal ("Next: dinner at 6:00 pm", the neutral "Next meal: evening"); null when the attention badge says it. */
  nextMeal: string | null;
  /** What needs attention, most urgent first: an overdue dose, else a meal due now. Never a guess (D-P3). */
  attention: { kind: 'medication' | 'meal'; label: string } | null;
  /** Today's target is met: the button reads **Fed ✓** (another tap still asks "Feed again?"). */
  fedDone: boolean;
  /** The fed ring, when today's meals have a goal. */
  ring: { fed: number; planned: number; progress: number; complete: boolean } | null;
};

/**
 * One pet card on the tablet (PE3-4), from the dashboard facts and the pet's live medication
 * dues. `medicationFailed`: the dues could not be read, so no medication claim is made.
 */
export function tabletPetCard(pet: PetState, medication: { dues: readonly MedicationDue[]; failed: boolean }): TabletPetCard {
  const overdue = medication.failed ? null : medicationAttention(medication.dues);
  const known = pet.fed !== null;
  const mealDue = known && pet.needsMeal && pet.mealLine ? pet.mealLine : null;
  const attention = overdue
    ? { kind: 'medication' as const, label: overdue.replace(/^\w/, (c) => c.toUpperCase()) }
    : mealDue ? { kind: 'meal' as const, label: mealDue } : null;
  const today = known ? pet.today : undefined;
  const goal = today && !today.rest && today.planned ? today.planned : null;
  const meals = !known
    ? pet.headline
    : pet.factLine ?? (goal !== null && today ? `${today.fed} of ${goal} ${goal === 1 ? 'meal' : 'meals'} logged` : pet.countLabel);
  const next = pet.slots ? pet.mealLine ?? null : pet.nextMealHint ?? null;
  return {
    meals,
    lastFed: known && !pet.factLine ? pet.headline : null,
    // The meal line is dropped only when the badge already says it (a medication badge wins and leaves it).
    nextMeal: next && !(attention?.kind === 'meal' && next === attention.label) ? next : null,
    attention,
    fedDone: pet.fed === true,
    ring: goal !== null && today ? { fed: today.fed, planned: goal, progress: Math.min(1, today.fed / goal), complete: today.complete } : null,
  };
}

export const maintenanceSection = (facts: DashboardFacts): MaintenanceItem[] | null => facts.maintenance?.items ?? null;

export const shoppingListsSection = (facts: DashboardFacts): Array<{ id: string; name: string; needed: number }> | null =>
  facts.shopping?.lists ?? null;

/** Calendar has no data of its own: every open chore due within the week and every dated maintenance item, from the sections that are on. */
export function calendarSection(facts: DashboardFacts, sections: DeviceSections): { chores: ChoreEntry[]; maintenance: MaintenanceItem[] } {
  return {
    chores: sections.chores ? facts.chores?.upcoming ?? [] : [],
    maintenance: sections.maintenance ? (facts.maintenance?.items ?? []).filter((item) => item.days !== null) : [],
  };
}

export type TimelineEntry =
  | { kind: 'chore'; key: string; days: number | null; chore: ChoreEntry }
  | { kind: 'maintenance'; key: string; days: number | null; item: MaintenanceItem };

export type TimelineGroup = { key: 'overdue' | 'today' | 'upcoming'; label: string; entries: TimelineEntry[] };

const TIMELINE_LABELS: Record<TimelineGroup['key'], string> = {
  overdue: 'Overdue',
  today: 'Today',
  upcoming: 'Upcoming',
};

/**
 * CA3-1: the tablet's Calendar as one timeline across every kind (chores and maintenance
 * now; the order never depends on which module an entry came from). Entries are sorted by
 * the date they show (`days`, whole household days from today): a snoozed reminder sits at
 * the date its row shows, not after the due-soon ones as Maintenance's urgency groups put
 * it. Groups: Overdue (past their day, or a service already over its mileage), Today and
 * Upcoming (the Calendar lists only dated entries; one without a date would sort last in
 * Upcoming). Ties keep chores before maintenance and each
 * module's own order. Chores have no time of day, so nothing is given an invented time.
 */
export function calendarTimeline(facts: DashboardFacts, sections: DeviceSections): TimelineGroup[] {
  const { chores, maintenance } = calendarSection(facts, sections);
  const entries: TimelineEntry[] = [
    ...chores.map((chore): TimelineEntry => ({ kind: 'chore', key: `c-${chore.id}`, days: chore.days ?? null, chore })),
    ...maintenance.map((item, index): TimelineEntry => ({ kind: 'maintenance', key: `m-${index}`, days: item.days, item })),
  ];
  const groupOf = (entry: TimelineEntry): TimelineGroup['key'] => {
    const overdue = entry.kind === 'chore' ? entry.chore.overdue : entry.item.overdue;
    if (overdue || (entry.days !== null && entry.days < 0)) return 'overdue';
    return entry.days === 0 ? 'today' : 'upcoming';
  };
  const order = (['overdue', 'today', 'upcoming'] as const);
  const sorted = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.days ?? Number.MAX_SAFE_INTEGER) - (b.entry.days ?? Number.MAX_SAFE_INTEGER) || a.index - b.index)
    .map(({ entry }) => entry);
  return order
    .map((key) => ({ key, label: TIMELINE_LABELS[key], entries: sorted.filter((entry) => groupOf(entry) === key) }))
    .filter((group) => group.entries.length > 0);
}

/** Names quick add matches against: every pet, and every open chore due today or within the week. */
export function quickAddTargets(facts: DashboardFacts): { pets: Array<{ id: string; name: string }>; chores: Array<{ id: string; title: string; roomName?: string | null }> } {
  const chores = new Map<string, { id: string; title: string; roomName?: string | null }>();
  for (const chore of [...(facts.chores?.todayWork ?? []), ...(facts.chores?.upcoming ?? [])]) chores.set(chore.id, { id: chore.id, title: chore.task, roomName: chore.room ?? null });
  return { pets: (facts.pets?.pets ?? []).map((pet) => ({ id: pet.id, name: pet.name })), chores: [...chores.values()] };
}

/** CH3-7: common chores offered when the library has few for this room (the owner's examples). */
export const COMMON_CHORES = ['Wash dishes', 'Wipe counters', 'Sweep floor', 'Take out trash'] as const;

/** The longest name a chore added on a tablet may have (the server's `MAX_TABLET_CHORE_NAME`). */
export const TABLET_CHORE_NAME_MAX = 120;

/**
 * CH3-7: the name chips of Add a chore: this room's library chores first, then the rest of the
 * library, then the common chores the library lacks, at most `limit`, each name once.
 */
export function addChoreChips(library: readonly ChoreLibraryEntry[], roomId: string | null, limit = 8): string[] {
  const here = roomId ? library.filter((entry) => entry.roomIds.includes(roomId)) : [];
  const rest = library.filter((entry) => !here.includes(entry));
  const seen = new Set<string>();
  const chips: string[] = [];
  for (const task of [...here.map((entry) => entry.task), ...rest.map((entry) => entry.task), ...COMMON_CHORES]) {
    const key = task.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    chips.push(task);
    if (chips.length === limit) break;
  }
  return chips;
}

/** CH3-7: who a chore added on a tablet may name: people with accounts (not kid profiles, HO-15d, nor guests), by name. */
export function choreAssigneeOptions(roster: readonly { uid: string; name: string; role: string; kind: string }[]): Array<{ uid: string; name: string }> {
  return roster
    .filter((person) => person.kind === 'account' && person.role !== 'guest')
    .map((person) => ({ uid: person.uid, name: person.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export type NewChoreAssignee = { kind: 'none' } | { kind: 'actor' } | { kind: 'member'; uid: string };
export type NewChoreIntent = { task: string; roomId: string; day: string; assignee: NewChoreAssignee };

/** CH3-7: the `chores.create` intent from the form, or null when the name is empty or too long. Nothing else is ever sent. */
export function newChoreIntent(form: { task: string; roomId: string | null; day: string; assignee: NewChoreAssignee }): NewChoreIntent | null {
  const task = form.task.replace(/\s+/g, ' ').trim();
  if (!task || task.length > TABLET_CHORE_NAME_MAX) return null;
  const roomId = form.roomId && form.roomId !== 'general' ? form.roomId : '';
  return { task, roomId, day: form.day, assignee: form.assignee };
}
