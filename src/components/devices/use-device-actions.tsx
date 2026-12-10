'use client';

// The tablet's path to the server's device actions (docs/modules/devices/README.md,
// "Device actions"; design 10.3, 11, R1). For a capability the tablet can send:
// - the opId is made before the first attempt and reused by every retry (the server's op
//   ledger replays it);
// - every action has one Undo journal entry moving through one state machine
//   (src/lib/devices/undo-journal.ts): written before the first attempt, moved by the live
//   answer, by sync and by Undo, so a reload brings the Undo toast back for the time left;
// - offline (or with no answer), a face-level queueable action waits in the durable queue
//   and syncs later through the same server action, with the original person and intent;
//   a sent action with no answer that can't wait keeps its opId and its Undo;
// - Undo is always sent to the server by opId, except for a queue entry that never left
//   the tablet, which is removed together with its Undo.

import { useCallback, useEffect, useRef } from 'react';
import { resumedUndo } from '@/lib/devices/tablet-toasts';
import { ToastAction } from '@/components/ui/toast';
import { toast } from '@/hooks/use-toast';
import { requiredLevel, type DeviceCapability, type DeviceRefusal, type PointsPinPolicy } from '@/lib/devices/action-policy';
import { choreAnswerMeaning, confirmCheckOf, intentFields, queuedFollowUp, queuedSendResult, UNDO_CAPABILITY_OF, type ConfirmCheck } from '@/lib/devices/device-action-answers';
import { createRevertRegistry, performAction, QUEUE_REFUSAL_COPY, queueRefusal, runUndo, undoReoffer } from '@/lib/devices/undo-flow';
import { deviceStore } from '@/lib/devices/device-store';
import { versionSkewDetected } from '@/lib/shell/version-skew';
import {
  createQueuedAction,
  dropNotice,
  enqueue,
  queueAllowed,
  removeIfNeverSent,
  syncQueue,
  withSendFields,
  type QueuedDeviceAction,
  type SendResult,
} from '@/lib/devices/offline-queue';
import {
  journalTransition,
  recordAttempt,
  restoreJournal,
  stepJournal,
  undoOffer,
  undoToastGroup,
  undoRefusalEvent,
  type JournalEvent,
  type UndoJournalEntry,
} from '@/lib/devices/undo-journal';
import type { RosterPerson } from '@/lib/devices/roster';
import {
  completeChoreFromTabletAction,
  takeChoreFromTabletAction,
  tickChoreStepFromTabletAction,
  createChoreFromTabletAction,
  undoCreateChoreFromTabletAction,
  undoChoreCompletionFromTabletAction,
  undoTakeChoreFromTabletAction,
  undoTickChoreStepFromTabletAction,
} from '@/app/chores/device-actions';
import {
  addCareFromTabletAction,
  addNoteFromTabletAction,
  addWeightFromTabletAction,
  correctFeedTimeFromTabletAction,
  createPetFromTabletAction,
  deleteLogFromTabletAction,
  deleteNoteFromTabletAction,
  deletePetFromTabletAction,
  editNoteFromTabletAction,
  editPetProfileFromTabletAction,
  feedPetFromTabletAction,
  giveDoseFromTabletAction,
  saveCourseFromTabletAction,
  saveMealPlanFromTabletAction,
  setCourseFinishedFromTabletAction,
  setNotePinnedFromTabletAction,
  undoCareFromTabletAction,
  undoDoseFromTabletAction,
  undoFeedFromTabletAction,
  undoNoteFromTabletAction,
  undoWeightFromTabletAction,
  type DoseIntent,
  type FeedIntent,
} from '@/app/pets/device-actions';
import {
  completeFromTabletAction,
  deleteLogFromTabletAction as deleteMaintenanceLogFromTabletAction,
  deleteRecordFromTabletAction,
  editSchedulesFromTabletAction,
  logFromTabletAction,
  snoozeFromTabletAction,
  undoCompleteFromTabletAction,
  undoLogFromTabletAction,
  undoSnoozeFromTabletAction,
} from '@/app/maintenance/device-actions';
import {
  addOneToBatchFromTabletAction,
  addShoppingItemsFromTabletAction,
  deletePantryBatchesFromTabletAction,
  discardPantryFromTabletAction,
  editPantryBatchFromTabletAction,
  movePantryBatchesFromTabletAction,
  outOfPantryFromTabletAction,
  undoPantryDiscardFromTabletAction,
  undoPantryOutOfFromTabletAction,
  takeOneFromBatchFromTabletAction,
  putInPantryFromTabletAction,
  restockPantryItemFromTabletAction,
  tickShoppingItemFromTabletAction,
  undoPantryRestockFromTabletAction,
  undoPantryTakeFromTabletAction,
  takePantryItemFromTabletAction,
  undoShoppingAddFromTabletAction,
  undoShoppingTickFromTabletAction,
  untickShoppingItemFromTabletAction,
  undoShoppingUntickFromTabletAction,
  editShoppingItemFromTabletAction,
  undoShoppingEditFromTabletAction,
  removeShoppingItemFromTabletAction,
  undoShoppingRemoveFromTabletAction,
  putAwayFromTabletAction,
  undoPutAwayFromTabletAction,
  updateLibraryProductFromTabletAction,
} from '@/app/shopping/device-actions';
import { postHouseMessageFromTabletAction } from '@/app/household/house-message-device-actions';
import type { CardPutInput, LibraryCorrection } from '@/lib/scanner/card-intents';
import type { TripChoice } from '@/lib/shopping/trip-plan';
import type { TabletActor } from './tablet-context';

