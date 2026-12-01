'use client';

/**
 * Writes for natural-language quick-add (H13). Each one uses the same document
 * contract as the module that owns the data, so Firestore rules and the module's
 * screens treat the result exactly like something added there:
 * - shopping items: the Shopping list's own save path (`addItemsToList`): merged
 *   online into a still-needed item of the same name, otherwise created at once
 *   with a remembered or local category, then one batched, quota-counted AI call
 *   for the rest;
 * - feedings: the Pets module's shared feed operation (`feedPet`), defaulting to
 *   the pet's usual portion (`feedingPlan`) and the latest feeding's food type
 *   (`knownFoodType`), exactly like the one-tap feed button, including its
 *   "Feed again?" check (the palette asks before logging again);
 * - one-time chores: a temporary task (chore + targeted assignment notification,
 *   skipped when you assign it to yourself), as Chores creates them;
 * - repeating chores: a chore template with the Chores dialog's recurrence shape
 *   (`repeatingChoreTemplate`), an id that is always new (`quickCreateId`), and the
 *   same "new repeating chore" notification; server upkeep creates the instances;
 * - maintenance logs: the Maintenance "Add log" form's server operation
 *   (`saveMaintenanceLog`, values from `quickMaintenanceValues`), with the odometer
 *   reading on the vehicle's log; offline, a queued client write (`quickMaintenanceLog`).
 * Firestore rules (and the server operation) check the same permissions as on those
 * screens (chores.create, maintenance.createLogs). Nothing is written until the person
 * confirms the preview.
 */
import { Timestamp, collection, doc, limit, orderBy, query, setDoc, where, writeBatch } from 'firebase/firestore';
import type { QuickAddPet } from '@/lib/dashboard/quick-add';
import { feedTarget, mealHeadline, mealStatus } from '@/lib/pets/meal-plan';
import type { FeedingEntry } from '@/lib/pets/care';
import { syncHouseholdUpkeep } from '@/app/chores/actions';
import { format } from 'date-fns';
import { auth, db } from '@/lib/firebase';
import { awaitWriteUnlessOffline, getDocOfflineAware, getDocsOfflineAware } from '@/lib/firestore-offline';
import { petLogsCollection } from '@/components/pets/pet-log-api';
import { knownFromLogs, lastFedPreview } from '@/lib/pets/feed-decision';
import type { FeedConfirm } from '@/lib/pets/feed-plan';
import { feedPet, type FeedPetResult } from '@/lib/pets/feed-operation';
import { foodTypeFromLatest } from '@/lib/dashboard/quick-add';
import type { RawDoc } from '@/lib/dashboard/facts';
import { loggerName } from '@/lib/pets/care';
import type { FoodType, PortionUnit } from '@/lib/pets/types';
import type { QuickAddEntry } from '@/lib/shopping/items';
import { addItemsToList } from '@/lib/shopping/add-items';
import { shoppingAddOutcome, type ShoppingAddOutcome } from '@/lib/dashboard/quick-add';
import { assignmentNotificationId, buildNotificationDocument, getDeterministicNotificationId } from '@/lib/notifications';
import { DEFAULT_SHOPPING_CATEGORIES, normalizeStoredCategories } from '@/lib/shopping-items';
import { assigneeFields } from '@functions/shared/assignee';
import { publicDisplayName } from '@/lib/member-directory';
import type { Chore, ShoppingListItem, User } from '@/lib/types';
import type { MaintenanceTarget, QuickAddList, QuickAddMember, QuickAddRepeat, QuickAddRoom } from '@/lib/dashboard/quick-add';
import {
  quickCreateId, quickMaintenanceLog, quickMaintenanceNext, quickMaintenanceValues, recurrenceFromRepeat, repeatingChoreTemplate, type QuickMaintenanceRequest, type QuickMaintenanceValues,
} from '@/lib/dashboard/quick-add-writes';
import { saveMaintenanceLog, undoMaintenanceLog } from '@/app/maintenance/actions';
import { undoQuickAddChore, undoQuickAddItems } from '@/app/command/actions';
import { chunkItemUndos, type ItemUndo, type MaintenanceLogUndo } from '@/lib/dashboard/quick-add-undo';
import { callMaintenanceAction, newOpId } from '@/components/maintenance/maintenance-action-client';
import { householdToday } from '@/lib/household-zone';

