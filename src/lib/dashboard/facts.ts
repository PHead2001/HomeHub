/**
 * Exact dashboard facts, computed in the browser from the household documents the
 * viewer is allowed to read. Pure: the caller loads the documents (only for
 * sections the member can view) and passes them in. Counts mirror the server
 * overview aggregation (`src/ai/overview-facts.ts`) so the dashboard and the AI
 * Overview agree, but nothing here calls a model or uses the AI quota.
 */
import { relativeDays, toDateValue } from './dates';
import { choreDueKey, completionInstant, diffDayKeys, type ChoreRecord } from '../chores/dates';
import { collapseMissedRecurring } from '../chores/list';
import { isAssignedTo, resolveAssigneeUid, type AssigneePerson } from '../../../functions/src/shared/assignee';
import { daysUntilExpiry } from '../shopping/pantry';
import { isUsedUpPantryDoc } from '../shopping/pantry-batches';
import { feedingCountLabel, feedingFactLine, feedingHeadline, knownFoodType, type FeedingEntry } from '../pets/care';
import { feedTarget, mealCountLabel, mealHeadline, mealStatus, needsMeal } from '../pets/meal-plan';
import { knownFromLogs, type KnownFeedings } from '../pets/feed-decision';
import type { FoodType, PetProfile, PortionUnit } from '../pets/types';
import type { HealthResult } from '../maintenance/health';
import type { StreakTileModel } from './streaks';
import {
  buildMaintenanceReminders,
  dateStatus,
  mileageStatus,
  type AssetInput,
  type MaintenanceReminder,
  type ReminderStatus,
  type VehicleInput,
} from '../../../functions/src/shared/maintenance-reminders';
import { reminderBadgeLabel, reminderDueDetail } from '../maintenance/reminder-copy';
import { reminderGroupKey, remindersByUrgency } from '../maintenance/reminder-groups';
import { diffDays, localDay, safeTimeZone, toDay } from '../../../functions/src/shared/calendar';
// household-zone, not household-day (which adds a React hook): keeps this module importable from server code and server tests.
import { householdDayZone, householdToday } from '../household-zone';
import { normalizeRecurrence, type RecurrenceInput } from '../../../functions/src/shared/recurrence';
import { OPEN_WINDOW_DAYS, choreSeriesKey, laterOccurrenceIds } from '../chores/series';
import { choreHistory } from '../chores/detail';
import { POINTS, earnsPoints, type PointsChore } from '../../../functions/src/shared/chore-points';

export type RawDoc = Record<string, unknown> & { id: string };

export type DashboardViewer = { uid: string; email: string };

/** Open chores kept per room: the most the wide layout shows inline (HP-13a). */
export const ROOM_CHORES = 5;

export type RoomStatus = 'overdue' | 'due' | 'clear';

export type RoomState = {
  id: string;
  name: string;
  /** The room's icon name (Chores' `RoomIcon`), when the room document has one. */
  icon?: string;
  overdue: number;
  dueToday: number;
  /** Open chores due later than today. */
  upcoming: number;
  doneToday: number;
  status: RoomStatus;
  /**
   * Up to five open chores (`ROOM_CHORES`) for peeks, the room's label and the inline
   * touch lines (HP-10, HP-13a): overdue first (most
   * overdue first), then today's, then the soonest within the upcoming window; undated
   * chores last; anything beyond `UPCOMING_DAYS` is left out.
   */
  chores: Array<{
    id: string;
    task: string;
    dueLabel: string;
    overdue: boolean;
    /** Who it is assigned to, as in `ChoreEntry.assigneeKey` ('' unassigned). Never shown. */
    assigneeKey?: string;
    /** The assignee's name (never an email), as in `ChoreEntry.assignee`. */
    assignee?: string | null;
    /** Section views only, as in `ChoreEntry`: an undated chore is listed only here, so a room's tablet opens its sheet from this (CH3-8). */
    due?: ChoreEntry['due'];
    details?: ChoreDetails;
  }>;
};

/** An open chore as the dashboard lists it (next up, today's work). */
export type ChoreEntry = {
  id: string;
  task: string;
  dueLabel: string;
  overdue: boolean;
  mine: boolean;
  /**
   * HP-32a: the assignee's name (member record, else the chore's stored display name);
   * never an email. Null when unassigned or the name is unknown.
   */
  assignee?: string | null;
  /** Who it is assigned to, for grouping: a member uid, else the lower-cased email, else '' (unassigned). Never shown. */
  assigneeKey?: string;
  /** `overdue`, `today`, `later` (within or beyond the week) or `none` (no date). */
  due?: 'overdue' | 'today' | 'later' | 'none';
  /** The first room's name ("Kitchen", "Around the house"). */
  room?: string;
  /** Older missed instances of the same series folded into this one ("+2 earlier missed"). */
  missed?: number;
  /** Whole household days to the due day (negative when overdue); null without a date (CA3-1 sorts by it). */
  days?: number | null;
  /** Section views only (`FactLimits.details`): the wall tablet's rows and detail sheet (CH3-1, CH3-6, CH3-8). */
  details?: ChoreDetails;
};

/**
 * What a wall tablet's Chores rows and detail sheet show beyond the list entry (CH3-1, CH3-6,
 * CH3-8). Only in section facts (`SECTION_LIMITS`), never in the dashboard's previews (nor in
 * the house snapshot saved from them).
 */
