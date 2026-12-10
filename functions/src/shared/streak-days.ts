// Fair streaks' inputs (CH-19) and the dashboard's maintained chore
// statistics (audit 3 PF-5). Pure; shared by server upkeep (which writes
// stats/streak-days) and the web app (Chores page and dashboard).
//
// A fair streak needs, for every day it looks back over (up to
// STREAK_LOOKBACK_DAYS), how many chores were due and how many of those were
// done by the end of that day. Reading every retained completion to learn
// that makes the dashboard slower every month (PF-5). Upkeep therefore keeps
// those per-day counts for the closed days (through yesterday), plus the
// closed days' completion total (the golden roof) and each repeating chore's
// latest completion (a wall tablet's "last done"). The dashboard reads that
// one document and only the last STREAK_LIVE_DAYS days of chores live, and
// composes them (`composeStreakDays`) into exactly what a full read gives.
import {resolveAssigneeUid, type AssigneePerson} from "./assignee";
import {addDays, isDayString} from "./calendar";
import {
  pointsDueDay, type DayOf, type PointsChore,
} from "./chore-points";
import {choreCompletionInstant} from "./completion";
import {MAX_MISSED_ENTRIES} from "./missed";

/** Days back a streak looks (completed chores are kept 90 days). */
export const STREAK_LOOKBACK_DAYS = 90;
/** Document id of the maintained statistics under households/{id}/stats. */
export const STREAK_DAYS_DOC_ID = "streak-days";
/**
 * Days before today the dashboard reads live (chores due, and completions,
 * from that day on). The document is used only while it covers every day
 * before that window (`through` at least the day before it).
 */
export const STREAK_LIVE_DAYS = 7;

export type DueDay = {total: number; done: number};
export type DueDays = Map<string, DueDay>;
/** Per-day counts for the household and for each member (by uid). */
export type StreakDays = {
  household: DueDays;
  members: Map<string, DueDays>;
};

export type StreakChore = PointsChore & {
  id?: unknown;
  occurrenceKey?: unknown;
  completedByName?: unknown;
};

export type StreakMissed = {
  key?: string;
  day: string;
  assignedToUid: string | null;
};

/** A repeating chore's completion (the fields its label needs). */
export type LastDone = {
  /** Household day of `at`. */
  day: string;
  at: number;
  completedByUid: string | null;
  completedByName: string | null;
};

/** The stored document, read (`readStreakDaysDoc`). */
export type StreakDaysDoc = StreakDays & {
  /** The last closed day the counts cover (the household's yesterday). */
  through: string;
  /** Retained completions per completion day, on or before `through`. */
  completed: Map<string, number>;
  /**
   * Per chore template id, newest first: the latest completion of each of its
   * days from `through` back to the earliest first day a live window may have
   * (`through` - 6), and the latest one before those (`lastDoneBefore`).
   */
  lastDone: Map<string, LastDone[]>;
};

/**
 * Completions on days before `day` (the live window's first day).
 * @param {StreakDaysDoc} doc The document.
 * @param {string} day First day not counted.
 * @return {number} Count.
 */
export const completedBefore = (doc: StreakDaysDoc, day: string): number => {
  let total = 0;
  for (const [date, count] of doc.completed) if (date < day) total += count;
  return total;
};

/**
 * Each chore template's latest completion on a day before `day`.
 * @param {StreakDaysDoc} doc The document.
 * @param {string} day First day not included.
 * @return {Map<string, LastDone>} By template id.
 */
export const lastDoneBefore = (
  doc: StreakDaysDoc,
  day: string,
): Map<string, LastDone> => {
  const result = new Map<string, LastDone>();
  for (const [templateId, entries] of doc.lastDone) {
    const entry = entries.find((item) => item.day < day);
    if (entry) result.set(templateId, entry);
  }
  return result;
};

/**
 * A fair streak (CH-19) from due days: walking back from today, each day with
 * chores due counts when all of them were done by the end of that day; the
 * first day with one left undone ends it. Today, while something due today is
 * still open, is not counted and does not break it.
 * @param {DueDays} dueDays Due and done counts per day.
 * @param {string} today Household day.
 * @return {object} The streak and whether today is still open.
 */