export async function addShoppingItems(
  householdId: string,
  list: QuickAddList,
  items: QuickAddEntry[],
  onLateError: (error: unknown) => void,
): Promise<ShoppingAddOutcome & { settled: Promise<LateShoppingSettlement>; undo: ItemUndo[]; undoNames: string[]; mergedNames: string[] }> {
  const categoriesSnapshot = await getDocOfflineAware(doc(db, 'households', householdId, 'shopping-lists', list.id, 'config', 'categories')).catch(() => null);
  const categories = (categoriesSnapshot?.exists() ? normalizeStoredCategories(categoriesSnapshot.data()) : null) ?? DEFAULT_SHOPPING_CATEGORIES;
  const itemsRef = collection(db, 'households', householdId, 'shopping-lists', list.id, 'items');
  // The list's items give merge targets (needed ones, merged online only) and
  // remembered categories; offline they come from the cache.
  const knownItems = (await getDocsOfflineAware(itemsRef).catch(() => null))
    ?.docs.map((entry) => ({ id: entry.id, ...(entry.data() as Omit<ShoppingListItem, 'id'>) })) ?? [];
  // The Shopping list's own save path: saved at once with a remembered or local
  // category, one batched AI call afterwards, each write classified honestly.
  const { outcomes } = await addItemsToList({
    householdId,
    listId: list.id,
    uid: auth.currentUser?.uid,
    entries: items,
    categories,
    knownItems,
    // Late AI answers only while the same household is signed in (the palette has no open list).
    active: () => ({ householdId: auth.currentUser ? householdId : null, listId: list.id }),
    onLateError: (_name, error) => onLateError(error),
  });
  // Each save state is kept: only `saved` and `stored-locally` are confirmed;
  // `sending` and `uncertain` stay unconfirmed until `settled` says how they ended.
  const outcome = shoppingAddOutcome(items, outcomes);
  // A late confirmation carries where it was saved (`saveTarget`), so it gets Undo too (QA-9).
  const settled = Promise.all(outcomes.map(async (entryOutcome, index) => {
    if (entryOutcome.state !== 'sending' && entryOutcome.state !== 'uncertain') return null;
    if ((await entryOutcome.settled) === 'failed') return { failed: items[index] };
    const target = await (entryOutcome.saveTarget ?? Promise.resolve(null));
    return target ? { undo: { ...target, quantity: entryOutcome.entry.quantity }, mergedName: target.merged ? entryOutcome.name : null } : {};
  })).then((late): LateShoppingSettlement => ({
    failed: late.flatMap((entry) => (entry && 'failed' in entry && entry.failed ? [entry.failed] : [])),
    undo: late.flatMap((entry) => (entry && 'undo' in entry && entry.undo ? [entry.undo] : [])),
    mergedNames: late.flatMap((entry) => (entry && 'mergedName' in entry && entry.mergedName ? [entry.mergedName] : [])),
  }));
  // Only entries the server confirmed can be taken back (QA-9); queued ones cannot.
  const confirmed = outcomes.filter((entry) => entry.state === 'saved' && entry.itemId);
  const undo = confirmed.map((entry) => ({ itemId: entry.itemId as string, merged: entry.merged, quantity: entry.entry.quantity, ...(entry.merged ? { editStamp: entry.editStamp ?? null } : {}) }));
  // "Already on the list" (QA-9): entries merged into a still-needed item.
  const mergedNames = confirmed.filter((entry) => entry.merged).map((entry) => entry.name);
  // Who the Undo takes back when the save also holds entries only stored on this device.
  const undoNames = confirmed.map((entry) => entry.name);
  return { ...outcome, settled, undo, undoNames, mergedNames };
}