type Answer = { ok: true; data: unknown } | { ok: false; code: DeviceRefusal; retryAfterSec?: number };
type Base = { idToken: string; householdId: string; actorUid: string; pinSessionId?: string; opId: string; queued?: { createdAt: string; generation: number } };

/** The server action for each capability the tablet can send (F4a: chores). */
const SENDERS: Partial<Record<DeviceCapability, (base: Base, intent: Readonly<Record<string, unknown>>) => Promise<Answer>>> = {
  'chores.complete': (base, intent) => completeChoreFromTabletAction({ ...base, choreId: String(intent.choreId ?? '') }),
  'chores.complete.undo': (base) => undoChoreCompletionFromTabletAction(base),
  'chores.take': (base, intent) => takeChoreFromTabletAction({ ...base, choreId: String(intent.choreId ?? '') }),
  'chores.take.undo': (base) => undoTakeChoreFromTabletAction(base),
  // CH3-1: one step of a chore (the last open step is sent as chores.complete instead).
  'chores.steps.tick': (base, intent) => tickChoreStepFromTabletAction({ ...base, choreId: String(intent.choreId ?? ''), step: String(intent.step ?? ''), done: intent.done === true }),
  'chores.steps.tick.undo': (base) => undoTickChoreStepFromTabletAction(base),
  // CH3-7: one one-time chore (name, room, day, assignee; nothing else is sent).
  'chores.create': (base, intent) => createChoreFromTabletAction({ ...base, chore: intent.chore as Parameters<typeof createChoreFromTabletAction>[0]['chore'] }),
  'chores.create.undo': (base) => undoCreateChoreFromTabletAction(base),
  // Pets (F4b-1): every feeding entry point on a tablet (Feed, hold, quick add, dashboard Fed,
  // the detailed form) and care entries; the server picks a backdated feed's capability.
  'pets.feed': (base, intent) => feedPetFromTabletAction({ ...(intentFields(intent) as unknown as FeedIntent), ...base }),
  'pets.feed.backdated': (base, intent) => feedPetFromTabletAction({ ...(intentFields(intent) as unknown as FeedIntent), ...base }),
  'pets.feed.backdated.old': (base, intent) => feedPetFromTabletAction({ ...(intentFields(intent) as unknown as FeedIntent), ...base }),
  'pets.feed.undo': (base) => undoFeedFromTabletAction(base),
  'pets.care.add': (base, intent) => addCareFromTabletAction({ ...base, petId: String(intent.petId ?? ''), activity: String(intent.activity ?? ''), notes: typeof intent.notes === 'string' ? intent.notes : '' }),
  'pets.care.undo': (base) => undoCareFromTabletAction(base),
  // Pets (F4b-2): Give dose (the server picks a dose given more than 12 hours ago as .old),
  // behaviour notes and weights with their Undo, and the PIN-level actions. The intent is
  // passed as the tablet made it; the server validates every field.
  'pets.dose.give': (base, intent) => giveDoseFromTabletAction({ ...(intentFields(intent) as unknown as DoseIntent), ...base }),
  'pets.dose.give.old': (base, intent) => giveDoseFromTabletAction({ ...(intentFields(intent) as unknown as DoseIntent), ...base }),
  'pets.dose.undo': (base) => undoDoseFromTabletAction(base),
  'pets.note.add': (base, intent) => addNoteFromTabletAction({ ...(intentFields(intent) as unknown as { petId: string; text: string; tag?: string; day?: string }), ...base }),
  'pets.note.undo': (base) => undoNoteFromTabletAction(base),
  'pets.weight.add': (base, intent) => addWeightFromTabletAction({ ...(intentFields(intent) as unknown as { petId: string; value: number; unit: string; day?: string }), ...base }),
  'pets.weight.undo': (base) => undoWeightFromTabletAction(base),
  'pets.note.pin': (base, intent) => setNotePinnedFromTabletAction({ ...base, petId: String(intent.petId ?? ''), noteId: String(intent.noteId ?? ''), pinned: true }),
  'pets.note.unpin': (base, intent) => setNotePinnedFromTabletAction({ ...base, petId: String(intent.petId ?? ''), noteId: String(intent.noteId ?? ''), pinned: false }),
  'pets.note.editPinned': (base, intent) => editNoteFromTabletAction({ ...(intentFields(intent) as unknown as Parameters<typeof editNoteFromTabletAction>[0]), ...base }),
  'pets.note.delete': (base, intent) => deleteNoteFromTabletAction({ ...base, petId: String(intent.petId ?? ''), noteId: String(intent.noteId ?? '') }),
  'pets.log.delete': (base, intent) => deleteLogFromTabletAction({ ...base, petId: String(intent.petId ?? ''), kind: String(intent.kind ?? ''), logId: String(intent.logId ?? '') }),
  'pets.log.correctTime': (base, intent) => correctFeedTimeFromTabletAction({ ...base, petId: String(intent.petId ?? ''), logId: String(intent.logId ?? ''), date: String(intent.date ?? '') }),
  'pets.course.finish': (base, intent) => setCourseFinishedFromTabletAction({ ...base, petId: String(intent.petId ?? ''), courseId: String(intent.courseId ?? ''), finished: true }),
  'pets.course.resume': (base, intent) => setCourseFinishedFromTabletAction({ ...base, petId: String(intent.petId ?? ''), courseId: String(intent.courseId ?? ''), finished: false }),
  'pets.course.edit': (base, intent) => saveCourseFromTabletAction({ ...(intentFields(intent) as unknown as Parameters<typeof saveCourseFromTabletAction>[0]), ...base, legacyKey: null }),
  'pets.medication.confirmLegacy': (base, intent) => saveCourseFromTabletAction({ ...(intentFields(intent) as unknown as Parameters<typeof saveCourseFromTabletAction>[0]), ...base }),
  'pets.slots.edit': (base, intent) => saveMealPlanFromTabletAction({ ...base, petId: String(intent.petId ?? ''), rows: Array.isArray(intent.rows) ? intent.rows : [] }),
  'pets.profile.edit': (base, intent) => editPetProfileFromTabletAction({ ...(intentFields(intent) as unknown as Parameters<typeof editPetProfileFromTabletAction>[0]), ...base }),
  'pets.pet.delete': (base, intent) => deletePetFromTabletAction({ ...base, petId: String(intent.petId ?? '') }),
  // PE3-8: Add pet (the photo after it is its own call: the tablet's `execute`, as product photos).
  'pets.pet.create': (base, intent) => createPetFromTabletAction({ ...base, petId: String(intent.petId ?? ''), values: (intent.values ?? {}) as Record<string, unknown> }),
  // Maintenance (M8b): Done, Log service and Snooze with their Undo (face), the schedule edit and
  // the deletes (PIN). An Undo that changed nothing (files on the log, completed again since) is a
  // refusal here, so the tablet never says "Undone." for it.
  'maintenance.complete': (base, intent) => completeFromTabletAction({ ...(intentFields(intent) as unknown as Parameters<typeof completeFromTabletAction>[0]), ...base }),
  'maintenance.complete.undo': (base) => undoCompleteFromTabletAction(base).then(maintenanceUndoAnswer),
  'maintenance.log': (base, intent) => logFromTabletAction({ ...base, values: (intent.values ?? {}) as Parameters<typeof logFromTabletAction>[0]['values'] }),
  'maintenance.log.undo': (base) => undoLogFromTabletAction(base).then(maintenanceUndoAnswer),
  'maintenance.snooze': (base, intent) => snoozeFromTabletAction({ ...(intentFields(intent) as unknown as Parameters<typeof snoozeFromTabletAction>[0]), ...base }),
  'maintenance.snooze.undo': (base) => undoSnoozeFromTabletAction(base).then(maintenanceUndoAnswer),
  'maintenance.editSchedules': (base, intent) => editSchedulesFromTabletAction({ ...(intentFields(intent) as unknown as Parameters<typeof editSchedulesFromTabletAction>[0]), ...base }),
  'maintenance.log.delete': (base, intent) => deleteMaintenanceLogFromTabletAction({ ...base, logId: String(intent.logId ?? '') }),
  'maintenance.record.delete': (base, intent) => deleteRecordFromTabletAction({ ...base, targetType: intent.targetType === 'vehicle' ? 'vehicle' : 'home_asset', targetId: String(intent.targetId ?? '') }),
  // Shopping: the kitchen view's quick add and rows, and the dashboard's Shopping tile (tick).
  // An Undo that finds the item changed since is refused `changed_since` by the server.
  // The scan card's Add to list (SH3-22) is a shopping add with the barcode, photo, aisle and
  // "Remember this barcode" (cardListIntent's fields); the quick add sends none of them.
  'shopping.add': (base, intent) => addShoppingItemsFromTabletAction({
    ...base,
    listId: String(intent.listId ?? ''),
    entries: Array.isArray(intent.entries) ? intent.entries as Array<{ name: string; quantity: number }> : [],
    ...(typeof intent.barcode === 'string' ? { barcode: intent.barcode } : {}),
    ...(typeof intent.imageUrl === 'string' ? { imageUrl: intent.imageUrl } : {}),
    ...(typeof intent.selectedCategory === 'string' ? { selectedCategory: intent.selectedCategory } : {}),
    ...(intent.remember && typeof intent.remember === 'object' ? { remember: intent.remember as NonNullable<CardPutInput['remember']> } : {}),
    // SH3-24: the kitchen quick add asks for AI aisles; the server ignores it on a queued replay.
    ...(intent.sortWithAi === true ? { sortWithAi: true as const } : {}),
  }),
  'shopping.add.undo': (base) => undoShoppingAddFromTabletAction(base),
  'shopping.tick': (base, intent) => tickShoppingItemFromTabletAction({ ...base, listId: String(intent.listId ?? ''), itemId: String(intent.itemId ?? '') }),
  'shopping.tick.undo': (base) => undoShoppingTickFromTabletAction(base),
  // The cart and the item sheet (SH3-7, SH3-8): the item sheet sends only the fields it changed;
  // Put away sends the dialog's choices with the opId as the trip id.
  'shopping.untick': (base, intent) => untickShoppingItemFromTabletAction({ ...base, listId: String(intent.listId ?? ''), itemId: String(intent.itemId ?? '') }),
  'shopping.untick.undo': (base) => undoShoppingUntickFromTabletAction(base),
  'shopping.editItem': (base, intent) => editShoppingItemFromTabletAction({
    ...base,
    listId: String(intent.listId ?? ''),
    itemId: String(intent.itemId ?? ''),
    ...(typeof intent.name === 'string' ? { name: intent.name } : {}),
    ...(typeof intent.quantity === 'number' ? { quantity: intent.quantity } : {}),
    ...(typeof intent.category === 'string' ? { category: intent.category } : {}),
  }),
  'shopping.editItem.undo': (base) => undoShoppingEditFromTabletAction(base),
  'shopping.remove': (base, intent) => removeShoppingItemFromTabletAction({ ...base, listId: String(intent.listId ?? ''), itemId: String(intent.itemId ?? '') }),
  'shopping.remove.undo': (base) => undoShoppingRemoveFromTabletAction(base),
  'shopping.putAway': (base, intent) => putAwayFromTabletAction({
    ...base,
    listId: String(intent.listId ?? ''),
    mode: intent.mode === 'putAway' ? 'putAway' : 'putAwayAndClear',
    items: Array.isArray(intent.items) ? intent.items as TripChoice[] : [],
  }),
  'shopping.putAway.undo': (base) => undoPutAwayFromTabletAction(base),
  // OD-9 (b), HO3-5: Message the house (face, owners and admins; no Undo, never queued).
  'house.message': (base, intent) => postHouseMessageFromTabletAction({
    ...base,
    message: String(intent.message ?? ''),
    hours: typeof intent.hours === 'number' ? intent.hours : 0,
    push: intent.push === true,
  }),
  // The pantry from a scan (BL-20): Used up and Restock with their Undo (face). An Undo that
  // finds the batch changed since is refused `changed_since` by the server.
  // The Pantry view and Use soon chips (SH3-1, SH3-9) send the batch on screen (`itemId`) instead of a scan.
  'pantry.useUp': (base, intent) => (typeof intent.itemId === 'string'
    ? takeOneFromBatchFromTabletAction({ ...base, itemId: intent.itemId })
    : takePantryItemFromTabletAction({ ...base, barcode: String(intent.barcode ?? ''), name: String(intent.name ?? '') })),
  'pantry.useUp.undo': (base) => undoPantryTakeFromTabletAction(base),
  // A scan's Restock (one package), or the scan card's Put in pantry (SH3-22, `card: true` with
  // cardPantryIntent's fields), both recorded as pantry.restock with the same Undo.
  'pantry.restock': (base, intent) => (intent.card === true
    ? putInPantryFromTabletAction({ ...(intentFields(intent) as unknown as CardPutInput), ...base })
    : typeof intent.itemId === 'string'
      ? addOneToBatchFromTabletAction({ ...base, itemId: intent.itemId })
      : restockPantryItemFromTabletAction({ ...base, barcode: String(intent.barcode ?? ''), name: String(intent.name ?? '') })),
  // A correction to a saved library product (SH3-22, PIN level), sent by the scan card after its action.
  'library.update': (base, intent) => updateLibraryProductFromTabletAction({ ...(intentFields(intent) as unknown as LibraryCorrection), ...base }),
  'pantry.restock.undo': (base) => undoPantryRestockFromTabletAction(base),
  // Out of this and Log as discarded (face, with Undo); correct, move and delete (PIN, no Undo).
  'pantry.outOf': (base, intent) => outOfPantryFromTabletAction({ ...base, itemIds: stringList(intent.itemIds) }),
  'pantry.outOf.undo': (base) => undoPantryOutOfFromTabletAction(base),
  'pantry.discard': (base, intent) => discardPantryFromTabletAction({ ...base, itemIds: stringList(intent.itemIds) }),
  'pantry.discard.undo': (base) => undoPantryDiscardFromTabletAction(base),
  'pantry.edit': (base, intent) => editPantryBatchFromTabletAction({
    ...base,
    itemId: String(intent.itemId ?? ''),
    ...(typeof intent.name === 'string' ? { name: intent.name } : {}),
    ...(typeof intent.packages === 'number' ? { packages: intent.packages } : {}),
    ...(intent.expiryDate === null || typeof intent.expiryDate === 'string' ? { expiryDate: intent.expiryDate as string | null } : {}),
  }),
  'pantry.move': (base, intent) => movePantryBatchesFromTabletAction({ ...base, itemIds: stringList(intent.itemIds), location: String(intent.location ?? '') }),
  'pantry.delete': (base, intent) => deletePantryBatchesFromTabletAction({ ...base, itemIds: stringList(intent.itemIds) }),
};

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

