// Server-side reminders and recurring chores, run on a schedule so they happen
// whether or not anyone opens the app. Every step is idempotent: notification
// and chore IDs are deterministic, so overlapping or repeated runs are safe.
// Types come from the "firebase-admin/firestore" entry point, which both the
// functions package and the web app's (newer) firebase-admin provide; the web
// app type-checks this file through the @functions alias.
import type {
  DocumentReference, Firestore, QuerySnapshot,
  Timestamp as FirestoreTimestamp,
} from "firebase-admin/firestore";
import {
  addDays, isDayString, localDay, localMinutes, safeTimeZone,
} from "./shared/calendar";
import {
  choreNotificationsFor, dailyDigestFor, digestChoresFor, overdueChoresFor,
  UPKEEP_INTERVAL_MS,
  type ChoreInput,
} from "./shared/chore-reminders";
import {memberCanView} from "./shared/push-audience";
import {syncOverdueNotification} from "./overdue-chores";
import {
  addPurgedChores, choreStatsDocId, completionYear, purgeMustWait,
  readChoreStats,
  type PurgedChore,
} from "./shared/chore-stats";
import {
  assigneeEmailOf, resolveAssigneeUid,
} from "./shared/assignee";
import {
  choreOccurrenceKey, deterministicNotificationId, occurrenceChoreId,
  storedOccurrenceKey,
} from "./shared/ids";
import {
  skippedOccurrenceKeys, withSkippedOccurrences,
} from "./shared/skips";
import {
  MISSED_DOC_ID, awaitingPhotoReview, effectiveDueDay, missedDayExpired,
  readMissedEntries, withMissedEntries, type MissedEntry,
} from "./shared/missed";
import {
  STREAK_DAYS_DOC_ID, buildStreakDaysDoc, type StreakChore,
} from "./shared/streak-days";
import {generatedOccurrence} from "./shared/occurrence-chore";
import {
  occurrenceNumber, rotationAnchor, rotationOf, rotationTurn,
} from "./shared/rotation";
import {
  centsPerPointFrom, photoHoldsWeek, weekSnapshotDocId, weekStartDay,
  weekSummary,
} from "./shared/chore-points";
import {
  actionableReminders, buildMaintenanceReminders,
  type AssetInput, type VehicleInput,
} from "./shared/maintenance-reminders";
import {
  hasAudience,
  notificationAudience,
} from "./shared/notification-audience";
import {isDocId} from "./shared/push-media";
import {
  MEDICATION_SOURCE_TYPE, buildMedicationReminders, medicationCycle,
  pendingCycles, type PetInput,
} from "./shared/medication-reminders";
import {normalizeRecurrence, upcomingOccurrences} from "./shared/recurrence";
import {withContactEmails} from "./shared/member-contact";
import {guestPassCurrent} from "./push-policy";
import {
  DEVICE_UID_PREFIX, finishRevocationForRecord, type DeviceAuthClient,
} from "./shared/device-revocation";

type Db = Firestore;
type Timestamp = FirestoreTimestamp;

export const NOTIFICATION_TTL_DAYS = 7;
/**
 * Still-actionable reminders are refreshed this long before they expire, so
 * the Firestore TTL policy on expiresAt can only reach them if upkeep has not
 * run for two days.
 */
export const REFRESH_BEFORE_EXPIRY_MS = 2 * 86400000;
export const COMPLETED_CHORE_RETENTION_DAYS = 90;
/** Source types of the maintenance reminders (shared builder). */
export const MAINTENANCE_SOURCE_TYPES = [
  "maintenance_asset_schedule", "maintenance_asset_warranty",
  "maintenance_vehicle_service", "maintenance_vehicle_registration",
  "maintenance_vehicle_inspection",
] as const;
const maintenanceCycle = (
  sourceType: string, sourceId: string, stateKey: string,
): string => `${sourceType}|${sourceId}|${stateKey}`;
export const RECURRING_LOOKAHEAD = 30;
const APPROVED = new Set(["owner", "admin", "member", "child", "guest"]);

export type HouseholdRunResult = {
  householdId: string;
  generatedChores: number;
  purgedChores: number;
  /** Missed days of repeating chores removed after the expiry window (CH-7). */
  expiredChores: number;
  createdNotifications: number;
  refreshedNotifications: number;
  resolvedNotifications: number;
  reopenedNotifications: number;
};

/** A Firestore server instant (a Timestamp's exact parts). */
export type ServerInstant = {seconds: number; nanoseconds: number};

/**
 * The earliest server read time of these snapshots: every read at or after it
 * reflects all writes committed at or before it. Snapshots without a read time
 * are ignored; with none at all the result is undefined.
 * @param {Array} snaps Query or document snapshots.
 * @return {ServerInstant | undefined} Earliest read time.
 */
export const earliestReadTime = (
  snaps: Array<{readTime?: ServerInstant}>,
): ServerInstant | undefined => snaps
  .map((snap) => snap.readTime)
  .filter((time): time is ServerInstant => time !== undefined)
  .reduce<ServerInstant | undefined>((earliest, time) =>
    earliest === undefined || time.seconds < earliest.seconds ||
      (time.seconds === earliest.seconds &&
        time.nanoseconds < earliest.nanoseconds) ? time : earliest,
  undefined);

/**
 * Whether a resolved reminder that is actionable again may be reopened: only
 * when its last write (the resolution) was already visible to the run's
 * source reads, that is, committed at or before their earliest read time.
 * Both are Firestore server timestamps, compared exactly (no wall clock).
 * @param {ServerInstant | undefined} lastWrite Notification update time.
 * @param {ServerInstant | undefined} sourcesReadAt Earliest source read time.
 * @return {boolean} True to reopen.
 */
export const shouldReopen = (
  lastWrite: ServerInstant | undefined,
  sourcesReadAt: ServerInstant | undefined,
): boolean => lastWrite !== undefined && sourcesReadAt !== undefined &&
  (lastWrite.seconds < sourcesReadAt.seconds ||
    (lastWrite.seconds === sourcesReadAt.seconds &&
      lastWrite.nanoseconds <= sourcesReadAt.nanoseconds));

const notificationBody = (
  householdId: string,
  now: Date,
  ts: (d: Date) => Timestamp,
  fields: Record<string, unknown>,
) => ({
  householdId,
  createdAt: ts(now),
  // When it was first written: a refresh moves createdAt (to stay listed),
  // the app shows the age from this (NO-11).
  firstCreatedAt: ts(now),
  expiresAt: ts(new Date(now.getTime() + NOTIFICATION_TTL_DAYS * 86400000)),
  readBy: {},
  dismissedBy: {},
  ...fields,
  audience: notificationAudience(fields),
});

/**
 * The protected contact documents (`members/{uid}/private/contact`) of these
 * members, by uid: the only source of a member's email. A failed read
 * yields `null`, distinct from "no contacts" (an empty map).
 * @param {DocumentReference} house Household document.
 * @param {string[]} uids Members to read.
 * @return {Promise<Map<string, unknown> | null>} Contact data by uid, or
 *   null when the read failed.
 */
