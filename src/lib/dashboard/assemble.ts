/**
 * Turns the dashboard's raw listener results into facts, keeping "still loading"
 * and "could not be read" apart from "empty". Pure (no Firebase), so the
 * readiness rules are unit tested:
 * - a section's facts exist only when every listener it needs has answered;
 * - a section whose listener failed is reported in `unavailable` and has no facts,
 *   so nothing ever shows a failed read as "nothing due", "all fed" or 0;
 * - a pet's feeding claim needs both feeding date-shape queries to have answered
 *   without error; otherwise the pet's `fed` is null ("unavailable").
 */
import { birthdayNamesOn } from '@/lib/profile/member-extras';
import { newestFirst } from '../pets/care';
import type { MissedEntry } from '../../../functions/src/shared/missed';
import { completedBefore, lastDoneBefore, STREAK_LIVE_DAYS, streakDaysCover, type StreakDaysDoc } from '../../../functions/src/shared/streak-days';
import { choreCompletionInstant, type CompletionFields } from '../../../functions/src/shared/completion';
import { addDays, localDay } from '../../../functions/src/shared/calendar';
import { computeChoreStats } from '../chores/stats';
import { cadencesByTemplate } from '../chores/series';
import type { ChoreRecord } from '../chores/dates';
import { computeHomeHealth, isScored } from '../maintenance/health';
import type { HomeAsset, Vehicle } from '../types';
import { householdDayZone, householdToday } from '../household-day';
import type { Notification } from '../types';
import type { ViewPermission } from '@functions/shared/push-audience';
import { unreadBellCount } from './notification-display';
import { publicDisplayName } from '../member-directory';
import { mayShowRanking, streakMembersFrom, streakTileModel } from './streaks';
import {
  computeChoreFacts,
  computeMaintenanceFacts,
  computePantryFacts,
  computePetFacts,
  computeShoppingFacts,
  recurringTemplateIdsFrom,
  withLastDone,
  choreLibrary,
  type DashboardFacts,
  type DashboardSection,
  type DashboardViewer,
  type FactLimits,
  type RawDoc,
} from './facts';

export type FeedingShape = 'timestamp' | 'string';

/** Raw listener results; a key stays undefined until its listener first answers. */
export type DashboardRaw = {
  rooms?: RawDoc[];
  templates?: RawDoc[];
  openChores?: RawDoc[];
  todayChores?: RawDoc[];
  /** Completed today by the legacy client `completedAt` string. */
  doneToday?: RawDoc[];
  /** Completed today by the authoritative server stamp `completedAtServer`. */
  doneTodayServer?: RawDoc[];
  lists?: RawDoc[];
  /** Items per list id; a list without an entry has not answered yet. */
  items?: Record<string, RawDoc[]>;
  pantry?: RawDoc[];
  assets?: RawDoc[];
  vehicles?: RawDoc[];
  pets?: RawDoc[];
  /** Recent feedings per pet and date shape; a missing shape has not answered yet. */
  feedings?: Record<string, Partial<Record<FeedingShape, RawDoc[]>>>;
  /** The notification window's documents, merged with `deduplicateNotifications` (counted at `now`). */
  notifications?: Notification[];
  /**
   * Completed chores (every retained completion), for streaks: read only while upkeep's
   * maintained closed days (`streakDays`) are missing or do not reach the live window (PF-5).
   */
  completedChores?: RawDoc[];
  /** PF-5: upkeep's maintained closed days (`stats/streak-days`); null when it does not exist. */
  streakDays?: StreakDaysDoc | null;
  /** PF-5: chores due in the live window by `originalDueDate` (today's are `todayChores`). */
  recentDue?: RawDoc[];
  /** PF-5: chores whose `dueDate` instant falls near the live window (older chores without `originalDueDate`). */
  recentDueLegacy?: RawDoc[];
  /** PF-5: completions in the live window by the server stamp (today's are `doneTodayServer`). */
  recentDoneServer?: RawDoc[];
  /** PF-5: completions in the live window by the legacy client string (today's are `doneToday`). */
  recentDoneLegacy?: RawDoc[];
  /**
   * The household's "Show leaderboard" setting (`chore-settings/preferences`);
   * undefined until read. Off hides the comparative streaks tile entirely.
   */
  leaderboard?: 'on' | 'off';
  /** Household membership records, for streaks. */
  members?: RawDoc[];
  /**
   * Household membership records for the birthday greeting (PR-25), read for every
   * member whatever their module permissions (any approved member may list members).
   */
  birthdayMembers?: RawDoc[];
  /** Missed days upkeep expired (CH-7, `stats/missed-recent`): they still break fair streaks. */
  missedRecent?: MissedEntry[];
};

/**
 * PF-5: what the streaks tile, the golden roof and a tablet's "last done" read. With upkeep's
 * closed days covering everything before the live window (`streakDaysCover`): the document
 * plus the open chores and the window's chores (merged by id). Otherwise every retained
 * completion plus the open chores, as before. Null while something needed has not answered
 * (the streaks tile also waits for the open chores; the golden roof's count does not).
 */