export type ChoreDetails = {
  /** Every room bucket the chore counts in (room ids, `GENERAL_ROOM_ID` or `UNKNOWN_ROOM_ID`), so a Kitchen and Hall chore is in both. */
  roomIds: string[];
  /** The steps in order, each ticked or not (`completedSubTasks` of steps the chore still has). */
  steps: Array<{ name: string; done: boolean }>;
  /** The chore's notes (its instructions), trimmed; '' without. */
  notes: string;
  /** The library chore it belongs to ('' for a one-time chore without one): its history is the series'. */
  templateId: string;
  /**
   * Points a completion today earns before the daily cap (`choreBasePoints` read for today:
   * base, a step each, on time when due today or later). The completer may get fewer (the cap)
   * or none (`noPointsFor`).
   */
  worth: number;
  /** CH-20: the person who gets no points for it (a one-time chore they made themselves), else absent. */
  noPointsFor?: string;
  /** CH3-7: added at face level on a wall tablet: nobody earns points for it ("No points"). */
  noReward?: boolean;
  /** The latest completion of this chore's series in the retained 90 days (filled in by `withLastDone`), else absent. */
  lastDone?: { by: string | null; day: string };
};

/** A chore completed on the household's today (CH3-2: who did what today). */
export type DoneTodayEntry = {
  id: string;
  task: string;
  /** Who completed it (member name, else the completion's stored name); null when unknown. Never an email. */
  by: string | null;
  room?: string;
};

export type ChoreFacts = {
  mineOpen: number;
  mineOverdue: number;
  mineDueToday: number;
  /** Household-wide chores scheduled for today (done or not). */
  todayTotal: number;
  todayDone: number;
  overdueTotal: number;
  rooms: RoomState[];
  /** Household next-up list (everyone's open chores, soonest first, yours first on a tie). */
  nextUp: ChoreEntry[];
  /** HP-11a: the reader's own open chores (overdue, today, then within the upcoming window), soonest first. */
  mineNext: ChoreEntry[];
  /**
   * HP-32a, HP-33b: every open chore that is overdue or due today, the household's work
   * for today (most overdue first, yours first on a tie), at most `TODAY_WORK_MAX`.
   */
  todayWork?: ChoreEntry[];
  /** Open overdue or due-today chores in all (`todayWork` may be capped). */
  todayWorkTotal?: number;
  /** Older missed instances of repeating chores, folded into their latest one (never counted as done). */
  missed?: number;
  /** Section views only (`SECTION_LIMITS`): every open chore due within the next week, overdue first. Empty in previews. */
  upcoming?: ChoreEntry[];
  /** CH3-2: chores completed on the household's today, latest first. */
  doneToday?: DoneTodayEntry[];
  /** CH3-6: open chores due tomorrow (every generated day counts, also one whose today is still open). */
  tomorrowTotal?: number;
  /**
   * Section views only (`FactLimits.details`): the household's chore library, a name per
   * library chore with its rooms, for the wall tablet's Add a chore chips (CH3-7). Names only:
   * steps, repeats and assignments of the library stay on phones.
   */
  library?: ChoreLibraryEntry[];
};

/** The most chores `todayWork` lists (the tile shows fewer; the rest is "+N more" to /chores). */
export const TODAY_WORK_MAX = 20;

/** The most needed items the Shopping tile lists (HP-36a: the top 6, each with a tick, HP-33c). */
export const SHOPPING_TILE_ITEMS = 6;

/**
 * How many entries each list in the facts may hold. The dashboard draws short previews
 * (`PREVIEW_LIMITS`, the default); a full section view, such as a wall tablet's Chores or
 * Maintenance page, asks for `SECTION_LIMITS` (no caps), so no work is ever silently left out
 * there. `upcoming` (every open chore due within the next week) exists only for section views.
 */
export type FactLimits = {
  todayWork: number;
  roomChores: number;
  nextUp: number;
  mineNext: number;
  upcoming: number;
  maintenanceItems: number;
  shoppingItems: number;
  /** Chore entries carry `details` (section views only: steps, notes, rooms, points). */
  details: boolean;
};

export const PREVIEW_LIMITS: Readonly<FactLimits> = Object.freeze({
  todayWork: TODAY_WORK_MAX,
  roomChores: ROOM_CHORES,
  nextUp: 5,
  mineNext: 5,
  upcoming: 0,
  maintenanceItems: 6,
  shoppingItems: SHOPPING_TILE_ITEMS,
  details: false,
});

export const SECTION_LIMITS: Readonly<FactLimits> = Object.freeze({
  todayWork: Infinity,
  roomChores: Infinity,
  nextUp: Infinity,
  mineNext: Infinity,
  upcoming: Infinity,
  maintenanceItems: Infinity,
  shoppingItems: Infinity,
  details: true,
});

export type ShoppingTileItem = { id: string; name: string; listId: string; listName: string; quantity: number };

export type ShoppingFacts = {
  activeLists: number;
  neededItems: number;
  /** The first needed items (lists by name, oldest first within a list), at most `SHOPPING_TILE_ITEMS`. */
  firstItems: ShoppingTileItem[];
  lists: Array<{ id: string; name: string; needed: number }>;
};

export type PantryFacts = {
  total: number;
  fridgeItems: number;
  expired: number;
  expiringSoon: number;
  nearest: Array<{ name: string; days: number; label: string }>;
};

export type MaintenanceItem = {
  label: string;
  kind: 'asset' | 'vehicle';
  /** HVAC/heating/cooling assets, used by the living house's outdoor unit. */
  climate: boolean;
  /** Whole days to the due date (negative when past); null without a date. Not the trigger: see `trigger`. */
  days: number | null;
  /** The reminder's own status from `buildMaintenanceReminders`. */
  status: ReminderStatus;
  /** What set the status: the due date, or the mileage threshold (vehicle services). */
  trigger: 'date' | 'mileage';
  /** Maintenance's badge text: "Overdue", "Due today", "Expires soon", "Snoozed"... (`reminderBadgeLabel`). */
  statusLabel: string;
  /** Snoozed by a member (MA-9): shown muted, never counted as due. */
  snoozed: boolean;
  /** Maintenance's "when" line: "Due Aug 1, 2026", "At 49,000 mi · 250 mi over" (`reminderDueDetail`). */
  detail: string;
  overdue: boolean;
  dueSoon: boolean;
  href: string;
};