/** How unconfirmed entries ended: the late failures, and Undo for the late confirmations. */
export type LateShoppingSettlement = { failed: QuickAddEntry[]; undo: ItemUndo[]; mergedNames: string[] };

/**
 * Takes back a quick-add shopping save through the server (QA-9), in batches of
 * the server's per-request cap, so a save split into more entries is undone whole.
 */
export async function undoShoppingAdd(householdId: string, listId: string, items: ItemUndo[]) {
  const user = auth.currentUser;
  if (!user) throw new Error('Your sign-in could not be verified. Sign in again.');
  const idToken = await user.getIdToken();
  let undone = 0;
  let kept = 0;
  for (const chunk of chunkItemUndos(items)) {
    const result = await undoQuickAddItems({ idToken, householdId, listId, items: chunk });
    if (!result.ok) {
      // A batch that failed after earlier ones were undone says so, rather than hiding them.
      if (undone + kept > 0) throw new Error(`${result.message} Some of them were already undone.`);
      throw new Error(result.message);
    }
    undone += result.undone;
    kept += result.kept;
  }
  return { undone, kept };
}

/** Takes back a quick-add one-time chore through the server (QA-9). */
export async function undoOneTimeChore(householdId: string, choreId: string) {
  const user = auth.currentUser;
  if (!user) throw new Error('Your sign-in could not be verified. Sign in again.');
  const result = await undoQuickAddChore({ idToken: await user.getIdToken(), householdId, choreId });
  if (!result.ok) throw new Error(result.message);
  return result;
}

/**
 * Takes back a quick-add maintenance log the server saved, by its op id (Maintenance's
 * own Undo, MA-8). Returns the server's answer: a refusal (`changed`, `has_attachments`,
 * `expired`) is a normal answer that the caller reports (`maintenanceUndoToast`).
 */
export async function undoQuickMaintenance(householdId: string, opId: string): Promise<MaintenanceLogUndo> {
  const outcome = await callMaintenanceAction(householdId, (context) => undoMaintenanceLog({ ...context, opId }));
  if (outcome.kind !== 'ok') throw new Error(outcome.kind === 'failed' ? outcome.message : 'Could not reach the server to undo it. Try again.');
  return outcome.data;
}

// Feedings go through the Pets module's shared feed operation, so quick-add
// entries carry the same shape (including who logged them) and the same
// duplicate-feed check as the one-tap button and the full form.
export async function logFeeding({
  householdId,
  petId,
  amount,
  unit,
  viewer,
  timeZone,
  opId,
  confirm = null,
  portionFromSlot = false,
  food: namedFood = null,
  onLateError,
}: {
  householdId: string;
  petId: string;
  /** The food the sentence named ("wet"); null reuses the latest feeding's (QA-4). */
  food?: FoodType | null;
  amount: number;
  unit: PortionUnit;
  viewer: User;
  timeZone?: string | null;
  /** One id per previewed feeding (`newFeedOpId`), reused when Confirm is pressed again (PE-23h). */
  opId: string;
  /** The answer to "Feed again?", bound to the state it was asked for (`feedConfirmOf`, PE-23g). */
  confirm?: FeedConfirm | null;
  /** No amount was typed: log the portion of the meal slot the feed is for (PE-22d). */
  portionFromSlot?: boolean;
  onLateError: (error: unknown) => void;
}): Promise<FeedPetResult> {
  // Same fields as the Pets one-tap feed: the planned or given portion, the food
  // type of the pet's latest feeding, and no comment.
  const history = await feedingHistory(householdId, petId, timeZone);
  const food = namedFood ?? history.food;
  const known = history.known;
  return feedPet({
    householdId,
    petId,
    portion: { amount, unit },
    portionFromSlot,
    food,
    opId,
    confirm,
    timeZone,
    known,
    user: { uid: viewer.uid, name: loggerName(viewer) },
    onLateError,
  });
}

/**
 * What a quick feeding reuses from the pet's history: the food type of its latest
 * feeding and, from the newest 20 per date shape as the pet cards read them,
 * today's count (household day) for the complete-day check when the state lags
 * behind. Shared by the typed quick add and the palette's Feeding mode buttons.
 */
