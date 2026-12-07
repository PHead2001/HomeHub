import 'server-only';

import type { DeviceCapability } from '@/lib/devices/action-policy';
import { undoAccepts } from '@/lib/devices/action-policy';
import { DeviceActionError } from '@/lib/server/device-errors';
import { queuedUndoInTime } from '@/lib/devices/queued-undo';
import {
  classifyLedgerAttempt,
  classifyLedgerUndo,
  undoWindowOpen,
  type OpLedgerEntry,
  type OpReplay,
  type OpState,
} from '@/lib/server/op-ledger';

// The server op ledger of wall tablets (docs/modules/devices/README.md, "Undo, idempotency
// and the op ledger"; design B1): `households/{h}/devices/{d}/ops/{opId}`, written only by
// the server inside the action's own transaction (DeviceTxHooks.finalize), read by the
// next attempt with the same opId (DeviceTxHooks.precheck). Clients read nothing under
// `devices/*/`. The entry shape, its builders and the classification are the neutral op
// ledger's (src/lib/server/op-ledger.ts, shared with the personal ledger); this file binds
// them to the device refusals (`DeviceActionError`) and adds the device Undo checks.

export {
  OP_TTL_MS,
  UNDO_WINDOW_MS,
  UNDO_GRACE_MS,
  QUEUED_UNDO_WINDOW_MS,
  undoWindowOpen,
  createdRecordUnchanged,
  appliedEntry,
  tombstoneEntry,
  undoneUpdate,
  readOpEntry as readDeviceOp,
} from '@/lib/server/op-ledger';

export type DeviceOpState = OpState;
export type DeviceOp = OpLedgerEntry;
/** What a replay returns: the stored result, marked idempotent. */
export type DeviceOpReplay = OpReplay;

export const opRef = (householdRef: FirebaseFirestore.DocumentReference, deviceId: string, opId: string) =>
  householdRef.collection('devices').doc(deviceId).collection('ops').doc(opId);

const deviceFail = (code: 'conflict' | 'already_undone') => new DeviceActionError(code);

/** Does a ledger entry record an action this Undo capability reverses (`UNDO_OF`, no prefixes)? */
export const undoMatches = (undoCapability: DeviceCapability, entry: DeviceOp): boolean =>
  undoAccepts(undoCapability, entry.capability);

/**
 * An action's attempt against its ledger entry: none → apply; `applied` by the same
 * capability, actor and credential generation → replay (write nothing); `applied` by
 * anything else → `conflict`; `undone` (tombstones included) → `already_undone`.
 */
export const classifyActionAttempt = (
  entry: DeviceOp | null,
  attempt: { capability: DeviceCapability; actorUid: string; generation: number },
): { kind: 'apply' } | { kind: 'replay'; replay: DeviceOpReplay } => classifyLedgerAttempt(entry, attempt, deviceFail);

/**
 * An Undo against the original's ledger entry: none → write a tombstone (the original,
 * if it arrives later, is refused); `undone` → already; `applied` → the operation runs
 * `assertUndoable` and reverses only the action's own effect.
 */
export const classifyUndoAttempt = (
  entry: DeviceOp | null,
  undoCapability: DeviceCapability,
): { kind: 'tombstone' } | { kind: 'already' } | { kind: 'applied'; entry: DeviceOp } => classifyLedgerUndo(entry, undoCapability, deviceFail);

/**
 * The checks every Undo of an `applied` entry makes inside its transaction: the entry
 * was written by this device at its current credential generation, the actor is the
 * original one (or `actorRuleAllows`, e.g. a PIN holder with pets.deleteLogs), and the
 * window is open.
 */
export const assertUndoable = (
  entry: DeviceOp,
  context: { generation: number; actorUid: string; now: Date; actorRuleAllows?: boolean; queuedUndo?: boolean; queuedUndoCreatedAt?: string | null },
) => {
  if (entry.generation !== context.generation) throw new DeviceActionError('not_undoable');
  if (entry.actorUid !== context.actorUid && !context.actorRuleAllows) throw new DeviceActionError('forbidden');
  // R1: the longer window only when this Undo came from the queue, the action it reverses
  // was itself a queued replay (its ledger entry carries the device's creation time), and
  // the Undo was made within 15 s of that action on the same device clock (JC-17).
  const queuedReplay = Boolean(context.queuedUndo) && entry.deviceCreatedAt !== null && queuedUndoInTime(entry.deviceCreatedAt, context.queuedUndoCreatedAt);
  if (!undoWindowOpen(entry.appliedAt, context.now, { queuedReplay })) throw new DeviceActionError('undo_expired');
};