export function streakInputs(raw: DashboardRaw, today: string, zone: string): { chores: RawDoc[]; closed: StreakDaysDoc | null; completedCount: number; history: RawDoc[] } | null {
  const closed = raw.streakDays && streakDaysCover(raw.streakDays, today) ? raw.streakDays : null;
  if (closed) {
    if (!raw.recentDue || !raw.recentDueLegacy || !raw.recentDoneServer || !raw.recentDoneLegacy) return null;
    const merged = new Map<string, RawDoc>();
    [...(raw.openChores ?? []), ...raw.recentDue, ...raw.recentDueLegacy, ...raw.recentDoneServer, ...raw.recentDoneLegacy].forEach((chore) => merged.set(chore.id, chore));
    const chores = [...merged.values()];
    // The window's days come from the live chores (every completion from its first household
    // midnight), the days before it from the document.
    const windowStart = addDays(today, -STREAK_LIVE_DAYS);
    const instant = (chore: RawDoc) => choreCompletionInstant(chore as CompletionFields);
    const completed = chores.filter((chore) => {
      const at = instant(chore);
      return Boolean(at && localDay(at, zone) >= windowStart);
    });
    // Each repeating chore's latest completion before the window, as a chore record `choreHistory` reads.
    const lastDone: RawDoc[] = [...lastDoneBefore(closed, windowStart).entries()].map(([templateId, entry]) => ({
      id: `streak-days:${templateId}`, templateId, isCompleted: true,
      completedAtServer: { seconds: Math.floor(entry.at / 1000), nanoseconds: (entry.at % 1000) * 1e6 },
      completedByUid: entry.completedByUid, completedByName: entry.completedByName,
    }));
    return { chores, closed, completedCount: completedBefore(closed, windowStart) + completed.length, history: [...lastDone, ...completed] };
  }
  if (!raw.completedChores) return null;
  const merged = new Map<string, RawDoc>();
  [...(raw.openChores ?? []), ...raw.completedChores].forEach((chore) => merged.set(chore.id, chore));
  return { chores: [...merged.values()], closed: null, completedCount: raw.completedChores.length, history: raw.completedChores };
}

/** Extra failure keys: these hide one tile or badge and never make a section unavailable. */
export const STREAKS_FAILURE = 'streaks';
/** The leaderboard setting could not be read: the ranking stays hidden. */
export const LEADERBOARD_FAILURE = 'leaderboard';
export const HEALTH_FAILURE = 'health';
/** The birthday membership read failed: no greeting, nothing else hidden. */
export const BIRTHDAYS_FAILURE = 'birthdays';

export type DashboardAccess = Record<DashboardSection, boolean>;

/** Failure keys: section names, plus `feed:<petId>` for one pet's feeding history. */
export const feedingFailureKey = (petId: string) => `feed:${petId}`;