export type MaintenanceFacts = {
  /** HP-8: active HVAC/heating/cooling assets; the house draws its outdoor unit only when there is one. */
  climateAssets: number;
  overdue: number;
  dueSoon: number;
  needsAttention: number;
  next: MaintenanceItem | null;
  items: MaintenanceItem[];
  vehicleDue: boolean;
  climateDue: boolean;
  vehicles: number;
};

/** What the dashboard's one-tap Fed (HP-33a) logs: the pet's usual portion and latest food type. */
export type PetFeed = {
  amount: number;
  unit: PortionUnit;
  /** Planned feedings per day (null when unknown); with meal slots, today's planned meals. */
  perDay: number | null;
  /** With meal slots: log the portion of the meal the feed is assigned to (PE-22d). */
  portionFromSlot?: boolean;
  /** The latest feeding's food type (`knownFoodType`), Dry without history. */
  foodType: FoodType;
  /** Last feed and today's count from the loaded logs (the duplicate check's fallback). */
  known: KnownFeedings;
};

export type PetState = {
  id: string;
  name: string;
  type: string;
  photoUrl?: string;
  /** The photo hint saved with the pet's type (`dataAiHint`), so species art draws the right animal for "Other". */
  dataAiHint?: string;
  lastFedAt: Date | null;
  lastFedBy: string | null;
  /**
   * Today's feeding target is met (every meal slot fed, or the legacy count),
   * or null when the feeding history could not be read (still loading or a
   * query failed): then nothing is claimed, neither fed nor hungry.
   */
  fed: boolean | null;
  /**
   * A confirmed meal slot is due now (its time passed unfed, Pets' `needsMeal`):
   * the only "needs food" the dashboard shows (bowl, amber chip, one-tap Fed,
   * the brief). Never for a pet without confirmed slots, never because a later
   * meal is still ahead (D-P3, PE-31).
   */
  needsMeal?: boolean;
  /** The pet has confirmed meal times today (Pets' slot status); false: the legacy daily count. */
  slots?: boolean;
  /** The meal-slot status line ("Dinner due 6:00 pm", "Next: dinner at 6:00 pm"); absent without slots. */
  mealLine?: string;
  /** "1 of 2 today", "Fed once today", "Not fed today" (Pets' `feedingCountLabel`), or the unavailable line. */
  countLabel: string;
  /** "Fed 2 h ago by Sam", "No feedings logged yet" (Pets' `feedingHeadline`), or the unavailable line. */
  headline: string;
  /**
   * A pet with neither meal times nor a daily goal: one line with today's
   * feedings and who logged the latest ("Fed once today, just now by Sam",
   * "Last fed yesterday by Sam"; Pets' `feedingFactLine`), for rows that would
   * otherwise join the count and the headline ("Fed once today · Fed just now",
   * PE3-3). Absent otherwise.
   */
  factLine?: string;
  /**
   * Today's meals as numbers, for the tablet's fed ring and "1 of 2 meals logged" (PE3-4): meal
   * slots fed of today's planned slots with confirmed meal times, else the legacy count of
   * today's feedings and its daily goal (`planned` null without one). `rest`: an off-day, or a
   * non-daily legacy plan, where nothing is expected. Absent while the history is unknown.
   */
  today?: { fed: number; planned: number | null; complete: boolean; rest?: boolean };
  /** Without confirmed meal times: the neutral "Next meal: evening" hint from the schedule text (PE-10b), never a "due" claim. */
  nextMealHint?: string;
  /** Set when the feeding history is stale (kept while reconnecting, or cached offline): "Reconnecting…", "Updated 9:41". */
  feedingHint?: string;
  /** The one-tap feeding's request; absent when the feeding history could not be read. */
  feed?: PetFeed;
};

/** `hungry`: pets with a meal slot due now (`needsMeal`). Pets with an unreadable feeding history (`fed === null`) count in neither number. */
export type PetFacts = { pets: PetState[]; hungry: number; unknown: number };

/** Same wording as the Pets module's `PetCareSummary` when a history cannot be read. */
export const FEEDING_UNAVAILABLE = 'Feeding status is unavailable right now.';

/** A dashboard section whose data could not be read; it is shown as unavailable, never as empty. */
export type DashboardSection = 'chores' | 'shopping' | 'pantry' | 'maintenance' | 'pets' | 'notifications';

export type DashboardFacts = {
  /** Sections whose listener failed. Their facts are absent and the UI says "unavailable". */
  unavailable?: DashboardSection[];
  chores?: ChoreFacts;
  shopping?: ShoppingFacts;
  pantry?: PantryFacts;
  maintenance?: MaintenanceFacts;
  pets?: PetFacts;
  notifications?: { unread: number };
  /** First names of approved members whose opt-in birthday is today (PR-25). */
  birthdays?: string[];
  /**
   * Home health (H10) from Maintenance's `computeHomeHealth`; null when there is
   * nothing to score. Absent while loading or when the logs could not be read.
   */
  health?: HealthResult | null;
  /**
   * HP-11b: completed chores in the household, counted from the running completions
   * listener (the golden roof). Absent while loading or unreadable, never 0 for unknown.
   */
  completedChores?: number;
  /** Household streaks (H06) from Chores' `computeChoreStats`; absent while loading or unreadable. */
  streaks?: StreakTileModel;
  /**
   * True when the household turned "Show leaderboard" off (or the setting could not
   * be read): the streaks tile is not rendered at all.
   */
  streaksHidden?: boolean;
};

/** Pantry items expiring within this many days count as "expiring soon". */
const SOON_DAYS = 7;
/** Bucket for chores without a room ("Around the house"). */
export const GENERAL_ROOM_ID = 'general';
/** Bucket for chores whose room id no longer matches a room. */
export const UNKNOWN_ROOM_ID = 'unknown-room';
/** Same label the Chores page uses for a missing room. */
/** Chores of a room that was removed (CH-23: the Chores page uses the same name). */
export const UNKNOWN_ROOM_NAME = 'Removed room';