export const canSend = (capability: DeviceCapability): boolean => Boolean(SENDERS[capability]);

/** A maintenance Undo answered without undoing (`has_attachments`): a refusal, never "Undone.". */
function maintenanceUndoAnswer(answer: Answer): Answer {
  if (!answer.ok) return answer;
  const status = (answer.data as { status?: unknown } | null)?.status;
  return status === 'has_attachments' ? { ok: false, code: 'not_undoable' } : answer;
}

const SYNC_EVERY_MS = 30_000;
const UUID_OP = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A sent action with no answer, which can't wait in the queue: the server may hold it. */
export const UNKNOWN_OUTCOME_COPY = "No answer from HomeHub. It may have been saved; Undo takes it back if it was.";
const QUEUED_COPY = 'Saved on this tablet. It syncs when the connection is back.';
/** EH-2: HomeHub was updated since this page loaded; the tablet reloads when idle and then sends it. */
const SKEW_QUEUED_COPY = 'Saved on this tablet. It syncs once HomeHub finishes updating.';

export type UndoAuthorization = { actorUid: string; capability: DeviceCapability; pinSessionId?: string; forcePin: boolean };

export type DeviceActionRuntime = {
  /**
   * `ok`: applied, or saved on this tablet (`queued`: not applied yet). `uncertain`: sent with
   * no answer; it may have been applied (its Undo is offered). `onReverted` runs if the action
   * is taken back later: its Undo succeeds (also a never-sent queue entry removed locally) or
   * its queued replay is dropped (the dashboard then clears its local "Done").
   */
  perform: (input: {
    capability: DeviceCapability;
    label: string;
    intent: Record<string, unknown>;
    actor: TabletActor;
    who: RosterPerson;
    onReverted?: () => void;
    /** The Undo toast's group (a feed: its pet's, `petFeedToastGroup`), kept in the journal for a reload; default: the shared device-action group. */
    toastGroup?: string;
    /** The form's own opId (one per open form, kept across its retries); default: a new one per press. */
    opId?: string;
    /**
     * "Feed again?" (PE-23g) or "Already given?" (a dose, PE-24k): asked when the server answers that it needs a confirmation;
     * resolves with the answer to send back with the same opId, or null (Cancel: nothing is written).
     */
    confirm?: (check: ConfirmCheck) => Promise<Record<string, unknown> | null>;
  }) => Promise<{ ok: boolean; queued?: boolean; uncertain?: boolean; data?: unknown }>;
};