export async function feedingHistory(householdId: string, petId: string, timeZone?: string | null) {
  const latest = await latestFeedings(householdId, petId);
  return { food: foodTypeFromLatest(latest), known: knownFromLogs(latest.flat(), new Date(), timeZone), logs: latest.flat() as FeedingEntry[] };
}

/**
 * "Last fed 10 min ago by Sam (wet)" for the quick-add preview before saving
 * (PE-23e, QA-17), from the same newest feedings the save reads. The save still
 * runs the authoritative check in its transaction.
 */
export async function feedingPreviewLine(householdId: string, petId: string, timeZone?: string | null, profile?: QuickAddPet['profile']): Promise<string> {
  // Both date-shape reads are required: a failed one makes the line "Last feeding unavailable" (lastFedPreview).
  const reads = await latestFeedingReads(householdId, petId);
  const now = new Date();
  const line = lastFedPreview(reads, now, timeZone);
  // With meal slots, the same status as the card first ("Dinner due 6:00 pm · Last fed …", PE-22h), only from complete reads.
  const complete = reads.every((read) => read.status === 'fulfilled');
  const meal = complete ? mealLineOf(profile, reads.flatMap((read) => (read.status === 'fulfilled' ? read.value : [])) as FeedingEntry[], now, timeZone) : null;
  return meal ? `${meal} · ${line}` : line;
}

/**
 * The card's meal-slot status for a pet with confirmed slots ("Dinner due 6:00 pm;
 * logs dinner · 0.5 cans"), from the logs a quick feed reads; null without slots.
 */
export function mealLineOf(profile: QuickAddPet['profile'] | undefined, logs: FeedingEntry[], now: Date, timeZone?: string | null): string | null {
  if (!profile) return null;
  const meal = mealStatus(profile, logs, now, timeZone);
  if (meal.kind !== 'slots') return null;
  const target = feedTarget(meal);
  return target.slotName ? `${mealHeadline(meal)}; logs ${target.label}` : mealHeadline(meal);
}

/** Lowest Timestamp, so the Timestamp-shape query matches every Timestamp date. */
const MIN_TIMESTAMP = Timestamp.fromMillis(-62135596800000);

/**
 * The newest 20 feedings in each date shape (Timestamps and older ISO strings, which
 * Firestore orders separately) with offline-aware reads: the food type to reuse
 * (`foodTypeFromLatest`: `knownFoodType` of the latest, Dry without readable
 * history, as Pets picks it) and the last-fed fallback for a pet without a
 * feeding-state document.
 */
async function latestFeedingReads(householdId: string, petId: string): Promise<PromiseSettledResult<(RawDoc & { date: unknown })[]>[]> {
  const logs = petLogsCollection(householdId, petId, 'feeding-logs');
  const latest = (floor: unknown) => getDocsOfflineAware(query(logs, where('date', '>=', floor), orderBy('date', 'desc'), limit(20)))
    .then((snapshot) => snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }) as RawDoc & { date: unknown }));
  return Promise.allSettled([latest(MIN_TIMESTAMP), latest('')]);
}

/**
 * The same reads for saving a quick feeding: a failed read is left out (the food
 * type falls back to Dry and the transaction runs the authoritative check), but
 * the preview above never shows such a partial result as the last feeding.
 */
async function latestFeedings(householdId: string, petId: string): Promise<(RawDoc & { date: unknown })[][]> {
  const reads = await latestFeedingReads(householdId, petId);
  return reads.map((read) => (read.status === 'fulfilled' ? read.value : []));
}

