// What a wall tablet's section views show (docs/modules/devices/README.md, "Tablet shell").
// Pure selectors over the UNCAPPED section facts (`sectionFacts` from useDashboardData with
// `{ sections: true }`, built with `SECTION_LIMITS`). A tablet section view never renders
// from a dashboard preview fact (`facts`, built with `PREVIEW_LIMITS`): previews show a few
// entries; a section shows everything. Shopping list items come from the list's own live
// items (`neededListItems`); household notices from the tablet's own six queries.

import type { ChoreEntry, DashboardFacts, DoneTodayEntry, MaintenanceItem, PetState, RoomState } from '@/lib/dashboard/facts';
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
