// What a wall tablet's section views show (docs/modules/devices/README.md, "Tablet shell").
// Pure selectors over the UNCAPPED section facts (`sectionFacts` from useDashboardData with
// `{ sections: true }`, built with `SECTION_LIMITS`). A tablet section view never renders
// from a dashboard preview fact (`facts`, built with `PREVIEW_LIMITS`): previews show a few
// entries; a section shows everything. Shopping list items come from the list's own live
// items (`neededListItems`); household notices from the tablet's own six queries.

import type { ChoreEntry, DashboardFacts, DoneTodayEntry, MaintenanceItem, PetState, RoomState } from '@/lib/dashboard/facts';
import type { DeviceSections } from './types';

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

export type TimelineGroup = { key: 'overdue' | 'today' | 'upcoming' | 'undated'; label: string; entries: TimelineEntry[] };

const TIMELINE_LABELS: Record<TimelineGroup['key'], string> = {
  overdue: 'Overdue',
  today: 'Today',
  upcoming: 'Upcoming',
  undated: 'No date',
};

/**
 * CA3-1: the tablet's Calendar as one timeline across every kind (chores and maintenance
 * now; the order never depends on which module an entry came from). Entries are sorted by
 * the date they show (`days`, whole household days from today): a snoozed reminder sits at
 * the date its row shows, not after the due-soon ones as Maintenance's urgency groups put
 * it. Groups: Overdue (past their day, or a service already over its mileage), Today,
 * Upcoming, then anything without a date. Ties keep chores before maintenance and each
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
    if (entry.days === null) return 'undated';
    return entry.days === 0 ? 'today' : 'upcoming';
  };
  const order = (['overdue', 'today', 'upcoming', 'undated'] as const);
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