export async function createOneTimeChore({
  householdId,
  viewer,
  task,
  dueDate,
  assignee,
  room = null,
  onLateError,
}: {
  householdId: string;
  viewer: User;
  task: string;
  dueDate: string;
  assignee: QuickAddMember;
  room?: QuickAddRoom | null;
  onLateError: (error: unknown) => void;
}): Promise<{ choreId: string; status: 'saved' | 'queued' }> {
  const choreRef = doc(collection(db, 'households', householdId, 'chores'));
  const batch = writeBatch(db);
  const chore: Omit<Chore, 'id'> = {
    task,
    notes: '',
    ...assigneeFields(assignee),
    assignedToDisplayName: publicDisplayName(assignee.name),
    dueDate: new Date(`${dueDate}T12:00:00`).toISOString(),
    originalDueDate: dueDate,
    roomIds: room && room.id !== 'general' ? [room.id] : [],
    isCompleted: false,
    completedSubTasks: [],
    sourceType: 'temporary',
    // CH-20: a one-time chore you add for yourself earns no points.
    createdByUid: viewer.uid,
  };
  batch.set(choreRef, chore);
  // No "new chore" notification for a chore you give yourself.
  if (assignee.uid !== viewer.uid) {
    // Keyed by uid: notification state keys are readable by every member.
    const stateKey = `assigned|${dueDate}|${assignee.uid}`;
    const notificationId = getDeterministicNotificationId({ sourceType: 'chore-assignment', sourceId: choreRef.id, stateKey });
    batch.set(doc(db, 'households', householdId, 'notifications', notificationId), buildNotificationDocument({
      householdId,
      category: 'chores',
      title: 'New chore assigned',
      message: `You have a new chore: ${task}. Due ${format(new Date(`${dueDate}T12:00:00`), 'MMM d, yyyy')}.`,
      deepLink: '/chores',
      sourceType: 'chore-assignment',
      sourceId: choreRef.id,
      stateKey,
      targetUser: { uid: assignee.uid },
      createdBy: { uid: viewer.uid },
    }));
  }
  // Like the other quick-add writes: offline, the batch stays queued (it syncs on
  // reconnect) instead of waiting for a server acknowledgement that cannot come.
  const status = await awaitWriteUnlessOffline(batch.commit(), onLateError);
  return { choreId: choreRef.id, status };
}

/**
 * A repeating chore, as the Chores "Add Chore" dialog creates one with Repeats on:
 * one `chore-templates` document (unique id from the task, as Chores picks it) and,
 * for someone else, a "new repeating chore" notification. Then the household's
 * upkeep runs (as when the Chores page loads), so the first instance appears now
 * rather than at the next hourly run. Online only for the upkeep; the template
 * itself queues offline.
 */
export async function createRepeatingChore({
  householdId,
  viewer,
  task,
  repeat,
  firstDay,
  assignee,
  room,
  onLateError,
}: {
  householdId: string;
  viewer: User;
  task: string;
  repeat: QuickAddRepeat;
  /** yyyy-MM-dd of the first occurrence (biweekly anchor). */
  firstDay: string;
  assignee: QuickAddMember;
  room: QuickAddRoom | null;
  onLateError: (error: unknown) => void;
}): Promise<{ templateId: string; status: 'saved' | 'queued' }> {
  const templates = collection(db, 'households', householdId, 'chore-templates');
  // Always a new document: a readable slug plus a Firestore auto-id. Picking a free
  // readable id would need the full template list, which offline (or from cache)
  // may be incomplete, so a queued write could overwrite a template on reconnect.
  const templateId = quickCreateId(task, doc(templates).id, 'chore');
  const template = repeatingChoreTemplate({
    task,
    roomId: room?.id ?? null,
    recurrence: recurrenceFromRepeat(repeat, firstDay),
    assignee,
    // CH-24: the creator manages it (edit, stop, delete) like a chore added in Chores.
    creatorUid: viewer.uid,
  });
  const status = await awaitWriteUnlessOffline(setDoc(doc(templates, templateId), template), onLateError);

  if (assignee.uid !== viewer.uid) {
    // As in Chores: the notification is best effort and never undoes the chore.
    // A fixed ID (NO-11): a retried write can never add a second notification.
    void awaitWriteUnlessOffline(setDoc(doc(db, 'households', householdId, 'notifications', assignmentNotificationId(templateId, assignee.uid)), buildNotificationDocument({
      householdId,
      category: 'chores',
      title: 'New chore assigned',
      message: `You have a new repeating chore: ${task}.`,
      deepLink: '/chores',
      sourceType: 'chore-assignment',
      sourceId: templateId,
      targetUser: { uid: assignee.uid },
      createdBy: { uid: viewer.uid },
    })), onLateError).catch((error) => console.warn('Chore saved, but the notification failed:', error instanceof Error ? error.message : String(error)));
  }

  const user = auth.currentUser;
  if (status === 'saved' && user) {
    void user.getIdToken()
      .then((idToken) => syncHouseholdUpkeep({ idToken, householdId }))
      .catch((error) => console.warn('Household upkeep could not run.', error instanceof Error ? error.message : String(error)));
  }
  return { templateId, status };
}