const text = (value: unknown, fallback: string) =>
  typeof value === 'string' && value.trim() ? value.trim().replace(/\s+/g, ' ').slice(0, 100) : fallback;

/**
 * Template ids whose recurrence is valid, for folding missed instances the way the
 * Chores page does (`collapseMissedRecurring`).
 */
export function recurringTemplateIdsFrom(templates: RawDoc[], today: string): Set<string> {
  return new Set(templates
    .filter((template) => normalizeRecurrence(template.recurrence as RecurrenceInput | null | undefined, today) !== null)
    .map((template) => template.id));
}

/**
 * Chore facts with the Chores module's own day logic (`choreDueKey`, day keys,
 * `completionInstant`), in the household's day (`householdToday`, D-6), and its folding of missed recurring instances: an
 * older missed instance of a series that has a newer one due counts once, as on
 * the Chores page.
 */
/** How far ahead a room's "coming up" count looks (the shared open-work window). */
export const UPCOMING_DAYS = OPEN_WINDOW_DAYS;

/**
 * A member's name for the dashboard (HP-32a): the display name, never an email. A
 * display name that is itself an email is not used.
 */
export function memberName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/\s+/g, ' ');
  if (!name || name.includes('@')) return null;
  return name.slice(0, 60);
}

/** Approved members as the assignee helpers want them, with their names. */
function peopleFrom(members: readonly RawDoc[]): Array<AssigneePerson & { name: string | null }> {
  return members.flatMap((member) => {
    const status = typeof member.status === 'string' ? member.status : 'active';
    if (member.role === 'newuser' || status !== 'active') return [];
    const uid = typeof member.uid === 'string' && member.uid ? member.uid : member.id;
    const email = typeof member.email === 'string' ? member.email : null;
    return [{ uid, email, name: memberName(member.displayName) }];
  });
}