export const readMemberContactsOrNull = async (
  house: DocumentReference,
  uids: string[],
): Promise<Map<string, unknown> | null> => {
  if (uids.length === 0) return new Map();
  const refs = uids.map((uid) =>
    house.collection("members").doc(uid).collection("private").doc("contact"));
  try {
    const snaps = await house.firestore.getAll(...refs);
    return new Map(snaps.map((snap, index) => [uids[index], snap.data()]));
  } catch {
    return null;
  }
};

/** Thrown when the members' contact documents could not be read. */
export class MemberContactsUnavailable extends Error {
  attempts: number;
  /** @param {number} attempts How many reads were tried. */
  constructor(attempts: number) {
    super(`Member contact documents unreadable after ${attempts} attempts.`);
    this.name = "MemberContactsUnavailable";
    this.attempts = attempts;
  }
}

/**
 * As readMemberContactsOrNull, for a caller that nothing will revisit (the
 * push trigger on a new notification): a failed read is tried again after
 * each of `delaysMs` (by default three reads, 250 ms and 1 s apart), and if
 * every read fails it throws, so the caller fails visibly rather than
 * finishing with no recipients. It never falls back to an email kept on a
 * membership record.
 * @param {DocumentReference} house Household document.
 * @param {string[]} uids Members to read.
 * @param {number[]} delaysMs Waits before each retry.
 * @param {Function} wait Sleeps for a number of milliseconds (tests).
 * @return {Promise<Map<string, unknown>>} Contact data by uid.
 */