export function useDeviceActions(deps: {
  householdId: string;
  deviceId: string;
  generation: number;
  pointsPin: PointsPinPolicy;
  idToken: () => Promise<string>;
  /** Shows a refusal (8.5 copy) and runs the revocation flow when needed. */
  refuse: (code: DeviceRefusal, who?: RosterPerson | null, retryAfterSec?: number) => void;
  onRevoked: () => void;
  /**
   * The person for an Undo: the original actor, through the shell's authorization (their PIN
   * pad when the Undo's level needs a PIN, also for an Undo restored after a reload).
   * `pinSessionId` is a session already held; `forcePin` asks again after a PIN refusal.
   */
  authorizeUndo: (input: UndoAuthorization) => Promise<TabletActor | null>;
  /** A person on the live roster (an Undo restored after a reload knows only the uid). */
  personOf: (uid: string) => RosterPerson | null;
}): DeviceActionRuntime {
  const { householdId, deviceId, generation, pointsPin, idToken } = deps;
  // The callbacks below stay stable across renders (the sync and restore effects run once).
  const latest = useRef(deps);
  useEffect(() => { latest.current = deps; });
  const refuse = useCallback((code: DeviceRefusal, who?: RosterPerson | null, retryAfterSec?: number) => latest.current.refuse(code, who, retryAfterSec), []);
  const onRevoked = useCallback(() => latest.current.onRevoked(), []);
  const authorizeUndo = useCallback((input: UndoAuthorization) => latest.current.authorizeUndo(input), []);
  const personOf = useCallback((uid: string) => latest.current.personOf(uid), []);
  const reverts = useRef(createRevertRegistry());
  const session = useRef({ householdId, deviceId, generation });
  useEffect(() => { session.current = { householdId, deviceId, generation }; }, [householdId, deviceId, generation]);
  const stores = useRef<{ queue: ReturnType<typeof deviceStore<QueuedDeviceAction>>; journal: ReturnType<typeof deviceStore<UndoJournalEntry>> } | null>(null);
  const storesOf = useCallback(() => {
    stores.current ??= { queue: deviceStore<QueuedDeviceAction>('queue'), journal: deviceStore<UndoJournalEntry>('undo') };
    return stores.current;
  }, []);

  // --- The journal: stored (best effort) and mirrored in memory, so an Undo works even when
  // storage fails. Every change is one state-machine event.
  const mirror = useRef(new Map<string, UndoJournalEntry>());
  const recordEntry = useCallback(async (entry: UndoJournalEntry) => {
    mirror.current.set(entry.opId, entry);
    await recordAttempt(storesOf().journal, entry);
  }, [storesOf]);
  // The one place an action is reported taken back: a step that moves its entry into `undone`
  // (local removal, a live or queued Undo, or the original found already undone at sync) runs
  // the action's `onReverted`, once. The memory copy decides when it exists (storage may fail).
  const step = useCallback(async (opId: string, event: JournalEvent) => {
    const key = opId.toLowerCase();
    const known = mirror.current.get(key);
    if (known) {
      const { entry: next, reverted } = journalTransition(known, event);
      mirror.current.set(key, next);
      if (reverted) reverts.current.revert(key);
    }
    const stored = await stepJournal(storesOf().journal, key, event, known ? undefined : (id) => reverts.current.revert(id));
    if (!known && stored) mirror.current.set(key, stored);
  }, [storesOf]);
  const currentEntry = useCallback(async (entry: UndoJournalEntry): Promise<UndoJournalEntry> => {
    const key = entry.opId.toLowerCase();
    const known = mirror.current.get(key);
    if (known) return known;
    const stored = await storesOf().journal.get(key).catch(() => undefined);
    return stored ?? entry;
  }, [storesOf]);

  const send = useCallback(async (capability: DeviceCapability, base: Omit<Base, 'idToken' | 'householdId'>, intent: Readonly<Record<string, unknown>>): Promise<Answer> => {
    const sender = SENDERS[capability];
    if (!sender) return { ok: false, code: 'not_on_tablets' };
    return sender({ ...base, idToken: await idToken(), householdId }, intent);
  }, [householdId, idToken]);

  // --- Sync of the durable queue (11.3) -------------------------------------
  const syncing = useRef(false);
  const sync = useCallback(async () => {
    // After version skew (EH-2) nothing is sent from this page: every send would be refused
    // until the page reloads onto the new build, which then sends the queue.
    if (syncing.current || versionSkewDetected() || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
    syncing.current = true;
    try {
      const { queue } = storesOf();
      const report = await syncQueue({
        store: queue,
        session: session.current,
        now: () => Date.now(),
        send: async (entry): Promise<SendResult> => {
          const answer = await send(entry.capability, {
            actorUid: entry.actorUid,
            // An Undo intent is sent by the original action's opId.
            opId: entry.kind === 'undo' && entry.original ? entry.original.opId : entry.opId,
            queued: { createdAt: entry.createdAt, generation: entry.generation },
          }, entry.intent);
          // A replayed Used up that took the last package says so (the scan could not ask "Add to list?" then).
          const followUp = entry.kind === 'action' ? queuedFollowUp(entry.capability, answer) : null;
          if (followUp) toast({ description: followUp });
          // Domain refusals answered "ok" (not due yet, gone, already done by someone) are dropped with a notice.
          return queuedSendResult(entry.capability, answer);
        },
        // The journal follows the queue: sent, confirmed (the server's window starts now), refused, or sent without an answer.
        onSending: (entry) => (entry.kind === 'action' ? step(entry.opId, { type: 'sync-sending', at: Date.now() }) : undefined),
        onResult: (entry, outcome, result) => {
          const at = Date.now();
          if (entry.kind === 'action') {
            if (outcome === 'delete') return step(entry.opId, result.ok ? { type: 'sync-confirmed', at } : { type: 'undone', at });
            if (outcome === 'drop') return step(entry.opId, { type: 'refused', at });
            if (outcome === 'retry') return step(entry.opId, { type: 'sync-retry', at });
            return undefined;
          }
          if (!entry.original) return undefined;
          if (outcome === 'delete') return step(entry.original.opId, { type: 'undone', at });
          if (outcome === 'drop' && !result.ok) return step(entry.original.opId, undoRefusalEvent(result.code, at));
          return undefined;
        },
      });
      if (report.revoked) return onRevoked();
      for (const { entry } of report.dropped) reverts.current.revert(entry.kind === 'action' ? entry.opId : '');
      const notice = dropNotice(report.dropped);
      if (notice) toast({ description: notice });
    } catch {
      // The queue tries again on the next connection or tick.
    } finally {
      syncing.current = false;
    }
  }, [onRevoked, send, step, storesOf]);

  useEffect(() => {
    void sync();
    const id = window.setInterval(() => void sync(), SYNC_EVERY_MS);
    const online = () => void sync();
    window.addEventListener('online', online);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('online', online);
    };
  }, [sync]);

  // --- Undo -------------------------------------------------------------------
  // The toast that offers an Undo (set below once `offerUndo` exists): an Undo that didn't go through is offered again.
  const offerUndoRef = useRef<((entry: UndoJournalEntry, actor: TabletActor, who: RosterPerson | null, message: string, remainingMs: number) => void) | null>(null);
  const undoOf = useCallback(async (shown: UndoJournalEntry, actor: TabletActor, who: RosterPerson | null) => {
    const undoCapability = UNDO_CAPABILITY_OF[shown.capability];
    if (!undoCapability) return;
    const { queue } = storesOf();
    // The entry as it is now (sync may have moved it since the toast appeared).
    const entry = await currentEntry(shown);
    const role = (who ?? personOf(entry.actorUid))?.role ?? null;
    const result = await runUndo(entry, {
      // A PIN-level Undo (points PIN) is never queued: queued sends carry no PIN session.
      queueRefusal: queueRefusal({ queueable: queueAllowed(undoCapability, { pointsPin: latest.current.pointsPin, actorRole: role }), durable: queue.durable }),
      removeIfNeverSent: (opId) => removeIfNeverSent(queue, opId),
      step: (event) => step(entry.opId, event),
      enqueueUndo: async () => {
        await enqueue(queue, createQueuedAction({
          opId: crypto.randomUUID(), kind: 'undo', ...session.current, capability: undoCapability,
          actorUid: entry.actorUid, actorName: who?.name ?? '', intent: {}, original: { opId: entry.opId, queued: entry.viaQueue },
        }, new Date()));
      },
      authorize: (forcePin) => authorizeUndo({ actorUid: entry.actorUid, capability: undoCapability, pinSessionId: forcePin ? undefined : actor.pinSessionId, forcePin }),
      send: (undoActor) => send(undoCapability, { actorUid: undoActor.actorUid, opId: entry.opId, ...(undoActor.pinSessionId ? { pinSessionId: undoActor.pinSessionId } : {}) }, {}),
      online: typeof navigator === 'undefined' || navigator.onLine !== false,
      now: Date.now(),
    });
    // `quiet`: when nothing is left to undo, say nothing (a cancelled PIN pad needs no words).
    const offerAgain = async (message: string, otherwise: 'say' | 'quiet' = 'say') => {
      const now = await currentEntry(entry);
      const again = undoReoffer(now, Date.now());
      if (again) offerUndoRef.current?.(now, actor, who, message, again.remainingMs);
      else if (otherwise === 'say') toast({ description: message });
    };
    switch (result.kind) {
      case 'undone':
      case 'undone-locally':
        // The journal step into `undone` has already run the action's `onReverted`.
        toast({ description: 'Undone.' });
        return;
      case 'queued':
        // Never promises more than the server will do: a late Undo is refused, and the queue then says so.
        toast({ description: "Undo saved on this tablet. It's sent when the connection is back, if it's still in time." });
        return;
      case 'needs-connection':
        // The Undo stays offered for the time left; tapping it again (online) re-runs the PIN flow.
        return offerAgain(QUEUE_REFUSAL_COPY[result.reason]);
      case 'cancelled':
        // The PIN pad was closed, or the retry after a PIN refusal was cancelled: the tap
        // dismissed the toast, so the Undo comes back for the time left in its window.
        return offerAgain(entry.label, 'quiet');
      default:
        refuse(result.code, who, result.retryAfterSec);
        // A passing refusal (an outage) leaves the Undo offered for the time left.
        if ((await currentEntry(entry)).state !== 'expired') await offerAgain(entry.label);
    }
  }, [authorizeUndo, currentEntry, personOf, refuse, send, step, storesOf]);

  // Every Undo toast on screen, by opId, so a return from the background can measure it again (D5).
  const offered = useRef(new Map<string, { dismiss: () => void; entry: UndoJournalEntry; actor: TabletActor; who: RosterPerson | null; message: string }>());
  const offerUndo = useCallback((entry: UndoJournalEntry, actor: TabletActor, who: RosterPerson | null, message: string, remainingMs: number) => {
    offered.current.get(entry.opId)?.dismiss();
    const handle = toast({
      // Per pet for feeds (stored in the journal, so a restored toast keeps it): another pet's
      // feed or a chore never displaces this Undo; same-group actions replace the older one.
      group: undoToastGroup(entry),
      description: message,
      duration: Math.max(1000, remainingMs),
      action: (
        // 48 px on the tablet's coarse pointer (D1).
        <ToastAction altText={`Undo: ${entry.label}`} className="min-h-12 min-w-12 px-4 text-base" onClick={() => { offered.current.delete(entry.opId); handle.dismiss(); void undoOf(entry, actor, who); }} data-testid="tablet-undo">
          Undo
        </ToastAction>
      ),
    });
    offered.current.set(entry.opId, { dismiss: handle.dismiss, entry, actor, who, message });
  }, [undoOf]);

  // Back from the background (or a frozen page resumed): the toast's own timer may have slept
  // past the window, so each offered Undo is measured again from its journal entry (D5).
  useEffect(() => {
    const resume = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      for (const [opId, shown] of [...offered.current]) {
        const current = mirror.current.get(opId.toLowerCase()) ?? shown.entry;
        const decision = resumedUndo(undoOffer(current, Date.now()).remainingMs);
        offered.current.delete(opId);
        shown.dismiss();
        if (decision.kind === 'reoffer') offerUndoRef.current?.(current, shown.actor, shown.who, shown.message, decision.remainingMs);
      }
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, []);
  useEffect(() => { offerUndoRef.current = offerUndo; }, [offerUndo]);

  // After a reload: Undo toasts come back for the time that is left (the server's window decides).
  useEffect(() => {
    let stopped = false;
    void (async () => {
      try {
        // Stored as restored (a send the page lost is now an unknown outcome), then offered for the time left.
        const entries = await restoreJournal(storesOf().journal, Date.now(), session.current);
        if (stopped) return;
        for (const { entry, remainingMs } of entries) {
          mirror.current.set(entry.opId, entry);
          offerUndo(entry, { actorUid: entry.actorUid }, null, entry.label, remainingMs);
        }
      } catch {
        // No journal (storage blocked): nothing to restore.
      }
    })();
    return () => { stopped = true; };
  }, [offerUndo, storesOf]);

  // --- Actions ------------------------------------------------------------------
  const perform = useCallback<DeviceActionRuntime['perform']>(async ({ capability, label, intent: firstIntent, actor, who, onReverted, confirm, toastGroup, opId: formOpId }) => {
    // A "Feed again?" answer is added to the intent, and goes with it into the queue if the send then gets no answer.
    let intent = firstIntent;
    // One opId per open form (its retries replay on the server instead of adding a second record);
    // otherwise one per press.
    const opId = formOpId && UUID_OP.test(formOpId) ? formOpId.toLowerCase() : crypto.randomUUID();
    reverts.current.register(opId, onReverted);
    const { queue } = storesOf();
    const undoCapability = UNDO_CAPABILITY_OF[capability];
    // Saved for later only when it can wait (face level, no PIN) and the queue is durable here.
    const canQueue = !actor.pinSessionId && queueAllowed(capability, { pointsPin, actorRole: who.role });
    const entry = { opId: opId.toLowerCase(), ...session.current, capability, actorUid: actor.actorUid, label, ...(toastGroup ? { toastGroup } : {}) };
    let meaning = { undoable: false, message: label } as ReturnType<typeof choreAnswerMeaning>;
    const result = await performAction({
      entry,
      undoable: Boolean(undoCapability),
      record: recordEntry,
      step: (event) => step(opId, event),
      // A face-level action that is never queued (a put-away, a house message) needs a connection, not a PIN.
      queueRefusal: queueRefusal({ queueable: canQueue, durable: queue.durable, pinLevel: Boolean(actor.pinSessionId) || requiredLevel(capability, { pointsPin, actorRole: who.role }) === 'pin' }),
      enqueue: async (sent) => {
        const queued = createQueuedAction({ opId, kind: 'action', ...session.current, capability, actorUid: actor.actorUid, actorName: who.name, intent }, new Date());
        // An attempt that got no answer may have reached the server: it resends with the same opId.
        await enqueue(queue, sent ? withSendFields(queued, { attempts: 1, sendState: 'uncertain' }) : queued);
      },
      send: async () => {
        const base = { actorUid: actor.actorUid, opId, ...(actor.pinSessionId ? { pinSessionId: actor.pinSessionId } : {}) };
        let answer = await send(capability, base, intent);
        // "Feed again?": the same opId again, with the answer bound to the state it was shown for.
        for (let check = answer.ok ? confirmCheckOf(capability, answer.data) : null; check; check = answer.ok ? confirmCheckOf(capability, answer.data) : null) {
          const answered = confirm ? await confirm(check) : null;
          if (!answered) return { ok: true as const, data: { cancelled: true } };
          intent = { ...intent, ...answered };
          answer = await send(capability, base, intent);
        }
        return answer;
      },
      undoableAnswer: (data) => {
        meaning = choreAnswerMeaning(capability, data, label);
        return meaning.undoable;
      },
      online: typeof navigator === 'undefined' || navigator.onLine !== false,
      now: () => Date.now(),
    });
    const offer = async (message: string) => {
      const current = mirror.current.get(opId.toLowerCase());
      const remainingMs = current ? undoOffer(current, Date.now()).remainingMs : 0;
      if (undoCapability && current && remainingMs > 0) offerUndo(current, actor, who, message, remainingMs);
      else toast({ description: message });
    };
    switch (result.kind) {
      case 'applied':
        await offer(meaning.message);
        return { ok: true, data: result.data };
      case 'queued':
        await offer(result.skew ? SKEW_QUEUED_COPY : QUEUED_COPY);
        return { ok: true, queued: true };
      case 'unknown':
        // The opId is kept: the server may hold it, so its Undo is offered for the window left.
        reverts.current.forget(opId);
        await offer(UNKNOWN_OUTCOME_COPY);
        return { ok: false, uncertain: true };
      case 'noop':
        reverts.current.forget(opId);
        if (meaning.message) toast({ description: meaning.message });
        return { ok: !meaning.notice, data: result.data };
      case 'not-queued':
        reverts.current.forget(opId);
        toast({ variant: 'destructive', description: QUEUE_REFUSAL_COPY[result.reason] });
        return { ok: false };
      default:
        reverts.current.forget(opId);
        refuse(result.code, who, result.retryAfterSec);
        return { ok: false };
    }
  }, [offerUndo, pointsPin, recordEntry, refuse, send, step, storesOf]);

  return { perform };
}