export function computeChoreFacts(
  chores: RawDoc[],
  rooms: RawDoc[],
  viewer: DashboardViewer,
  now: Date,
  recurringTemplateIds: ReadonlySet<string> = new Set(),
  timeZone?: string | null,
  /**
   * Household membership records: names for HP-32a, and the people folding resolves
   * assignees against (uid, email where known), as the Chores page does. Without them
   * (not loaded) the chore's stored name is used and folding matches by the stored
   * email or uid.
   */
  members?: readonly RawDoc[],
  limits: Readonly<FactLimits> = PREVIEW_LIMITS,
  /** Cadence tags by template id (`cadencesByTemplate`): "daily" shown with a repeating chore's due label (HP3-2). */
  cadences: ReadonlyMap<string, string> = new Map(),
): ChoreFacts {
  // D-6: "today" and "completed today" are the household's day (device zone only when the
  // household has none); due dates are date-only keys and are compared as stored.
  const zone = householdDayZone(timeZone);
  const today = householdToday(zone, now);
  const records = chores as unknown as ChoreRecord[];
  // Same folding as the Chores page: only the latest instance of each recurring series counts.
  const dueByToday = records.filter((chore) => chore.isCompleted !== true && choreDueKey(chore) !== '' && choreDueKey(chore) <= today);
  const people = peopleFrom(members ?? []);
  const collapsed = collapseMissedRecurring(dueByToday, recurringTemplateIds, members ? people : undefined);
  const folded = new Set(collapsed.flatMap((entry) => entry.missed.map((missed) => missed.id)));
  const missedBy = new Map(collapsed.filter((entry) => entry.missed.length > 0).map((entry) => [entry.chore.id, entry.missed.length]));
  // HP3-2: a repeating chore is one series, listed once at its next relevant day; its
  // other generated future days are neither listed nor counted as coming up.
  const later = laterOccurrenceIds(records, today);
  // The reader's own list collapses their own days only: in a rotation another member's
  // day must not hide the reader's next turn (it is kept for `mineNext` alone).
  const laterMine = laterOccurrenceIds(records.filter((chore) => isAssignedTo(chore, viewer)), today);
  const assigneeOf = (chore: ChoreRecord): { key: string; name: string | null } => {
    const record = chore as unknown as Record<string, unknown>;
    const uid = resolveAssigneeUid(record, people);
    const person = uid ? people.find((entry) => entry.uid === uid) : undefined;
    const email = typeof record.assignedToEmail === 'string' ? record.assignedToEmail.trim().toLowerCase() : '';
    const storedUid = typeof record.assignedToUid === 'string' ? record.assignedToUid.trim() : '';
    const key = person?.uid ?? (email || storedUid);
    if (!key) return { key: '', name: null };
    return { key, name: person?.name ?? memberName(record.assignedToDisplayName) };
  };

  const roomMap = new Map<string, RoomState>();
  const ensureRoom = (id: string, name: string) => {
    let state = roomMap.get(id);
    if (!state) {
      state = { id, name, overdue: 0, dueToday: 0, upcoming: 0, doneToday: 0, status: 'clear', chores: [] };
      roomMap.set(id, state);
    }
    return state;
  };
  [...rooms]
    .sort((a, b) => text(a.name, a.id).localeCompare(text(b.name, b.id)))
    .forEach((room) => {
      const state = ensureRoom(room.id, text(room.name, 'Room'));
      if (typeof room.icon === 'string' && room.icon) state.icon = room.icon;
    });

  let mineOpen = 0;
  let mineOverdue = 0;
  let mineDueToday = 0;
  let todayTotal = 0;
  let todayDone = 0;
  let overdueTotal = 0;
  const openWithDays: Array<{ entry: ChoreEntry; days: number; mineOnly?: boolean }> = [];
  const doneToday: Array<{ entry: DoneTodayEntry; at: number }> = [];
  const completerOf = (chore: ChoreRecord): string | null => {
    const record = chore as unknown as Record<string, unknown>;
    const uid = typeof record.completedByUid === 'string' ? record.completedByUid.trim() : '';
    const email = typeof record.completedByEmail === 'string' ? record.completedByEmail.trim().toLowerCase() : '';
    const person = people.find((entry) => (uid && entry.uid === uid) || (!uid && email && entry.email?.toLowerCase() === email));
    return person?.name ?? memberName(record.completedByName);
  };
  const roomOrder = new Map<string, Array<{ chore: RoomState['chores'][number]; days: number }>>();

  for (const chore of records) {
    if (folded.has(chore.id)) continue;
    // Hidden for the household but the reader's own next turn: only `mineNext` lists it.
    const mineOnly = later.has(chore.id);
    if (mineOnly && (!isAssignedTo(chore, viewer) || laterMine.has(chore.id))) continue;
    const key = choreDueKey(chore);
    const days = key ? diffDayKeys(today, key) : null;
    const completed = chore.isCompleted === true;
    const finishedAt = completionInstant(chore);
    const completedToday = completed && finishedAt !== null && localDay(finishedAt, zone) === today;
    const isToday = key === today;
    const mine = isAssignedTo(chore, viewer);
    const listed = Array.isArray(chore.roomIds) ? chore.roomIds.filter((id): id is string => typeof id === 'string' && id !== '') : [];
    // A room that no longer exists (deleted, or not readable) keeps its chores in an
    // "Unknown Room" bucket, as the Chores page labels them, so their work is never
    // dropped from the house. Each chore counts once per bucket.
    const roomIds = listed.length > 0
      ? [...new Set(listed.map((id) => (id === GENERAL_ROOM_ID || roomMap.has(id) ? id : UNKNOWN_ROOM_ID)))]
      : [GENERAL_ROOM_ID];

    if (isToday) {
      todayTotal += 1;
      if (completed) todayDone += 1;
    } else if (completedToday) {
      // An overdue chore finished today still counts toward today's progress.
      todayTotal += 1;
      todayDone += 1;
    }

    const cadence = choreSeriesKey(chore) && chore.templateId ? cadences.get(chore.templateId) : undefined;
    const dueLabel = `${cadence ? `${cadence}, ` : ''}${days === null ? 'no date' : `due ${relativeDays(days)}`}`;
    // The same assignment identity in a room's list as in today's work (a tablet's Take needs it).
    const assignee = assigneeOf(chore);
    const details = limits.details && !completed ? choreDetailsOf(chore, roomIds, days) : undefined;
    const due: ChoreEntry['due'] = days === null ? 'none' : days < 0 ? 'overdue' : days === 0 ? 'today' : 'later';
    for (const roomId of mineOnly ? [] : roomIds) {
      const room = roomMap.get(roomId)
        ?? (roomId === GENERAL_ROOM_ID ? ensureRoom(GENERAL_ROOM_ID, 'Around the house') : ensureRoom(UNKNOWN_ROOM_ID, UNKNOWN_ROOM_NAME));
      if (completed) {
        if (completedToday) room.doneToday += 1;
        continue;
      }
      if (days !== null && days < 0) room.overdue += 1;
      else if (days === 0) room.dueToday += 1;
      // "Coming up" means the next week: the server generates 30 occurrences of each
      // repeating chore ahead of time, which are not work anyone needs to see yet.
      else if (days !== null && days <= UPCOMING_DAYS) room.upcoming += 1;
      // HP-10b: generated occurrences beyond the upcoming window are not listed.
      if (days !== null && days > UPCOMING_DAYS) continue;
      const entries = roomOrder.get(room.id) ?? [];
      entries.push({ chore: { id: chore.id, task: text(chore.task, 'Chore'), dueLabel, overdue: days !== null && days < 0, assigneeKey: assignee.key, assignee: assignee.name, ...(details ? { due, details } : {}) }, days: days ?? Number.MAX_SAFE_INTEGER });
      roomOrder.set(room.id, entries);
    }

    if (completed) {
      if (completedToday && !mineOnly) {
        doneToday.push({ entry: { id: chore.id, task: text(chore.task, 'Chore'), by: completerOf(chore), room: roomMap.get(roomIds[0])?.name }, at: finishedAt?.getTime() ?? 0 });
      }
      continue;
    }
    if (mine) {
      // Open for you today: overdue or due today, not future generated occurrences.
      if (days !== null && days <= 0) mineOpen += 1;
      if (days !== null && days < 0) mineOverdue += 1;
      if (days === 0) mineDueToday += 1;
    }
    if (days !== null && days < 0) overdueTotal += 1;
    const firstRoom = roomMap.get(roomIds[0]);
    openWithDays.push({
      entry: {
        id: chore.id,
        task: text(chore.task, 'Chore'),
        dueLabel,
        overdue: days !== null && days < 0,
        mine,
        assignee: assignee.name,
        assigneeKey: assignee.key,
        due,
        room: firstRoom?.name,
        missed: missedBy.get(chore.id) ?? 0,
        days,
        ...(details ? { details } : {}),
      },
      days: days ?? Number.MAX_SAFE_INTEGER,
      mineOnly,
    });
  }

  for (const room of roomMap.values()) {
    room.status = room.overdue > 0 ? 'overdue' : room.dueToday > 0 ? 'due' : 'clear';
    // HP-10a: overdue (most overdue first), then today, then soonest; undated last. Stable
    // on ties, so chores keep their document order.
    room.chores = (roomOrder.get(room.id) ?? [])
      .sort((a, b) => a.days - b.days)
      .slice(0, limits.roomChores)
      .map((entry) => entry.chore);
  }

  // Drop the catch-all bucket when nothing lives in it.
  const general = roomMap.get(GENERAL_ROOM_ID);
  if (general && general.overdue + general.dueToday + general.upcoming + general.doneToday === 0 && !rooms.some((r) => r.id === GENERAL_ROOM_ID)) {
    roomMap.delete(GENERAL_ROOM_ID);
  }

  const sorted = openWithDays.sort((a, b) => a.days - b.days || Number(b.entry.mine) - Number(a.entry.mine));
  // The household's lists leave out the reader's own turns kept only for `mineNext`.
  const household = sorted.filter((item) => !item.mineOnly);
  const todayWork = household.filter((item) => item.days <= 0);
  return {
    mineOpen,
    mineOverdue,
    mineDueToday,
    todayTotal,
    todayDone,
    overdueTotal,
    rooms: [...roomMap.values()],
    nextUp: household.slice(0, limits.nextUp).map((item) => item.entry),
    mineNext: sorted
      .filter((item) => item.entry.mine && item.days <= UPCOMING_DAYS)
      .slice(0, limits.mineNext)
      .map((item) => item.entry),
    todayWork: todayWork.slice(0, limits.todayWork).map((item) => item.entry),
    upcoming: household.filter((item) => item.days <= UPCOMING_DAYS).slice(0, limits.upcoming).map((item) => item.entry),
    todayWorkTotal: todayWork.length,
    missed: folded.size,
    doneToday: doneToday.sort((a, b) => b.at - a.at).map((item) => item.entry),
    tomorrowTotal: records.filter((chore) => chore.isCompleted !== true && choreDueKey(chore) !== '' && diffDayKeys(today, choreDueKey(chore)) === 1).length,
  };
}