export function assembleDashboardFacts(
  raw: DashboardRaw,
  failed: ReadonlySet<string>,
  access: DashboardAccess,
  context: {
    viewer: DashboardViewer;
    now: Date;
    timeZone?: string | null;
    /** The household's first weekday (CA-16; absent: Monday): the streak tile's week, as on Chores. */
    weekStartsOn?: 0 | 1;
    recentFeedings: number;
    /** The member's view permissions, for the bell's category check (none: every category). */
    canView?: (permission: ViewPermission) => boolean;
    /** Preview caps (default) or none, for full section views (`SECTION_LIMITS`). */
    limits?: Readonly<FactLimits>;
  },
): { facts: DashboardFacts; loading: boolean } {
  const facts: DashboardFacts = {};
  // D-6: one household day for chores, maintenance and home health (device zone only
  // when the household has none).
  const zone = householdDayZone(context.timeZone);
  const today = householdToday(zone, context.now);
  const unavailable: DashboardSection[] = [];
  let loading = false;
  const section = (name: DashboardSection, ready: boolean, build: () => void) => {
    if (!access[name]) return;
    if (failed.has(name)) unavailable.push(name);
    else if (ready) build();
    else loading = true;
  };

  section('chores', Boolean(raw.rooms && raw.templates && raw.openChores && raw.todayChores && raw.doneToday && raw.doneTodayServer), () => {
    // Merged by document id: a chore found by more than one query counts once
    // (computeChoreFacts then reads its completion with `completionInstant`).
    const merged = new Map<string, RawDoc>();
    [...raw.openChores!, ...raw.todayChores!, ...raw.doneToday!, ...raw.doneTodayServer!].forEach((chore) => merged.set(chore.id, chore));
    facts.chores = computeChoreFacts([...merged.values()], raw.rooms!, context.viewer, context.now, recurringTemplateIdsFrom(raw.templates!, today), zone, raw.members, context.limits, cadencesByTemplate(raw.templates!, today));
    // CH3-8: a section view's rows know who did each chore last (upkeep's latest closed-day
    // completion per repeating chore and the window's completions; PF-5).
    const history = context.limits?.details && !failed.has(STREAKS_FAILURE) ? streakInputs(raw, today, zone)?.history : undefined;
    if (history) {
      const names = new Map((raw.members ?? []).map((member) => [member.id, publicDisplayName(member.displayName, '')]));
      facts.chores = withLastDone(facts.chores, history as unknown as ChoreRecord[], (uid) => names.get(uid) || undefined, zone);
    }
    // CH3-7: the library's names for the tablet's Add a chore.
    if (context.limits?.details) facts.chores = { ...facts.chores, library: choreLibrary(raw.templates!) };
  });

  const listsReady = Boolean(raw.lists && raw.lists.every((list) => raw.items?.[list.id] !== undefined));
  section('shopping', listsReady, () => {
    facts.shopping = computeShoppingFacts(raw.lists!, raw.items ?? {}, context.limits);
  });

  section('pantry', raw.pantry !== undefined, () => {
    facts.pantry = computePantryFacts(raw.pantry!, context.now, zone);
  });

  section('maintenance', Boolean(raw.assets && raw.vehicles), () => {
    facts.maintenance = computeMaintenanceFacts(raw.assets!, raw.vehicles!, context.now, zone, context.limits);
  });

  section('pets', raw.pets !== undefined, () => {
    const feedings = Object.fromEntries(raw.pets!.map((pet) => {
      const shapes = raw.feedings?.[pet.id];
      // Both date shapes must have answered, and neither may have failed.
      if (failed.has(feedingFailureKey(pet.id)) || !shapes?.timestamp || !shapes.string) return [pet.id, null];
      return [pet.id, newestFirst([shapes.timestamp, shapes.string] as Array<Array<RawDoc & { date: unknown }>>, context.recentFeedings)];
    }));
    facts.pets = computePetFacts(raw.pets!, feedings, context.now, zone);
    // A feeding history still loading (not failed) keeps the brief waiting.
    if (raw.pets!.some((pet) => !failed.has(feedingFailureKey(pet.id)) && !(raw.feedings?.[pet.id]?.timestamp && raw.feedings?.[pet.id]?.string))) loading = true;
  });

  // Streaks: Chores' own stats over every retained completion and the approved members.
  // The tile compares members, so it follows the Chores leaderboard setting: shown
  // only when the setting is known to be on, never while it is loading or unreadable.
  const leaderboard = failed.has(LEADERBOARD_FAILURE) ? 'unknown' : raw.leaderboard ?? 'unknown';
  if (access.chores && (raw.leaderboard === 'off' || failed.has(LEADERBOARD_FAILURE))) facts.streaksHidden = true;
  // Fair streaks (CH-19) need the open chores too (a missed day ends a streak), and
  // read days in the household's zone (D-6), like the Chores page; missed days that upkeep
  // expired (CH-7) still count as days left undone. The week is the household's (CA-16).
  // PF-5: from upkeep's maintained closed days and the live window when they reach it
  // (`streakInputs`), composed exactly as a full read would count them.
  const inputs = access.chores && !failed.has(STREAKS_FAILURE) ? streakInputs(raw, today, zone) : null;
  if (access.chores && mayShowRanking(leaderboard) && !failed.has('chores') && inputs && raw.openChores && raw.members && raw.missedRecent) {
    facts.streaks = streakTileModel(computeChoreStats(inputs.chores as unknown as ChoreRecord[], streakMembersFrom(raw.members), context.now, {
      today, timeZone: zone, missed: raw.missedRecent, weekStartsOn: context.weekStartsOn ?? 1, ...(inputs.closed ? { closed: inputs.closed } : {}),
    }));
  }

  // PR-25: members whose opt-in birthday is today, on the household day (D-6). Its own
  // listener, so a member without Chores access still sees the household's birthdays.
  if (!failed.has(BIRTHDAYS_FAILURE) && raw.birthdayMembers) {
    const names = birthdayNamesOn(raw.birthdayMembers as unknown as Array<Record<string, unknown>>, today);
    if (names.length > 0) facts.birthdays = names;
  }

  // HP-11b: the golden roof counts every retained completion, live (PF-5: the document's
  // completions before the live window plus the window's, or every completion while it is missing).
  if (inputs) facts.completedChores = inputs.completedCount;

  // Home health: Maintenance's own score (MA-10), in the household's time zone, from
  // the same assets and vehicles as the maintenance facts. Null when nothing is
  // tracked yet (no score is shown rather than a meaningless 100).
  if (access.maintenance && !failed.has('maintenance') && !failed.has(HEALTH_FAILURE) && raw.assets && raw.vehicles) {
    const overall = computeHomeHealth({
      assets: raw.assets as unknown as HomeAsset[],
      vehicles: raw.vehicles as unknown as Vehicle[],
      today,
      timeZone: zone,
    }).overall;
    facts.health = isScored(overall) ? overall : null;
  }

  // Counted here from the documents at `now` (expiry and the 7-day window move with time),
  // exactly as the bell counts them, never a number frozen at the last snapshot.
  section('notifications', raw.notifications !== undefined, () => {
    facts.notifications = { unread: unreadBellCount(raw.notifications!, { ...context.viewer, canView: context.canView }, context.now) };
  });

  if (unavailable.length > 0) facts.unavailable = unavailable;
  return { facts, loading };
}