export const fairStreak = (
  dueDays: ReadonlyMap<string, DueDay>,
  today: string,
): {streak: number; activeToday: boolean} => {
  const days = [...dueDays.keys()].filter((day) => day <= today)
    .sort().reverse();
  let streak = 0;
  let activeToday = true;
  for (const day of days) {
    const entry = dueDays.get(day) as DueDay;
    const allDone = entry.done >= entry.total;
    if (day === today) {
      if (allDone) streak += 1;
      else activeToday = false;
      continue;
    }
    if (!allDone) break;
    streak += 1;
  }
  return {streak, activeToday};
};

/**
 * The first day a streak may count. `stats/missed-recent` keeps 90 days but
 * at most MAX_MISSED_ENTRIES, latest first: once it is at that cap, days up
 * to its oldest entry may have lost entries, so they are unknown and a streak
 * ends there (only the days after the oldest entry are vouched for).
 * @param {StreakMissed[] | undefined} missed Expired missed days.
 * @param {string} from The lookback's first day.
 * @return {string} The first day a streak may count.
 */
export const missedHorizon = (
  missed: ReadonlyArray<{day: string}> | undefined,
  from: string,
): string => {
  if (!missed || missed.length < MAX_MISSED_ENTRIES) return from;
  const oldest = missed.reduce((day, entry) =>
    (entry.day < day ? entry.day : day), missed[0].day);
  const vouched = addDays(oldest, 1);
  return vouched > from ? vouched : from;
};

/** The first day a streak looks at on `today`. */
export const streakStart = (
  today: string,
  missed?: ReadonlyArray<{day: string}>,
): string => missedHorizon(missed, addDays(today, -STREAK_LOOKBACK_DAYS));

const countDay = (days: DueDays, due: string, done: boolean) => {
  const day = days.get(due) ?? {total: 0, done: 0};
  day.total += 1;
  if (done) day.done += 1;
  days.set(due, day);
};

/**
 * Due and done counts per day in [from, to], for the household (every chore
 * due) and per member (the chores assigned to them, `resolveAssigneeUid`;
 * members not in `members` are left out). A chore counts as done on its day
 * when it was completed by the end of that day (by anyone). Expired missed
 * days (CH-7) count as days left undone, unless a chore still holds their
 * occurrence.
 * @param {StreakChore[]} chores Chores (open and completed).
 * @param {AssigneePerson[]} members Household members.
 * @param {DayOf} dayOf Day of an instant (household zone).
 * @param {object} range First and last day, and the missed entries.
 * @return {StreakDays} The counts.
 */
export const streakDueDays = (
  chores: readonly StreakChore[],
  members: readonly AssigneePerson[],
  dayOf: DayOf,
  range: {from: string; to: string; missed?: readonly StreakMissed[]},
): StreakDays => {
  const household: DueDays = new Map();
  const byMember = new Map<string, DueDays>(
    members.map((member) => [member.uid, new Map()]));
  const inRange = (day: string) => day >= range.from && day <= range.to;
  for (const chore of chores) {
    const due = pointsDueDay(chore, dayOf);
    if (!due || !inRange(due)) continue;
    const finished = choreCompletionInstant(chore);
    const done = Boolean(finished && dayOf(finished) <= due);
    countDay(household, due, done);
    const assignee = resolveAssigneeUid(chore, members);
    const own = assignee ? byMember.get(assignee) : undefined;
    if (own) countDay(own, due, done);
  }
  const held = new Set(chores.flatMap((chore) =>
    typeof chore.occurrenceKey === "string" && chore.occurrenceKey ?
      [chore.occurrenceKey] : []));
  for (const missed of range.missed ?? []) {
    if (missed.key && held.has(missed.key)) continue;
    if (!inRange(missed.day)) continue;
    countDay(household, missed.day, false);
    const own = missed.assignedToUid ?
      byMember.get(missed.assignedToUid) : undefined;
    if (own) countDay(own, missed.day, false);
  }
  return {household, members: byMember};
};