export const readMemberContacts = async (
  house: DocumentReference,
  uids: string[],
  delaysMs: readonly number[] = [250, 1000],
  wait: (ms: number) => Promise<unknown> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Map<string, unknown>> => {
  for (let attempt = 0; ; attempt++) {
    const contacts = await readMemberContactsOrNull(house, uids);
    if (contacts) return contacts;
    if (attempt >= delaysMs.length) {
      throw new MemberContactsUnavailable(attempt + 1);
    }
    await wait(delaysMs[attempt]);
  }
};

/**
 * Runs reminders and recurring-chore upkeep for one household.
 * @param {Db} db Firestore (Admin SDK).
 * @param {string} householdId Household to process.
 * @param {Date} now Current instant.
 * @param {Function} ts Converts a Date to a Firestore Timestamp.
 * @return {Promise<HouseholdRunResult>} What changed.
 */
export const runHouseholdReminders = async (
  db: Db,
  householdId: string,
  now: Date,
  ts: (d: Date) => Timestamp,
): Promise<HouseholdRunResult> => {
  // Every day and reminder time is derived from `now`; an invalid instant
  // would make localDay throw deep inside the run, so refuse it up front.
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new RangeError("runHouseholdReminders needs a valid instant.");
  }
  const result: HouseholdRunResult = {
    householdId, generatedChores: 0, purgedChores: 0, expiredChores: 0,
    createdNotifications: 0, refreshedNotifications: 0,
    resolvedNotifications: 0, reopenedNotifications: 0,
  };
  const house = db.collection("households").doc(householdId);
  const houseSnap = await house.get();
  // A household being deleted is frozen: upkeep must not add anything back.
  if (!houseSnap.exists || houseSnap.get("deletingAt")) return result;

  // Every upkeep write re-reads the household in the same transaction. The
  // deletion freeze writes that document, so Firestore serializes the two:
  // writes before the freeze are swept by the delete, and none land after it.
  // Each chore is also re-read: a generated chore is created only if it is
  // still absent (an overlapping run may have created it and someone may have
  // completed it since), and a purge happens only if the chore is unchanged.
  // Each source template is re-read too: instances are created only if their
  // template is unchanged since this run read it, so an edit or cancellation
  // in between (which removes its incomplete instances) is never undone.
  type Ref = DocumentReference;
  type ChoreOp =
    {
      kind: "create"; ref: Ref; data: Record<string, unknown>;
      template: Ref; templateVersion: FirestoreTimestamp | undefined;
    } |
    {kind: "purge"; ref: Ref; completedAt: string; year: number} |
    {kind: "expire"; ref: Ref; key: string; day: string; template?: Ref};
  const missedRef = house.collection("stats").doc(MISSED_DOC_ID);
  const commitGuarded = (ops: ChoreOp[]):
    Promise<{created: number; purged: number; expired: number} | null> =>
    db.runTransaction(async (tx) => {
      const templateRefs = [...new Map(ops.flatMap((op) =>
        op.kind === "create" ? [[op.template.path, op.template]] : []))
        .values()];
      // Yearly chore stats for every year a purge may touch: a purged chore
      // is added to them in this same transaction (read before any write).
      const statsYears = [...new Set(ops.flatMap((op) =>
        op.kind === "purge" ? [op.year] : []))];
      const statsRefs = statsYears.map((year) =>
        house.collection("stats").doc(choreStatsDocId(year)));
      // Expired missed days are recorded in stats/missed-recent (CH-7).
      const expiring = ops.some((op) => op.kind === "expire");
      // A moved chore whose own occurrence day is still to come: its template
      // records the key as skipped when it expires, or generation would
      // bring that day back.
      const skipTemplateRefs = [...new Map(ops.flatMap((op) =>
        op.kind === "expire" && op.template ?
          [[op.template.path, op.template] as const] : [])).values()];
      // Occurrences that already have a chore under another id (reassigned
      // or created by an overlapping run): never create a second one.
      const keys = [...new Set(ops.flatMap((op) =>
        op.kind === "create" && typeof op.data.occurrenceKey === "string" ?
          [op.data.occurrenceKey] : []))];
      const keyQueries: Promise<QuerySnapshot>[] = [];
      for (let index = 0; index < keys.length; index += 30) {
        keyQueries.push(tx.get(house.collection("chores")
          .where("occurrenceKey", "in", keys.slice(index, index + 30))));
      }
      const [[home, ...rest], keySnaps] = await Promise.all([
        tx.getAll(house, ...templateRefs, ...ops.map((op) => op.ref),
          ...statsRefs, ...(expiring ? [missedRef] : []),
          ...skipTemplateRefs),
        Promise.all(keyQueries),
      ]);
      if (!home.exists || home.get("deletingAt")) return null;
      const takenKeys = new Map<string, string>();
      for (const snap of keySnaps) {
        for (const d of snap.docs) takenKeys.set(d.get("occurrenceKey"), d.id);
      }
      const templates = new Map(templateRefs.map((ref, index) =>
        [ref.path, rest[index]]));
      const current = rest.slice(templateRefs.length,
        templateRefs.length + ops.length);
      const statsSnaps = rest.slice(templateRefs.length + ops.length,
        templateRefs.length + ops.length + statsRefs.length);
      const missedSnap = expiring ?
        rest[templateRefs.length + ops.length + statsRefs.length] : undefined;
      const skipTemplates = new Map(skipTemplateRefs.map((ref, index) =>
        [ref.path, rest[templateRefs.length + ops.length + statsRefs.length +
          (expiring ? 1 : 0) + index]]));
      const skipKeys = new Map<string, string[]>();
      const missed: MissedEntry[] = [];
      let expired = 0;
      const purgedByYear = new Map<number, PurgedChore[]>();
      let created = 0;
      let purged = 0;
      ops.forEach((op, index) => {
        const snap = current[index];
        if (op.kind === "expire") {
          // Still open, still that occurrence, still a generated day.
          // Still due long enough ago: a reschedule meanwhile keeps it.
          const data = snap.exists ? snap.data() ?? {} : null;
          const dueNow = data ? effectiveDueDay(data, timeZone) : null;
          if (data && data.isCompleted !== true &&
              !awaitingPhotoReview(data) &&
              (data.sourceType === undefined || data.sourceType === null) &&
              storedOccurrenceKey(snap.id, data) === op.key &&
              dueNow !== null && missedDayExpired(dueNow, today)) {
            const uid = resolveAssigneeUid(data, members) || null;
            const person = uid ? memberByUid.get(uid) : undefined;
            tx.delete(op.ref);
            expired++;
            if (op.template && skipTemplates.get(op.template.path)?.exists) {
              const keys = skipKeys.get(op.template.path) ?? [];
              keys.push(op.key);
              skipKeys.set(op.template.path, keys);
            }
            missed.push({
              key: op.key, day: dueNow,
              task: typeof data.task === "string" ? data.task : "Chore",
              // Resolved like every reader (an older chore's email first).
              assignedToUid: uid,
              assignedToDisplayName: person?.displayName ||
                (typeof data.assignedToDisplayName === "string" ?
                  data.assignedToDisplayName : null),
            });
          }
          return;
        }
        if (op.kind === "create") {
          const template = templates.get(op.template.path);
          const unchanged = Boolean(template?.exists && op.templateVersion &&
            template.updateTime?.isEqual(op.templateVersion));
          const key = op.data.occurrenceKey;
          const taken = typeof key === "string" && takenKeys.has(key) &&
            takenKeys.get(key) !== op.ref.id;
          if (unchanged && !snap.exists && !taken) {
            tx.create(op.ref, op.data);
            created++;
            if (typeof key === "string") takenKeys.set(key, op.ref.id);
          }
        } else if (snap.exists && snap.get("isCompleted") === true &&
            snap.get("completedAt") === op.completedAt &&
            !purgeMustWait(snap.data() ?? {}, members, emailsKnown)) {
          tx.delete(op.ref);
          purged++;
          // Counted only when actually deleted, so repeated or overlapping
          // runs never count a chore twice.
          const list = purgedByYear.get(op.year) ?? [];
          list.push({
            assignedToUid: snap.get("assignedToUid"),
            assignedToEmail: snap.get("assignedToEmail"),
            assignedToDisplayName: snap.get("assignedToDisplayName"),
            completedByUid: snap.get("completedByUid"),
            completedByEmail: snap.get("completedByEmail"),
            completedByName: snap.get("completedByName"),
            completedAt: op.completedAt,
          });
          purgedByYear.set(op.year, list);
        }
      });
      statsYears.forEach((year, index) => {
        const chores = purgedByYear.get(year);
        if (!chores || chores.length === 0) return;
        // Keyed by uid. Members' emails (from their contact documents) match
        // older email-only chores and fold any legacy email-derived key.
        const stats = addPurgedChores(
          readChoreStats(statsSnaps[index]?.data(), year), chores, members);
        tx.set(statsRefs[index], {...stats, updatedAt: ts(now)});
      });
      for (const [path, keys] of skipKeys) {
        const snap = skipTemplates.get(path);
        if (!snap) continue;
        tx.update(snap.ref, {skippedOccurrences: withSkippedOccurrences(
          snap.get("skippedOccurrences"), keys, today)});
      }
      if (missed.length > 0) {
        tx.set(missedRef, {
          entries: withMissedEntries(
            readMissedEntries(missedSnap?.data()), missed, today),
          updatedAt: ts(now),
        });
      }
      return {created, purged, expired};
    });
  const timeZone = safeTimeZone(houseSnap.get("timeZone"));
  const today = localDay(now, timeZone);

  const sourceSnaps = await Promise.all([
    house.collection("members").get(),
    house.collection("chores").get(),
    house.collection("chore-templates").get(),
    house.collection("home-assets").get(),
    house.collection("vehicles").get(),
  ]);
  const [membersSnap, choresSnap, templatesSnap, assetsSnap, vehiclesSnap] =
    sourceSnaps;
  // Server read time of this run's source reads (every later read is at or
  // after it). A resolved reminder is reopened only if its resolution was
  // committed at or before this instant, so the reads already reflect
  // whatever change resolved it. Server time against server time: the
  // injectable `now` and the Functions wall clock play no part.
  const sourcesReadAt = earliestReadTime(sourceSnaps);

  const identityUids = new Set(membersSnap.docs
    .filter((d) => d.get("kind") === "identity").map((d) => d.id));
  const approvedRecords = membersSnap.docs
    .map((d) => ({uid: d.id, ...d.data()}))
    .filter((m: Record<string, unknown>) =>
      APPROVED.has(String(m.role)) &&
      (m.status === undefined || m.status === "active") &&
      // A guest pass that has ended (HO-14) is no member any more, even
      // before the sweep removes it: no rotation turn, no reminder.
      guestPassCurrent(m.accessUntil, now.getTime())) as Array<{
        uid: string; email?: string; displayName?: string;
      }>;
  // Emails come only from each member's contact document. When that read
  // fails, reminders simply skip email-keyed lookups this run; purges of
  // chores that can only be credited through an email, and generation from
  // templates that still carry an email, wait for a run that has the emails
  // (purgeMustWait, and the template check below), so no credit is lost and
  // no possibly stale uid is trusted.
  const contacts = await readMemberContactsOrNull(
    house, approvedRecords.map((m) => m.uid));
  const emailsKnown = contacts !== null;
  const members = withContactEmails(approvedRecords, contacts ?? new Map());
  const memberByUid = new Map(members.map((m) => [m.uid, m]));

  // Recurring chores: create the next occurrences that do not exist yet. An
  // occurrence exists when its id (`occurrenceChoreId`: template, room and
  // day) does, or when any chore holds its occurrence key (the same three,
  // stored on the chore or recovered from an id generated before release E,
  // which also carried the assignee), so a day that already has its chore,
  // completed or open, is never generated again after a reassignment, a
  // schedule edit or the id switch.
  const choreIds = new Set(choresSnap.docs.map((d) => d.id));
  const occurrenceKeys = new Set(choresSnap.docs.flatMap((d) => {
    const key = storedOccurrenceKey(d.id, d.data());
    return key ? [key] : [];
  }));
  const choreOps: ChoreOp[] = [];
  const stopped = {
    ...result, generatedChores: 0, purgedChores: 0, expiredChores: 0,
  };
  for (const templateDoc of templatesSnap.docs) {
    const template = templateDoc.data();
    const recurrence = normalizeRecurrence(template.recurrence, today);
    // Assigned by uid or (older templates) by email. Generated chores store
    // the uid only (member privacy release C) and their id names no one
    // (release E).
    if (!recurrence) continue;
    // Never generate work for someone who is no longer an approved member.
    // A template that still carries an assignee email (written before member
    // privacy release C and not yet scrubbed) is generated only for the
    // member whose contact document holds that email: its uid may be stale
    // (an older build reassigned it by email only), and a day once written
    // is never generated again. Without that match (the contact read failed,
    // or the email names nobody) it waits for a later run.
    // A rotation (CH-28) gives each occurrence to the person whose turn it
    // is (functions/src/shared/rotation.ts); kid profiles are not assignable
    // yet (HO-15d), and someone who left passes their turn on.
    const rotation = rotationOf(template);
    const templateEmail = assigneeEmailOf(template);
    const assigneeUid = rotation.length > 0 ? null : templateEmail ?
      members.find((m) => typeof m.email === "string" &&
        m.email.trim().toLowerCase() === templateEmail)?.uid ?? null :
      resolveAssigneeUid(template, members);
    const person = assigneeUid ? memberByUid.get(assigneeUid) : undefined;
    if (!person && rotation.length === 0) continue;
    const rooms: string[] = Array.isArray(template.roomIds) &&
      template.roomIds.length > 0 ? template.roomIds : ["general"];
    // Days someone deleted on purpose ("we're away Saturday") stay deleted.
    const skipped = skippedOccurrenceKeys(template);
    const days = upcomingOccurrences(recurrence, today, RECURRING_LOOKAHEAD);
    // Occurrence numbers count from the rotation's fixed start day, so each
    // day keeps its person whenever upkeep runs.
    const firstNumber = rotation.length > 0 && days.length > 0 ?
      occurrenceNumber(recurrence, rotationAnchor(template), days[0]) : 0;
    for (const [index, day] of days.entries()) {
      const turn = rotation.length > 0 ?
        rotationTurn(rotation, firstNumber + index, (uid) =>
          memberByUid.has(uid) && !identityUids.has(uid)) : null;
      const assignee = turn ? memberByUid.get(turn) : person;
      if (!assignee) continue;
      for (const roomId of rooms) {
        const id = occurrenceChoreId(templateDoc.id, roomId, day);
        const occurrenceKey = choreOccurrenceKey(templateDoc.id, roomId, day);
        if (choreIds.has(id) || occurrenceKeys.has(occurrenceKey) ||
          skipped.has(occurrenceKey)) continue;
        choreIds.add(id);
        occurrenceKeys.add(occurrenceKey);
        const choreRef = house.collection("chores").doc(id);
        const chore = generatedOccurrence({
          template, templateId: templateDoc.id, person: assignee, roomId, day,
          timeZone,
        }).data;
        choreOps.push({
          kind: "create", ref: choreRef, data: chore,
          template: templateDoc.ref, templateVersion: templateDoc.updateTime,
        });
        if (choreOps.length >= 450) {
          const done = await commitGuarded(choreOps);
          if (!done) return stopped;
          result.generatedChores = done.created;
          return {...result, ...(await runHouseholdReminders(
            db, householdId, now, ts))};
        }
      }
    }
  }

  // Retention: completed chores older than 90 days are removed (existing
  // product policy, previously run from whichever browser opened Chores).
  // Each removed chore is first added to households/{id}/stats/chores-{year}
  // (year of its completion in the household timezone), so yearly totals
  // such as Home Wrapped keep counting it.
  const purgeBefore = addDays(today, -COMPLETED_CHORE_RETENTION_DAYS);
  for (const choreDoc of choresSnap.docs) {
    const chore = choreDoc.data();
    const completedAt = typeof chore.completedAt === "string" ?
      localDay(new Date(chore.completedAt), timeZone) : null;
    // Retention keys off completedAt (unchanged policy); the stats year comes
    // from the authoritative completion instant (completedAtServer first).
    const year = completedAt ? completionYear(chore, timeZone) : null;
    // A chore credited only through an email is left for a later run when
    // the members' emails are unknown or name nobody (see purgeMustWait).
    if (chore.isCompleted && completedAt && year !== null &&
        completedAt < purgeBefore && choreOps.length < 450 &&
        !purgeMustWait(chore, members, emailsKnown)) {
      choreOps.push({
        kind: "purge", ref: choreDoc.ref, completedAt: chore.completedAt, year,
      });
    }
  }
  // Missed days (CH-7): an open generated day older than the expiry window
  // leaves To Do and is recorded in stats/missed-recent (functions/src/
  // shared/missed.ts). One-time chores never expire.
  for (const choreDoc of choresSnap.docs) {
    const chore = choreDoc.data();
    if (chore.isCompleted === true || choreOps.length >= 450) continue;
    if (chore.sourceType !== undefined && chore.sourceType !== null) continue;
    // A kid's photo waiting for a parent (CH-30) keeps the day until reviewed.
    if (awaitingPhotoReview(chore)) continue;
    const key = storedOccurrenceKey(choreDoc.id, chore);
    // The day it is due now (a moved chore keeps its key but not its day).
    const day = effectiveDueDay(chore, timeZone);
    if (!key || !day || !missedDayExpired(day, today)) continue;
    // An older chore assigned by email is named only once the members'
    // emails are known (the uid beside it may be stale): it waits.
    if (assigneeEmailOf(chore) && !emailsKnown) continue;
    const keyDay = key.slice(key.lastIndexOf("|") + 1);
    const templateId = typeof chore.templateId === "string" ?
      chore.templateId : "";
    choreOps.push({
      kind: "expire", ref: choreDoc.ref, key, day,
      ...(keyDay >= today && templateId ?
        {template: house.collection("chore-templates").doc(templateId)} : {}),
    });
  }
  if (choreOps.length > 0) {
    const done = await commitGuarded(choreOps);
    if (!done) return stopped;
    result.generatedChores = done.created;
    result.purgedChores = done.purged;
    result.expiredChores = done.expired;
  }

  // The week that just closed (the household's week, household days) is
  // snapshotted once into stats/week-{weekStart} (CH-29): points, completions
  // and the allowance payout at the rate set then, so later retention, undo
  // or a rate change never alters what the podium showed.
  const roleByUid = new Map(membersSnap.docs.map((d) =>
    [d.id, String(d.get("role") ?? "")]));
  const weekStatus = await snapshotClosedWeek(db, house, {
    today, timeZone, now, ts,
    // The household's week (CA-16): Monday unless it starts on Sunday.
    weekStartsOn: houseSnap.get("weekStartsOn") === 0 ? 0 : 1,
    chores: choresSnap.docs.map((d) => d.data()),
    members: members.map((m) => ({
      uid: m.uid, name: m.displayName, email: m.email,
      role: roleByUid.get(m.uid),
    })),
  });
  if (weekStatus === "stopped") return result;

  // PF-5: the dashboard's maintained chore statistics (stats/streak-days):
  // the closed days' fair-streak counts, completion total and each repeating
  // chore's last completion, so the dashboard reads only recent chores live.
  // Rewritten only when something changed. Chores this run purged no longer
  // count; expired ones stay in the list (their occurrence key keeps the new
  // missed entry from counting twice).
  const purgedPaths = new Set(choreOps.flatMap((op) =>
    op.kind === "purge" ? [op.ref.path] : []));
  const streakStatus = await writeStreakDays(db, house, {
    today, timeZone, now, ts,
    chores: choresSnap.docs.filter((d) => !purgedPaths.has(d.ref.path))
      .map((d) => ({id: d.id, ...d.data()})),
    members: members.map((m) => ({uid: m.uid, email: m.email})),
  });
  if (streakStatus === "stopped") return result;

  // Returns false when the household disappeared or started deleting,
  // otherwise what was written.
  // `refreshCopy`: an open reminder whose title, message or link no longer
  // match (a pet or course renamed) is updated in place, without a new push
  // (PE-30d: no stale name stays in the bell).
  const ensure = async (
    id: string, fields: Record<string, unknown>,
    options: {refreshCopy?: boolean} = {},
  ) => {
    const ref = house.collection("notifications").doc(id);
    const created = await db.runTransaction(async (tx) => {
      const [home, snap] = await Promise.all([tx.get(house), tx.get(ref)]);
      if (!home.exists || home.get("deletingAt")) return "stopped";
      if (!snap.exists) {
        tx.set(ref, notificationBody(householdId, now, ts, fields));
        return "created";
      }
      const freshExpiry = ts(new Date(now.getTime() +
        NOTIFICATION_TTL_DAYS * 86400000));
      // Reminder targets always carry a uid, so this equals what creation
      // would store for the same reminder.
      const audience = notificationAudience(fields);
      // Reopen: this reminder is actionable again with the same identity, so
      // whatever resolved it was undone (for example a mistakenly logged dose
      // was deleted, or a maintenance completion never reached its schedule).
      // Only when it was resolved before this run read its sources: a
      // resolution written while the run was in flight may reflect data the
      // run has not seen. It is an update, so no new push is sent; members
      // already had one for this same reminder, and it is visible in the
      // bell again. It is actionable again, so it is new again for everyone
      // (NO-11): read and dismissed entries are cleared and its age restarts.
      if (snap.get("resolvedAt")) {
        if (!shouldReopen(snap.updateTime, sourcesReadAt)) {
          return "unchanged";
        }
        tx.update(ref, {
          ...fields,
          audience,
          resolvedAt: null,
          resolvedBy: null,
          readBy: {},
          dismissedBy: {},
          createdAt: ts(now),
          firstCreatedAt: ts(now),
          expiresAt: freshExpiry,
        });
        return "reopened";
      }
      const expiresAt = snap.get("expiresAt") as Timestamp | undefined;
      // Still-actionable reminders stay visible: re-surface one that is close
      // to expiry rather than letting the 7-day window hide something still
      // overdue. Clients list notifications created in the last 7 days, so
      // createdAt moves too. This runs before expiry so the TTL policy never
      // deletes a still-actionable reminder (which would lose its read and
      // dismissed state); an update keeps them and sends no new push.
      if (expiresAt &&
          expiresAt.toMillis() <= now.getTime() + REFRESH_BEFORE_EXPIRY_MS) {
        tx.update(ref, {
          message: fields.message,
          createdAt: ts(now),
          expiresAt: freshExpiry,
          // Kept as stored; added to a document written before the field
          // existed.
          ...(hasAudience(snap.get("audience")) ? {} : {audience}),
        });
        return "refreshed";
      }
      if (options.refreshCopy && (snap.get("title") !== fields.title ||
          snap.get("message") !== fields.message ||
          snap.get("deepLink") !== fields.deepLink)) {
        tx.update(ref, {
          title: fields.title, message: fields.message,
          deepLink: fields.deepLink,
        });
        return "unchanged";
      }
      return "unchanged";
    });
    if (created === "created") result.createdNotifications++;
    if (created === "refreshed") result.refreshedNotifications++;
    if (created === "reopened") result.reopenedNotifications++;
    return created === "stopped" ? false : created;
  };

  // Maintenance reminders (household-wide).
  const reminders = actionableReminders(buildMaintenanceReminders(
    assetsSnap.docs.map((d) => ({id: d.id, ...d.data()}) as AssetInput),
    vehiclesSnap.docs.map((d) => ({id: d.id, ...d.data()}) as VehicleInput),
    today, timeZone));
  for (const r of reminders) {
    const kept = await ensure(
      deterministicNotificationId(r.sourceType, r.sourceId, r.stateKey), {
        category: "maintenance",
        title: r.title,
        message: r.message,
        deepLink: r.deepLink,
        sourceType: r.sourceType,
        sourceId: r.sourceId,
        stateKey: r.stateKey,
        // Due from local midnight: the push waits for the morning (NO-3).
        holdUntilMorning: true,
      });
    if (!kept) return result;
  }
  // A maintenance reminder resolves once it is no longer actionable with the
  // same state: its schedule was completed, snoozed, edited or removed, or
  // its record retired or deleted. This is the durable retry of the
  // Maintenance Center's own cleanup after a completion or snooze (which is
  // best effort), mirroring the medication pass below.
  const liveMaintenance = new Set(reminders.map((r) =>
    maintenanceCycle(r.sourceType, r.sourceId, r.stateKey)));
  const openMaintenance = (await house.collection("notifications")
    .where("sourceType", "in", [...MAINTENANCE_SOURCE_TYPES]).get()).docs
    .filter((note) => !note.get("resolvedAt") &&
      typeof note.get("sourceId") === "string" &&
      typeof note.get("stateKey") === "string" &&
      !liveMaintenance.has(maintenanceCycle(note.get("sourceType"),
        note.get("sourceId"), note.get("stateKey"))));
  for (const note of openMaintenance) {
    const sourceType: string = note.get("sourceType");
    const vehicle = sourceType.startsWith("maintenance_vehicle");
    const status = await db.runTransaction(async (tx) => {
      const [home, snap, records] = await Promise.all([
        tx.get(house), tx.get(note.ref),
        tx.get(house.collection(vehicle ? "vehicles" : "home-assets")),
      ]);
      if (!home.exists || home.get("deletingAt")) return "stopped";
      if (!snap.exists || snap.get("resolvedAt")) return "skipped";
      // Revalidate inside the transaction: an Undo or an edit since this
      // run read the records may have made the reminder actionable again.
      const items = records.docs.map((d) => ({id: d.id, ...d.data()}));
      const current = actionableReminders(vehicle ?
        buildMaintenanceReminders([], items as VehicleInput[], today,
          timeZone) :
        buildMaintenanceReminders(items as AssetInput[], [], today,
          timeZone));
      const still = current.some((r) =>
        maintenanceCycle(r.sourceType, r.sourceId, r.stateKey) ===
        maintenanceCycle(sourceType, snap.get("sourceId"),
          snap.get("stateKey")));
      if (still) return "skipped";
      tx.update(note.ref, {resolvedAt: ts(now)});
      return "resolved";
    });
    if (status === "stopped") return result;
    if (status === "resolved") result.resolvedNotifications++;
  }

  // Pet medication reminders (household-wide, like maintenance): one per
  // countdown state, in the household's day. Courses remind per scheduled
  // occurrence (their next due one, once reached); legacy medications (no
  // course yet, D-P8) keep the name-keyed countdown, so every entry of each
  // pet is read and a later legacy dose without a next due date cancels it,
  // exactly as on the pet's page.
  const petsSnap = await house.collection("pets").get();
  const pets: PetInput[] = await Promise.all(petsSnap.docs.map(async (pet) => {
    const [logs, courses] = await Promise.all([
      pet.ref.collection("medication-logs").get(),
      pet.ref.collection("medication-courses").get(),
    ]);
    return {
      id: pet.id,
      name: pet.get("name"),
      logs: logs.docs.map((log) => ({id: log.id, ...log.data()})),
      courses: courses.docs.map((course) =>
        ({id: course.id, data: course.data()})),
    };
  }));
  const clock = {now, timeZone};
  const medicationDue = buildMedicationReminders(pets, today, clock);
  for (const r of medicationDue) {
    const kept = await ensure(
      deterministicNotificationId(r.sourceType, r.sourceId, r.stateKey), {
        category: "pets",
        title: r.title,
        message: r.message,
        deepLink: r.deepLink,
        sourceType: r.sourceType,
        sourceId: r.sourceId,
        stateKey: r.stateKey,
        // A dose with a set time pushes at that time; one due on a day
        // waits for the morning (NO-3).
        holdUntilMorning: !r.timed,
      }, {refreshCopy: true});
    if (!kept) return result;
  }
  // A reminder resolves once its countdown is no longer pending: a newer
  // dose was logged (with a later due date, or none), the course was
  // finished, ended or rescheduled past it, or the pet is gone.
  const pending = pendingCycles(pets, timeZone);
  const openMedication = (await house.collection("notifications")
    .where("sourceType", "==", MEDICATION_SOURCE_TYPE).get()).docs
    .filter((note) => !note.get("resolvedAt") &&
      typeof note.get("sourceId") === "string" &&
      typeof note.get("stateKey") === "string" &&
      !pending.has(
        medicationCycle(note.get("sourceId"), note.get("stateKey"))));
  for (const note of openMedication) {
    const sourceId: string = note.get("sourceId");
    const petId = sourceId.split(":")[0];
    const status = await db.runTransaction(async (tx) => {
      const petRef = isDocId(petId) ?
        house.collection("pets").doc(petId) : null;
      const [home, snap, pet, logs, courses] = await Promise.all([
        tx.get(house), tx.get(note.ref),
        petRef ? tx.get(petRef) : Promise.resolve(null),
        petRef ? tx.get(petRef.collection("medication-logs")) :
          Promise.resolve(null),
        petRef ? tx.get(petRef.collection("medication-courses")) :
          Promise.resolve(null),
      ]);
      if (!home.exists || home.get("deletingAt")) return "stopped";
      if (!snap.exists || snap.get("resolvedAt")) return "skipped";
      // Revalidate inside the transaction: this run's countdowns may be stale
      // (an overlapping run may have seen the dose deleted and reopened the
      // reminder). The pet, its entries and its courses are read here, so a
      // concurrent change retries this transaction rather than slipping past.
      const stillPending = Boolean(pet?.exists && logs && courses) &&
        pendingCycles([{
          id: petId,
          logs: logs!.docs.map((log) => ({id: log.id, ...log.data()})),
          courses: courses!.docs.map((course) =>
            ({id: course.id, data: course.data()})),
        }], timeZone).has(medicationCycle(sourceId, snap.get("stateKey")));
      if (stillPending) return "skipped";
      tx.update(note.ref, {resolvedAt: ts(now)});
      return "resolved";
    });
    if (status === "stopped") return result;
    if (status === "resolved") result.resolvedNotifications++;
  }

  const syncDigest = (
    uid: string,
    digest: ReturnType<typeof dailyDigestFor>,
  ) => db.runTransaction(async (tx) => {
    const ref = house.collection("notifications")
      .doc(`${uid}-reminder-${today}`);
    const [home, snap] = await Promise.all([tx.get(house), tx.get(ref)]);
    if (!home.exists || home.get("deletingAt")) return "stopped";
    // Not sent yet (before the reminder time), or written after this run
    // read its sources: nothing to do.
    if (!snap.exists || !shouldReopen(snap.updateTime, sourcesReadAt)) {
      return "unchanged";
    }
    const resolved = Boolean(snap.get("resolvedAt"));
    if (!digest) {
      if (resolved) return "unchanged";
      tx.update(ref, {resolvedAt: ts(now)});
      return "resolved";
    }
    if (!resolved && snap.get("title") === digest.title &&
        snap.get("message") === digest.message &&
        snap.get("category") === digest.category &&
        snap.get("deepLink") === digest.deepLink) return "unchanged";
    // Category and link follow the contents: a digest left with pet doses
    // only is a Pets notice that opens Pets (NO-22).
    tx.update(ref, {
      title: digest.title, message: digest.message,
      category: digest.category, deepLink: digest.deepLink,
      ...(resolved ? {resolvedAt: null, resolvedBy: null} : {}),
    });
    return resolved ? "reopened" : "updated";
  });

  // Chore reminders (per person, household zone, D-6). Reminder documents
  // are fixed per day once written, so they must see this run's generated
  // and purged chores: re-read when this run changed any.
  const choreDocs = result.generatedChores > 0 || result.purgedChores > 0 ||
    result.expiredChores > 0 ?
    (await house.collection("chores").get()).docs :
    choresSnap.docs;
  const chores = choreDocs.map((d) => ({id: d.id, ...d.data()}) as
    ChoreInput);
  const choreIdSet = new Set(choreDocs.map((d) => d.id));
  // Reminder settings live on the email-keyed profile, so members without a
  // contact document email are skipped.
  // Kid profiles (`kind: 'identity'`, docs/modules/devices/README.md) have no
  // account, contact document or profile: they never get targeted reminders.
  const reachable = members.filter((m): m is typeof m & {email: string} =>
    typeof m.email === "string" && m.email.length > 0 &&
    !identityUids.has(m.uid));
  const profiles = await Promise.all(reachable.map((m) =>
    db.collection("users").doc(m.email).get()));
  for (const [index, member] of reachable.entries()) {
    const profile = profiles[index].data() || {};
    const settings = profile.choreSettings || {};
    // D-6: the household's zone decides every reminder time and day; the
    // zone a member's last device wrote to their profile is not used.
    const person = {
      uid: member.uid,
      email: member.email,
      timeZone,
      householdTimeZone: timeZone,
      reminderEnabled: Boolean(settings.reminderEnabled),
      reminderTime: settings.reminderTime,
      overdueAlerts: settings.overdueAlerts !== false,
    };
    // NO-22: the daily reminder is the person's digest, pet doses included
    // when they can see pets.
    const access = member as {role?: unknown; permissions?: unknown};
    const doses = memberCanView(access, "pets.view") ? medicationDue.length : 0;
    // Only chores they may see: an assigned chore hidden from them must not
    // make their pet-dose digest a Chores notice they cannot see.
    const digestChores = digestChoresFor(access, chores);
    const notes = choreNotificationsFor(person, digestChores, now,
      UPKEEP_INTERVAL_MS, doses);
    let reminderSent = false;
    for (const note of notes) {
      const kept = await ensure(note.id, {
        // A digest of pet doses only is a Pets notice that opens Pets, so a
        // member who may see pets but not chores gets it (NO-22).
        category: note.category,
        title: note.title,
        message: note.message,
        deepLink: note.deepLink,
        sourceType: "chore-reminder",
        sourceId: note.sourceId,
        targetUserUid: note.targetUserUid,
      });
      if (!kept) return result;
      if (kept === "created") reminderSent = true;
    }
    // Today's digest, once sent, follows what is left: rewritten in place
    // (no push) as chores are done or doses given, resolved when nothing is
    // left, active again if something comes back (an Undo).
    const digest = await syncDigest(member.uid,
      dailyDigestFor(person, digestChores, today, today, doses));
    if (digest === "stopped") return result;
    if (digest === "resolved") result.resolvedNotifications++;
    if (digest === "reopened") result.reopenedNotifications++;
    // One overdue notification per person, updated in place
    // (./overdue-chores.ts). A daily reminder sent in this run (at any hour),
    // or still to come today, states the overdue count, so it carries the
    // push; the overdue document records that the same run.
    const overdue = overdueChoresFor(person, chores, now);
    const status = await syncOverdueNotification({
      db, house, now, ts,
      newBody: (fields) => notificationBody(householdId, now, ts, fields),
      freshExpiry: () => ts(new Date(now.getTime() +
        NOTIFICATION_TTL_DAYS * 86400000)),
      nearExpiry: (expiresAt) => Boolean(expiresAt &&
        expiresAt.toMillis() <= now.getTime() + REFRESH_BEFORE_EXPIRY_MS),
      seenByRun: (updateTime) => shouldReopen(updateTime, sourcesReadAt),
    }, member.uid, overdue, {
      reminderSentNow: reminderSent,
      reminderPending: overdue.dailyReminderPending,
      // Dated documents from earlier versions: swept in the first hour of
      // the person's day, and whenever the notification is written.
      sweepLegacy:
        localMinutes(now, person.timeZone) < UPKEEP_INTERVAL_MS / 60000,
      existingChoreIds: choreIdSet,
    });
    if (status === "stopped") return result;
    if (status === "created") result.createdNotifications++;
    if (status === "reopened") result.reopenedNotifications++;
    if (status === "resolved") result.resolvedNotifications++;
  }
  return result;
};