/** A section view's extra facts about one open chore (`ChoreDetails`). `days`: to its due day (null without one). */
function choreDetailsOf(chore: ChoreRecord, roomIds: string[], days: number | null): ChoreDetails {
  const record = chore as unknown as Record<string, unknown>;
  const all = Array.isArray(record.subTasks) ? record.subTasks : [];
  const ticked = new Set(Array.isArray(record.completedSubTasks) ? record.completedSubTasks.filter((step): step is string => typeof step === 'string') : []);
  const steps = all.filter((step): step is string => typeof step === 'string' && step !== '').map((name) => ({ name, done: ticked.has(name) }));
  // `choreBasePoints` for a completion today: on time while today is on or before the due day.
  const worth = POINTS.base + all.length * POINTS.perSubTask + (days !== null && days >= 0 ? POINTS.onTime : 0);
  const creator = typeof record.createdByUid === 'string' ? record.createdByUid.trim() : '';
  return {
    roomIds,
    steps,
    notes: typeof record.notes === 'string' ? record.notes.trim() : '',
    templateId: typeof record.templateId === 'string' ? record.templateId : '',
    worth,
    ...(record.noReward === true ? { noReward: true } : creator && !earnsPoints(record as PointsChore, creator) ? { noPointsFor: creator } : {}),
  };
}

/**
 * CH3-8: each detailed entry's latest completion of its series (this chore, or another day of
 * the same library chore) within the retained completions, with who did it (a name, never an
 * email) on the household day it fell on (`choreHistory`, as the phone's detail sheet).
 */
/** One library chore as the tablet's Add a chore offers it (CH3-7). */
export type ChoreLibraryEntry = { id: string; task: string; roomIds: string[] };

/** The most library chores a tablet offers as chips. */
export const CHORE_LIBRARY_LIMIT = 60;

/** The chore library for Add a chore (CH3-7): one entry per name (the first by id), sorted by name. */
export function choreLibrary(templates: readonly RawDoc[]): ChoreLibraryEntry[] {
  const seen = new Set<string>();
  const entries: ChoreLibraryEntry[] = [];
  for (const template of [...templates].sort((a, b) => a.id.localeCompare(b.id))) {
    const task = typeof template.task === 'string' ? template.task.replace(/\s+/g, ' ').trim() : '';
    const key = task.toLocaleLowerCase();
    if (!task || seen.has(key)) continue;
    seen.add(key);
    const roomIds = Array.isArray(template.roomIds) ? template.roomIds.filter((id): id is string => typeof id === 'string' && id !== '') : [];
    entries.push({ id: template.id, task: task.slice(0, 120), roomIds });
  }
  return entries.sort((a, b) => a.task.localeCompare(b.task)).slice(0, CHORE_LIBRARY_LIMIT);
}

export function withLastDone(chores: ChoreFacts, completed: readonly ChoreRecord[], nameOf: (uid: string) => string | undefined, timeZone: string): ChoreFacts {
  const fill = (entry: ChoreEntry): ChoreEntry => {
    if (!entry.details) return entry;
    const [last] = choreHistory({ id: entry.id, templateId: entry.details.templateId || undefined }, completed, nameOf, timeZone);
    return last ? { ...entry, details: { ...entry.details, lastDone: { by: last.by, day: last.day } } } : entry;
  };
  return {
    ...chores,
    ...(chores.todayWork ? { todayWork: chores.todayWork.map(fill) } : {}),
    ...(chores.upcoming ? { upcoming: chores.upcoming.map(fill) } : {}),
  };
}

export function computeShoppingFacts(lists: RawDoc[], itemsByList: Record<string, RawDoc[]>, limits: Readonly<FactLimits> = PREVIEW_LIMITS): ShoppingFacts {
  const sortedLists = [...lists].sort((a, b) => text(a.name, a.id).localeCompare(text(b.name, b.id)));
  const firstItems: ShoppingFacts['firstItems'] = [];
  let neededItems = 0;
  const summary = sortedLists.map((list) => {
    const needed = (itemsByList[list.id] ?? []).filter((item) => item.status !== 'purchased');
    neededItems += needed.length;
    const listName = text(list.name, 'Shopping list');
    [...needed]
      .sort((a, b) => (toDateValue(a.createdAt)?.getTime() ?? 0) - (toDateValue(b.createdAt)?.getTime() ?? 0))
      .forEach((item) => {
        if (firstItems.length < limits.shoppingItems) {
          const quantity = typeof item.quantity === 'number' && Number.isFinite(item.quantity) && item.quantity > 0 ? item.quantity : 1;
          firstItems.push({ id: item.id, name: text(item.name, 'Item'), listId: list.id, listName, quantity });
        }
      });
    return { id: list.id, name: listName, needed: needed.length };
  });
  return { activeLists: lists.length, neededItems, firstItems, lists: summary };
}