const filled = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * What upkeep stores on `today`: the closed days (from the lookback's start
 * through yesterday), the closed days' completion total and each repeating
 * chore's latest completion. Firestore shape: days as "YYYY-MM-DD" keys with
 * [total, done] pairs.
 * @param {StreakChore[]} chores Every chore of the household.
 * @param {AssigneePerson[]} members Household members.
 * @param {StreakMissed[]} missed `stats/missed-recent` entries.
 * @param {DayOf} dayOf Day of an instant (household zone).
 * @param {string} today Household day.
 * @return {object} The document's fields (without timestamps).
 */
export const buildStreakDaysDoc = (
  chores: readonly StreakChore[],
  members: readonly AssigneePerson[],
  missed: readonly StreakMissed[],
  dayOf: DayOf,
  today: string,
): Record<string, unknown> => {
  const through = addDays(today, -1);
  const days = streakDueDays(chores, members, dayOf,
    {from: streakStart(today, missed), to: through, missed});
  const pairs = (map: DueDays) => Object.fromEntries([...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, entry]) => [day, [entry.total, entry.done]]));
  const completed: Record<string, number> = {};
  // Per template, the latest completion of each day.
  const byDay = new Map<string, Map<string, LastDone>>();
  for (const chore of chores) {
    const at = choreCompletionInstant(chore);
    const day = at ? dayOf(at) : null;
    if (!at || !day || day > through) continue;
    completed[day] = (completed[day] ?? 0) + 1;
    if (!filled(chore.templateId)) continue;
    const days = byDay.get(chore.templateId) ?? new Map<string, LastDone>();
    byDay.set(chore.templateId, days);
    const previous = days.get(day);
    if (previous && previous.at >= at.getTime()) continue;
    days.set(day, {
      day,
      at: at.getTime(),
      completedByUid: filled(chore.completedByUid) ?
        chore.completedByUid : null,
      // A label only, never an email.
      completedByName: filled(chore.completedByName) &&
        !chore.completedByName.includes("@") ?
        chore.completedByName : null,
    });
  }
  // Keep the days a live window may start after, and the latest one before.
  const earliestWindow = addDays(through, -(STREAK_LIVE_DAYS - 1));
  const lastDone: Record<string, LastDone[]> = {};
  for (const [templateId, days] of [...byDay.entries()].sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const kept: LastDone[] = [];
    for (const entry of [...days.values()].sort((a, b) => b.at - a.at)) {
      kept.push(entry);
      if (entry.day < earliestWindow) break;
    }
    lastDone[templateId] = kept;
  }
  return {
    kind: "streak-days",
    version: 1,
    through,
    household: pairs(days.household),
    members: Object.fromEntries([...days.members.entries()]
      .filter(([, map]) => map.size > 0)
      .map(([uid, map]) => [uid, pairs(map)])),
    completed: Object.fromEntries(Object.entries(completed)
      .sort(([a], [b]) => a.localeCompare(b))),
    lastDone,
  };
};

const readPairs = (value: unknown): DueDays => {
  const map: DueDays = new Map();
  if (!value || typeof value !== "object") return map;
  for (const [day, pair] of Object.entries(value)) {
    if (!isDayString(day) || !Array.isArray(pair)) continue;
    const [total, done] = pair;
    if (typeof total !== "number" || typeof done !== "number") continue;
    if (!Number.isFinite(total) || !Number.isFinite(done)) continue;
    map.set(day, {total, done});
  }
  return map;
};

/**
 * The stored document, read defensively. Null when it is missing or not a
 * version this reader knows (the dashboard then reads the full history).
 * @param {unknown} data Firestore data (or undefined).
 * @return {StreakDaysDoc | null} The document.
 */