export type QuickMaintenanceOutcome =
  /** The server saved it (or had saved it: a replay of the same op id). */
  | {
    status: 'saved'; logId: string; values: QuickMaintenanceValues;
    /** Present when the server saved it: its Undo (QA-9), offered only for what is left of the server's window (`undoMs`). */
    opId?: string; undoMs?: number;
  }
  /** Offline before sending: the client write is queued and syncs on reconnect. */
  | { status: 'queued'; logId: string; values: QuickMaintenanceValues }
  /** No answer in time: it may have been saved. Confirm resends `request` (same op id). */
  | { status: 'no_answer'; request: QuickMaintenanceRequest }
  /** Offline after an unanswered try: nothing is queued, so it can never be saved twice. */
  | { status: 'needs_connection'; request: QuickMaintenanceRequest }
  /** A definite refusal from the server, in its own words. */
  | { status: 'failed'; message: string };

/**
 * A maintenance log from the palette, through the same server operation as the Maintenance
 * "Add log" form (`saveMaintenanceLog`, MA-6c/MA-20): `doneByUid`/`doneByName` from the
 * verified caller, a vehicle reading raising `currentMileage` by the max rule for members
 * with `maintenance.edit`, and exactly once per op id. `held` is the request of an earlier
 * unanswered try of the same preview: it is resent as is. Offline before sending (and with
 * nothing held), the log is written with the client SDK and queued, as before; that log has
 * no `doneBy` and does not raise the odometer.
 */
export async function logMaintenance({
  householdId,
  title,
  mileage,
  target,
  timeZone,
  held = null,
  onLateError,
}: {
  householdId: string;
  title: string;
  mileage: number | null;
  target: MaintenanceTarget | null;
  timeZone?: string | null;
  held?: QuickMaintenanceRequest | null;
  onLateError: (error: unknown) => void;
}): Promise<QuickMaintenanceOutcome> {
  const date = householdToday(timeZone);
  const request: QuickMaintenanceRequest = held ?? { opId: newOpId(), values: quickMaintenanceValues({ title, date, mileage, target }) };
  const outcome = await callMaintenanceAction(householdId, (context) => saveMaintenanceLog({ ...context, save: { opId: request.opId, values: request.values } }));
  const next = quickMaintenanceNext(outcome.kind, held !== null);
  // The values actually sent (a resent request keeps the target it was first confirmed with).
  if (next === 'saved' && outcome.kind === 'ok') return { status: 'saved', logId: outcome.data.id, values: request.values, opId: request.opId, undoMs: outcome.data.undoMs };
  if (next === 'failed' && outcome.kind === 'failed') return { status: 'failed', message: outcome.message };
  if (next === 'hold') return { status: 'no_answer', request };
  if (next === 'needs_connection') return { status: 'needs_connection', request };

  const logs = collection(db, 'households', householdId, 'maintenance');
  // Always a new document (see createRepeatingChore): never overwrites a log.
  const logId = quickCreateId(title, doc(logs).id, 'log');
  const data = quickMaintenanceLog({ householdId, title, date, mileage, target, nowIso: new Date().toISOString() });
  const status = await awaitWriteUnlessOffline(setDoc(doc(logs, logId), data), onLateError);
  return { status, logId, values: request.values };
}