/**
 * Pantry facts with the Shopping module's expiry day math (`daysUntilExpiry`),
 * counted in the household's zone (D-6, `timeZone`): a date-only v2 expiry and a
 * legacy ISO expiry are both read as household days, as on the Pantry page.
 * Used-up v2 batches (`packages` 0, still stored until deleted) are not stock and
 * are left out of every count; legacy documents without `packages` still count.
 */
export function computePantryFacts(allItems: RawDoc[], now: Date, timeZone: string): PantryFacts {
  const items = allItems.filter((item) => !isUsedUpPantryDoc(item));
  const dated = items
    .map((item) => ({ item, days: daysUntilExpiry(typeof item.expiryDate === 'string' ? item.expiryDate : null, now, timeZone) }))
    .filter((entry): entry is { item: RawDoc; days: number } => entry.days !== null);
  return {
    total: items.length,
    fridgeItems: items.filter((item) => item.location === 'Fridge').length,
    expired: dated.filter((entry) => entry.days < 0).length,
    expiringSoon: dated.filter((entry) => entry.days >= 0 && entry.days <= SOON_DAYS).length,
    nearest: dated
      .filter((entry) => entry.days >= 0)
      .sort((a, b) => a.days - b.days)
      .slice(0, 3)
      .map((entry) => ({
        name: text(entry.item.name, 'Pantry item'),
        days: entry.days,
        // HP-22a: "expiring tomorrow" reads right after any item name ("eggs", "milk").
        label: `expiring ${relativeDays(entry.days)}`,
      })),
  };
}

const CLIMATE = /hvac|furnace|air ?condition|heat ?pump|boiler|a\/c|\bac\b/i;

/**
 * Which threshold set a reminder's status. A vehicle service is due by date or by
 * mileage, whichever is more urgent (`buildMaintenanceReminders`); when the mileage
 * status is the reminder's status and the date status is not, mileage is the trigger.
 */
export function reminderTrigger(
  reminder: Pick<MaintenanceReminder, 'status' | 'dueDate' | 'dueMileage' | 'currentMileage'>,
  today: string,
  timeZone: string,
): 'date' | 'mileage' {
  const byMiles = mileageStatus(reminder.dueMileage, reminder.currentMileage);
  if (byMiles !== reminder.status) return 'date';
  return dateStatus(reminder.dueDate, today, timeZone) === reminder.status ? 'date' : 'mileage';
}

/**
 * Maintenance facts from the Maintenance module's own reminder rules
 * (`buildMaintenanceReminders`, shared with the Maintenance page and the hourly
 * reminders): retired assets and retired or sold vehicles are excluded, "soon"
 * means within 14 days or 500 miles (30 days for registrations, inspections and
 * warranties), and deep links are the module's own. An expired warranty is not a
 * task and is left out. Order and counts come from Maintenance's `reminderGroups`
 * (overdue, due today, due soon, snoozed, upcoming), so a snoozed reminder is
 * never counted as due and nothing is counted twice.
 */
export function computeMaintenanceFacts(assets: RawDoc[], vehicles: RawDoc[], now: Date, timeZone?: string | null, limits: Readonly<FactLimits> = PREVIEW_LIMITS): MaintenanceFacts {
  const zone = safeTimeZone(timeZone);
  const today = localDay(now, zone);
  const activeAssets = assets.filter((asset) => asset.status !== 'retired');
  const activeVehicles = vehicles.filter((vehicle) => vehicle.status !== 'retired' && vehicle.status !== 'sold');
  const assetsById = new Map(activeAssets.map((asset) => [asset.id, asset]));
  const reminders = remindersByUrgency(buildMaintenanceReminders(
    activeAssets as unknown as AssetInput[],
    activeVehicles as unknown as VehicleInput[],
    today,
    zone,
  ).filter((reminder) => !(reminder.group === 'warranty' && reminder.status === 'overdue')));

  const items: MaintenanceItem[] = reminders.map((reminder) => {
    const dueDay = toDay(reminder.dueDate, zone);
    const group = reminderGroupKey(reminder);
    const asset = reminder.targetType === 'home_asset' ? assetsById.get(reminder.targetId) : undefined;
    const label = reminder.group === 'warranty'
      ? `${reminder.relatedName} warranty ends`
      : reminder.group === 'vehicle_document'
        ? `${reminder.relatedName} ${reminder.title.replace(/^Vehicle\s+/i, '')}`
        : reminder.title;
    return {
      label: text(label, 'Maintenance'),
      kind: reminder.targetType === 'vehicle' ? 'vehicle' : 'asset',
      climate: Boolean(asset && CLIMATE.test(`${asset.category ?? ''} ${asset.name ?? ''}`)),
      days: dueDay ? diffDays(dueDay, today) : null,
      status: reminder.status,
      trigger: reminderTrigger(reminder, today, zone),
      statusLabel: reminderBadgeLabel(reminder),
      snoozed: group === 'snoozed',
      detail: reminderDueDetail(reminder, today),
      overdue: group === 'overdue',
      dueSoon: group === 'due_today' || group === 'due_soon',
      href: reminder.deepLink,
    };
  });
  const active = items.filter((item) => item.overdue || item.dueSoon);

  return {
    climateAssets: activeAssets.filter((asset) => CLIMATE.test(`${asset.category ?? ''} ${asset.name ?? ''}`)).length,
    overdue: items.filter((item) => item.overdue).length,
    dueSoon: items.filter((item) => item.dueSoon).length,
    needsAttention: activeAssets.filter((asset) => asset.status === 'needs_attention').length
      + activeVehicles.filter((vehicle) => vehicle.status === 'needs_attention').length,
    // Most urgent first (overdue, today, soon, snoozed, upcoming; then by date).
    next: items[0] ?? null,
    items: items.slice(0, limits.maintenanceItems),
    vehicleDue: active.some((item) => item.kind === 'vehicle')
      || activeVehicles.some((vehicle) => vehicle.status === 'needs_attention'),
    climateDue: active.some((item) => item.climate)
      || activeAssets.some((asset) => asset.status === 'needs_attention' && CLIMATE.test(`${asset.category ?? ''} ${asset.name ?? ''}`)),
    vehicles: activeVehicles.length,
  };
}