export const readStreakDaysDoc = (data: unknown): StreakDaysDoc | null => {
  if (!data || typeof data !== "object") return null;
  const raw = data as Record<string, unknown>;
  if (raw.version !== 1 || !isDayString(raw.through)) return null;
  const members = new Map<string, DueDays>();
  if (raw.members && typeof raw.members === "object") {
    for (const [uid, value] of Object.entries(raw.members)) {
      members.set(uid, readPairs(value));
    }
  }
  const lastDone = new Map<string, LastDone[]>();
  if (raw.lastDone && typeof raw.lastDone === "object") {
    for (const [templateId, value] of Object.entries(raw.lastDone)) {
      if (!Array.isArray(value)) continue;
      const entries: LastDone[] = [];
      for (const item of value) {
        const entry = item as Record<string, unknown> | null;
        if (!entry || typeof entry.at !== "number" ||
          !isDayString(entry.day)) continue;
        entries.push({
          day: entry.day,
          at: entry.at,
          completedByUid: filled(entry.completedByUid) ?
            entry.completedByUid : null,
          completedByName: filled(entry.completedByName) ?
            entry.completedByName : null,
        });
      }
      lastDone.set(templateId, entries.sort((a, b) => b.at - a.at));
    }
  }
  const completed = new Map<string, number>();
  if (raw.completed && typeof raw.completed === "object") {
    for (const [day, count] of Object.entries(raw.completed)) {
      if (isDayString(day) && typeof count === "number" &&
        Number.isFinite(count) && count > 0) completed.set(day, count);
    }
  }
  return {
    through: raw.through,
    household: readPairs(raw.household),
    members,
    completed,
    lastDone,
  };
};

/**
 * Whether the document covers every day before the live window on `today`
 * (its `through` is at least the day before the window's first day).
 * @param {StreakDaysDoc} doc The document.
 * @param {string} today Household day.
 * @return {boolean} Usable.
 */
export const streakDaysCover = (doc: StreakDaysDoc, today: string): boolean =>
  doc.through >= addDays(today, -STREAK_LIVE_DAYS - 1) && doc.through < today;

/**
 * Exactly the due days a full read would give, from the document for the
 * days before the live window and the live chores for every day of the
 * window (`liveFrom` through today; a day the document also holds is
 * counted live, so an edit to it since upkeep ran shows at once). A day
 * before the window that still has an open chore due counts as left undone
 * even when the document says otherwise (a chore reopened since upkeep ran).
 * @param {StreakDaysDoc} doc The stored closed days.
 * @param {StreakChore[]} live Every chore due in the live window, and every
 *   open chore.
 * @param {AssigneePerson[]} members Household members.
 * @param {DayOf} dayOf Day of an instant (household zone).
 * @param {object} range Today, the streak's first day, the live window's
 *   first day (default: the day after the document's last) and missed
 *   entries.
 * @return {StreakDays} The counts from `from` through today.
 */
export const composeStreakDays = (
  doc: StreakDaysDoc,
  live: readonly StreakChore[],
  members: readonly AssigneePerson[],
  dayOf: DayOf,
  range: {
    from: string; today: string; liveFrom?: string;
    missed?: readonly StreakMissed[];
  },
): StreakDays => {
  const after = addDays(doc.through, 1);
  // The document is used only up to the window (never past its own days).
  const liveFrom = range.liveFrom && range.liveFrom < after ?
    range.liveFrom : after;
  const closedThrough = addDays(liveFrom, -1);
  const recent = streakDueDays(live, members, dayOf, {
    from: liveFrom > range.from ? liveFrom : range.from,
    to: range.today,
    missed: range.missed,
  });
  const closedFrom = range.from;
  const copy = (map: DueDays | undefined, into: DueDays) => {
    for (const [day, entry] of map ?? []) {
      if (day >= closedFrom && day <= closedThrough) into.set(day, {...entry});
    }
  };
  const household: DueDays = new Map();
  copy(doc.household, household);
  const byMember = new Map<string, DueDays>(members.map((member) => {
    const own: DueDays = new Map();
    copy(doc.members.get(member.uid), own);
    return [member.uid, own];
  }));
  // A chore still open and due on a closed day leaves that day undone.
  for (const chore of live) {
    if (choreCompletionInstant(chore)) continue;
    const due = pointsDueDay(chore, dayOf);
    if (!due || due < closedFrom || due > closedThrough) continue;
    countDay(household, due, false);
    const assignee = resolveAssigneeUid(chore, members);
    const own = assignee ? byMember.get(assignee) : undefined;
    if (own) countDay(own, due, false);
  }
  for (const [day, entry] of recent.household) household.set(day, entry);
  for (const [uid, map] of recent.members) {
    const own = byMember.get(uid);
    if (!own) continue;
    for (const [day, entry] of map) own.set(day, entry);
  }
  return {household, members: byMember};
};