/**
 * JSON with object keys sorted, so a stored map compares equal to a newly
 * built one whatever order Firestore returns its keys in.
 * @param {unknown} value A plain value.
 * @return {string} Canonical JSON.
 */
const canonicalJson = (value: unknown): string => JSON.stringify(value,
  (_key, item) => item && typeof item === "object" && !Array.isArray(item) ?
    Object.fromEntries(Object.entries(item as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item);

export type StreakDaysInput = {
  today: string;
  timeZone: string;
  now: Date;
  ts: (d: Date) => Timestamp;
  chores: Array<Record<string, unknown>>;
  members: Array<{uid: string; email?: string | null}>;
};

/**
 * Writes stats/streak-days (PF-5, functions/src/shared/streak-days.ts) when
 * its content changed: the expired missed days are read after this run's
 * own expiries, and the household is re-read in the same transaction (the
 * deletion freeze).
 * @param {Db} db Firestore (Admin SDK).
 * @param {DocumentReference} house Household document.
 * @param {StreakDaysInput} input Today, zone, chores and members.
 * @return {Promise<string>} "written", "kept" or "stopped".
 */
export const writeStreakDays = async (
  db: Db,
  house: DocumentReference,
  input: StreakDaysInput,
): Promise<"written" | "kept" | "stopped"> => {
  const stats = house.collection("stats");
  const missed = readMissedEntries((await stats.doc(MISSED_DOC_ID).get())
    .data());
  const fields = buildStreakDaysDoc(
    input.chores as StreakChore[], input.members, missed,
    (instant) => localDay(instant, input.timeZone), input.today);
  const ref = stats.doc(STREAK_DAYS_DOC_ID);
  return db.runTransaction(async (tx) => {
    const [home, existing] = await tx.getAll(house, ref);
    if (!home.exists || home.get("deletingAt")) return "stopped" as const;
    const stored = {...existing.data()};
    delete stored.updatedAt;
    if (existing.exists &&
      canonicalJson(stored) === canonicalJson(fields)) return "kept" as const;
    tx.set(ref, {...fields, updatedAt: input.ts(input.now)});
    return "written" as const;
  });
};

/** Closed-week snapshots older than this many weeks are deleted. */
export const WEEK_SNAPSHOT_KEEP_WEEKS = 26;

export type WeekSnapshotInput = {
  today: string;
  /** The household's first weekday (CA-16): 0 Sunday, 1 Monday (default). */
  weekStartsOn?: number;
  timeZone: string;
  now: Date;
  ts: (d: Date) => Timestamp;
  chores: Array<Record<string, unknown>>;
  members: Array<{
    uid: string; name?: string; email?: string | null; role?: string;
  }>;
};

/**
 * Id of the marker of a week whose snapshot waits for a kid's photo (CH-30).
 * @param {string} weekStart First day of the week.
 * @return {string} Document id under households/{id}/stats.
 */
export const weekDeferredDocId = (weekStart: string): string =>
  `week-deferred-${weekStart}`;

type WeekSnapshotStatus = "written" | "kept" | "empty" | "stopped" | "waiting";

/**
 * Writes the snapshot of the last closed week (CH-29) unless it exists:
 * each member's capped points, completions and payout at the household's
 * current allowance rate (chore-settings/preferences `centsPerPoint`).
 * Create-only, in a transaction that re-reads the household (a household
 * being deleted gets nothing). A week where nobody earned points writes
 * nothing. Writing one also deletes snapshots older than
 * WEEK_SNAPSHOT_KEEP_WEEKS weeks.
 *
 * A week with a kid's photo still waiting for a parent (CH-30) is held: its
 * approval counts in that week. The hold is recorded as
 * stats/week-deferred-{weekStart}, and every run finishes the held weeks
 * whose photos no longer wait, also after later weeks have closed (at the
 * rate set when it is written), and at the latest PHOTO_HOLD_WEEKS weeks
 * after the week closed, without a photo still waiting. The page computes a
 * held week live.
 * @param {Db} db Firestore (Admin SDK).
 * @param {DocumentReference} house Household document.
 * @param {WeekSnapshotInput} input Today, zone, chores and members.
 * @return {Promise<string>} "written", "kept", "empty", "stopped" or
 * "waiting" (a kid's photo from that week waits for a parent), for the
 * week that just closed.
 */
export const snapshotClosedWeek = async (
  db: Db,
  house: DocumentReference,
  input: WeekSnapshotInput,
): Promise<WeekSnapshotStatus> => {
  const weekStart = addDays(
    weekStartDay(input.today, input.weekStartsOn ?? 1), -7);
  const status = await snapshotWeek(db, house, input, weekStart, false);
  if (status === "stopped") return status;
  const held = await house.collection("stats")
    .where("kind", "==", "week-deferred").limit(20).get();
  for (const marker of held.docs) {
    const start = marker.get("weekStart");
    if (!isDayString(start) || start === weekStart) continue;
    if (await snapshotWeek(db, house, input, start, true) === "stopped") {
      return "stopped";
    }
  }
  return status;
};

/**
 * Writes one week's snapshot unless it exists or a photo from it waits.
 * @param {Db} db Firestore (Admin SDK).
 * @param {DocumentReference} house Household document.
 * @param {WeekSnapshotInput} input Today, zone, chores and members.
 * @param {string} weekStart First day of the week.
 * @param {boolean} held The week was held for a photo (its marker exists).
 * @return {Promise<string>} What happened.
 */
const snapshotWeek = async (
  db: Db,
  house: DocumentReference,
  input: WeekSnapshotInput,
  weekStart: string,
  held: boolean,
): Promise<WeekSnapshotStatus> => {
  const stats = house.collection("stats");
  const ref = stats.doc(weekSnapshotDocId(weekStart));
  const marker = stats.doc(weekDeferredDocId(weekStart));
  if (!held && (await ref.get()).exists) return "kept";
  // A kid's photo from that week still waiting (CH-30): its approval counts
  // in that week, so the snapshot waits for the review.
  const waiting = photoHoldsWeek(input.chores, weekStart, input.today,
    (instant) => localDay(instant, input.timeZone));
  const prefs = await house.collection("chore-settings").doc("preferences")
    .get();
  const summary = weekSummary(input.chores, input.members, weekStart,
    (instant) => localDay(instant, input.timeZone),
    centsPerPointFrom(prefs.data()));
  if (!held && !waiting && summary.members.length === 0) return "empty";
  const status = await db.runTransaction(async (tx) => {
    const [home, existing, mark] = await tx.getAll(house, ref, marker);
    if (!home.exists || home.get("deletingAt")) return "stopped" as const;
    if (existing.exists) {
      if (mark.exists) tx.delete(marker);
      return "kept" as const;
    }
    if (waiting) {
      if (!mark.exists) {
        tx.create(marker, {
          kind: "week-deferred", weekStart, createdAt: input.ts(input.now),
        });
      }
      return "waiting" as const;
    }
    if (mark.exists) tx.delete(marker);
    if (summary.members.length === 0) return "empty" as const;
    tx.create(ref, {kind: "week", ...summary, createdAt: input.ts(input.now)});
    return "written" as const;
  });
  if (status === "written") {
    const cutoff = addDays(weekStart, -7 * WEEK_SNAPSHOT_KEEP_WEEKS);
    const old = await stats.where("weekStart", "<", cutoff).limit(50).get();
    if (!old.empty) {
      const batch = db.batch();
      old.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  }
  return status;
};

/** The UTC hour of the daily wall-tablet sign-out sweep (hourly upkeep). */
export const DEVICE_SWEEP_UTC_HOUR = 3;

export type DeviceSweepResult = {
  ran: boolean; checked: number; finished: number; orphans: number;
  spared: number; failed: number; sessionsDeleted: number; opsDeleted: number;
};

/**
 * Whether a `device_` Auth user that looked orphaned must be kept: its
 * household or its device record exists now, or the user was created after
 * the sweep started (a pairing racing the sweep).
 * @param {Db} db Firestore (Admin SDK).
 * @param {DeviceAuthClient} auth Admin Auth.
 * @param {string} uid The Auth user's id.
 * @param {string} householdId The household its claims name ("" if none).
 * @param {string} deviceId The device id (uid suffix).
 * @param {number} sweepStartedAt When the sweep started (ms).
 * @return {Promise<boolean>} True to keep the user.
 */
const deviceUserStillWanted = async (
  db: Db,
  auth: DeviceAuthClient,
  uid: string,
  householdId: string,
  deviceId: string,
  sweepStartedAt: number,
): Promise<boolean> => {
  if (householdId) {
    const house = db.collection("households").doc(householdId);
    const [household, record] = await Promise.all([
      house.get(), house.collection("devices").doc(deviceId).get(),
    ]);
    if (household.exists || record.exists) return true;
  }
  const fresh = await auth.getUser(uid);
  const created = Date.parse(fresh.metadata?.creationTime ?? "");
  return Number.isFinite(created) && created >= sweepStartedAt;
};

/** PIN sessions older than this are deleted by the daily sweep. */
export const PIN_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes one tablet's PIN sessions created more than a day ago and its op
 * ledger entries past their `expireAt` (docs/modules/devices/README.md).
 * Sessions expire after 2 idle minutes anyway; this only bounds storage.
 * @param {DocumentReference} device The device record.
 * @param {Date} now Current instant.
 * @return {Promise<{sessions: number, ops: number}>} How many were deleted.
 */
export const cleanupDeviceRecords = async (
  device: DocumentReference,
  now: Date,
): Promise<{sessions: number; ops: number}> => {
  // Dates, not Timestamps: this file runs under two firebase-admin versions.
  const sessionCutoff = new Date(now.getTime() - PIN_SESSION_RETENTION_MS);
  const [sessions, ops] = await Promise.all([
    device.collection("pinSessions")
      .where("createdAt", "<", sessionCutoff).limit(400).get(),
    device.collection("ops")
      .where("expireAt", "<", now).limit(400).get(),
  ]);
  const refs = [...sessions.docs, ...ops.docs].map((d) => d.ref);
  if (refs.length > 0) {
    const batch = device.firestore.batch();
    refs.forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
  return {sessions: sessions.size, ops: ops.size};
};

/**
 * Daily: finishes the Firebase Auth sign-out of every registered wall tablet
 * whose record is no longer active (removed: user deleted; unpaired: user
 * disabled), or whose stored claims carry an older generation (a re-pair whose
 * revocation failed), in every household. Then deletes `device_` Auth users
 * whose household no longer exists (a deletion whose Auth step failed). Runs
 * once a day (the upkeep hour `DEVICE_SWEEP_UTC_HOUR`) unless `force`.
 * See docs/modules/devices/README.md.
 * @param {Db} db Firestore (Admin SDK).
 * @param {DeviceAuthClient} auth Admin Auth.
 * @param {Date} now Current instant.
 * @param {boolean} force Run whatever the hour (tests).
 * @return {Promise<DeviceSweepResult>} What was done.
 */
export const sweepDeviceRevocations = async (
  db: Db,
  auth: DeviceAuthClient,
  now: Date,
  force = false,
): Promise<DeviceSweepResult> => {
  const result: DeviceSweepResult = {
    ran: false, checked: 0, finished: 0, orphans: 0, spared: 0, failed: 0,
    sessionsDeleted: 0, opsDeleted: 0,
  };
  if (!force && now.getUTCHours() !== DEVICE_SWEEP_UTC_HOUR) return result;
  result.ran = true;
  const sweepStartedAt = Date.now();
  const households = await db.collection("households").select().get();
  const existing = new Set(households.docs.map((d) => d.id));
  for (const household of households.docs) {
    const devices = await household.ref.collection("devices").get();
    for (const device of devices.docs) {
      result.checked++;
      try {
        const outcome = await finishRevocationForRecord(auth, device.id, {
          status: device.get("status"),
          generation: device.get("generation"),
        });
        if (outcome !== "none" && outcome !== "missing") result.finished++;
        const cleaned = await cleanupDeviceRecords(device.ref, now);
        result.sessionsDeleted += cleaned.sessions;
        result.opsDeleted += cleaned.ops;
      } catch {
        result.failed++;
      }
    }
  }
  // Auth users of tablets whose household record tree is gone.
  let pageToken: string | undefined;
  do {
    const page = await auth.listUsers(1000, pageToken);
    for (const user of page.users) {
      if (!user.uid.startsWith(DEVICE_UID_PREFIX)) continue;
      const claims = user.customClaims || {};
      const householdId = typeof claims.hh_household === "string" ?
        claims.hh_household : "";
      if (householdId && existing.has(householdId)) continue;
      const deviceId = user.uid.slice(DEVICE_UID_PREFIX.length);
      try {
        // The household list above was read before this page: re-read what
        // the user names now (a household created and a tablet paired during
        // the sweep is no orphan); spare users created after the sweep began.
        if (await deviceUserStillWanted(db, auth, user.uid, householdId,
          deviceId, sweepStartedAt)) {
          result.spared++;
          continue;
        }
        await finishRevocationForRecord(auth, deviceId, null);
        result.orphans++;
      } catch {
        result.failed++;
      }
    }
    pageToken = page.pageToken;
  } while (pageToken);
  return result;
};