/** The pet's species hint, when one is saved. */
const hintOf = (pet: RawDoc): { dataAiHint?: string } => (typeof pet.dataAiHint === 'string' && pet.dataAiHint.trim() ? { dataAiHint: pet.dataAiHint.trim() } : {});

/**
 * Pet facts with the Pets module's own shared status (`mealStatus`, PE-22h): a
 * pet's confirmed meal slots, else its legacy target (structured fields or the
 * parsed schedule). `fed`: today's target is met, as on its card; `needsMeal`:
 * a confirmed slot is due now (the bowl, D-P3). `feedings` holds each pet's
 * recent feeding entries in either date shape.
 */
export function computePetFacts(pets: RawDoc[], feedings: Record<string, FeedingEntry[] | null | undefined>, now: Date, timeZone?: string | null): PetFacts {
  const states = [...pets]
    .sort((a, b) => text(a.name, a.id).localeCompare(text(b.name, b.id)))
    .map<PetState>((pet) => {
      const logs = feedings[pet.id];
      // Missing or null: the history has not loaded or failed. Never read that as "not fed".
      if (!Array.isArray(logs)) {
        return {
          id: pet.id,
          name: text(pet.name, 'Pet'),
          type: text(pet.type, 'Other'),
          photoUrl: typeof pet.photoUrl === 'string' && pet.photoUrl ? pet.photoUrl : undefined,
          ...hintOf(pet),
          lastFedAt: null,
          lastFedBy: null,
          fed: null,
          needsMeal: false,
          countLabel: 'Unavailable',
          headline: FEEDING_UNAVAILABLE,
        };
      }
      // The one shared status of the Pets module (PE-22h): meal slots when confirmed, else the legacy target.
      const meal = mealStatus(pet as unknown as PetProfile, logs, now, timeZone);
      const target = feedTarget(meal);
      const last = meal.kind === 'slots' ? meal.last : meal.status.last;
      // HP-33a: the same request as the Pets one-tap feed (the target meal's portion, latest food type).
      const latest = [...logs].sort((a, b) => (toDateValue(b.date)?.getTime() ?? 0) - (toDateValue(a.date)?.getTime() ?? 0))[0] as (FeedingEntry & { foodType?: unknown }) | undefined;
      const feed: PetFeed = {
        amount: target.amount,
        unit: target.unit,
        perDay: meal.kind === 'slots' ? meal.day.planned : meal.plan.perDay,
        ...(meal.kind === 'slots' ? { portionFromSlot: true } : {}),
        foodType: knownFoodType(latest?.foodType) ?? 'Dry',
        known: knownFromLogs(logs, now, timeZone),
      };
      return {
        id: pet.id,
        name: text(pet.name, 'Pet'),
        type: text(pet.type, 'Other'),
        photoUrl: typeof pet.photoUrl === 'string' && pet.photoUrl ? pet.photoUrl : undefined,
        ...hintOf(pet),
        lastFedAt: last?.date ?? null,
        lastFedBy: last?.by ?? null,
        fed: meal.kind === 'slots' ? meal.complete : meal.status.complete,
        needsMeal: needsMeal(meal),
        slots: meal.kind === 'slots',
        countLabel: meal.kind === 'slots' ? mealCountLabel(meal) : feedingCountLabel(meal.status),
        headline: last ? feedingHeadline({ fedToday: 0, perDay: null, progress: 0, complete: false, last }, now, timeZone) : 'No feedings logged yet',
        ...(meal.kind === 'slots' ? { mealLine: mealHeadline(meal) } : {}),
        ...(meal.kind === 'legacy' && !meal.status.perDay ? { factLine: feedingFactLine(meal.status, now, timeZone) } : {}),
        today: meal.kind === 'slots'
          ? { fed: meal.day.fedCount, planned: meal.day.planned || null, complete: meal.complete, ...(meal.offDay ? { rest: true } : {}) }
          : { fed: meal.status.fedToday, planned: meal.status.perDay, complete: meal.status.complete, ...(meal.status.nonDaily ? { rest: true } : {}) },
        ...(meal.kind === 'legacy' && meal.nextMealHint ? { nextMealHint: meal.nextMealHint } : {}),
        feed,
      };
    });
  return {
    pets: states,
    // Waiting for a due meal slot (D-P3); a pet without confirmed slots is never counted.
    hungry: states.filter((pet) => pet.needsMeal).length,
    unknown: states.filter((pet) => pet.fed === null).length,
  };
}

/**
 * D-P22: when the dashboard offers one-tap **Fed** (house chip and Pets tile).
 * A pet with confirmed meal times: only while a meal slot is due (`needsMeal`,
 * as the bowl and the card show it). A pet without (the legacy daily count):
 * as before meal slots, while today's count is not met (`fed === false`), in
 * the neutral colour, never as a warning, so no guess is shown as a need (D-P3).
 * Never while the feeding history is unknown.
 */
export function oneTapFedVisible(pet: Pick<PetState, 'fed' | 'needsMeal' | 'slots'>): boolean {
  if (pet.fed === null) return false;
  return pet.slots ? Boolean(pet.needsMeal) : pet.fed === false;
}

/** A room's text summary, used as its link name: "1 overdue, 2 due today", "All clear"... */
export function roomSummary(room: RoomState): string {
  const parts: string[] = [];
  if (room.overdue) parts.push(`${room.overdue} overdue`);
  if (room.dueToday) parts.push(`${room.dueToday} due today`);
  if (!parts.length && room.upcoming) parts.push(`${room.upcoming} coming up`);
  if (!parts.length) parts.push(room.doneToday ? 'All done today' : 'All clear');
  return parts.join(', ');
}
