import 'server-only';

import type { DocumentReference, Firestore } from 'firebase-admin/firestore';
import { isUndoCapability, type DeviceCapability } from '@/lib/devices/action-policy';
import { queuedUndoInTime } from '@/lib/devices/queued-undo';
import type { OperationHooks, UndoAuthority } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';
import {
  OP_TTL_MS,
  appliedEntry,
  classifyLedgerAttempt,
  classifyLedgerUndo,
  readOpEntry,
  tombstoneEntry,
  undoWindowOpen,
  undoneUpdate,
} from '@/lib/server/op-ledger';

// The personal op ledger (docs/modules/shopping/README.md, "Server operations"; audit 3
// EH-23): `households/{h}/personal-ops/{opId}`, the second implementation of the neutral
// operation hooks (the first is a wall tablet's device op ledger). A personal operation that
// is recorded by its client opId (a scan's add, Used up, Restock or library save) runs with
// these hooks: `precheck` reads the entry inside the operation's transaction (after the
// caller's authority re-check) and `finalize` writes it in the same transaction, so the
// entry's create time is the operation's commit time (Undo compares against it). The same
// opId from the same person and operation replays the stored answer and writes nothing;
// from anyone else, or for another operation, it is a `conflict`; an undone one (or one whose
// Undo arrived first, a tombstone) is `already_undone`. Undo is by opId only, by the same
// person, inside the window (10 s + 5 s grace from the stored server time; R1's 10 minutes
// for a queued Undo of a queued operation), and never overwrites a later change (the
// operation compares). No client reads or writes anything here (firestore.rules), and
// entries expire with the Firestore TTL policy on `personal-ops.expireAt` (firestore.indexes.json),
// `OP_TTL_MS` after their last write.

export const PERSONAL_OPS = 'personal-ops';

/**
 * A queued replay is accepted at most this long after it was made (client clock): well under
 * the ledger's lifetime (`OP_TTL_MS`, 7 days), so a late resend of an operation that already
 * applied always still finds its entry and replays instead of applying again. Older:
 * `stale_intent`.
 */
export const PERSONAL_QUEUED_MAX_AGE_MS = OP_TTL_MS - 24 * 60 * 60 * 1000;
/** Not more than this far in the future (a client clock running fast). */
export const PERSONAL_QUEUED_MAX_FUTURE_MS = 5 * 60 * 1000;

export const personalOpRef = (db: Firestore, householdId: string, opId: string): DocumentReference =>
  db.collection('households').doc(householdId).collection(PERSONAL_OPS).doc(opId);

/** A queued replay's creation time, refused when older than the bound or in the future. */
export const assertQueuedFresh = (createdAt: string, now: Date) => {
  const at = Date.parse(createdAt);
  if (!Number.isFinite(at)) throw new OperationError('invalid');
  if (now.getTime() - at > PERSONAL_QUEUED_MAX_AGE_MS || at - now.getTime() > PERSONAL_QUEUED_MAX_FUTURE_MS) throw new OperationError('stale_intent');
};

const fail = (code: 'conflict' | 'already_undone') => new OperationError(code);

/**
 * The personal ledger's hooks for one operation of one person, and for an Undo its
 * `UndoAuthority`. `capability` names the operation (`shopping.add`, `pantry.useUp`, …, or
 * its `….undo`); `queuedCreatedAt` is the client-clock creation time of a queued replay.
 */
export function personalLedger(input: {
  db: Firestore;
  householdId: string;
  uid: string;
  capability: DeviceCapability;
  opId: string;
  now: Date;
  queuedCreatedAt?: string | null;
}): { hooks: OperationHooks; undo?: UndoAuthority } {
  const ref = personalOpRef(input.db, input.householdId, input.opId);
  const undo = isUndoCapability(input.capability);
  const queuedCreatedAt = input.queuedCreatedAt ?? null;
  const hooks: OperationHooks = {
    precheck: async (tx) => {
      const entry = readOpEntry(await tx.get(ref));
      if (undo) {
        const plan = classifyLedgerUndo(entry, input.capability, fail);
        return plan.kind === 'applied' ? { undo: 'applied', original: plan.entry } : { undo: plan.kind, original: entry };
      }
      const plan = classifyLedgerAttempt(entry, { capability: input.capability, actorUid: input.uid, generation: 0 }, fail);
      return plan.kind === 'replay' ? { replay: plan.replay } : {};
    },
    finalize: (tx, outcome) => {
      if (!undo) {
        tx.set(ref, appliedEntry({
          capability: input.capability, actorUid: input.uid, generation: 0, targetPath: outcome.targetPath,
          summary: outcome.summary, deviceCreatedAt: queuedCreatedAt, now: input.now,
        }));
      } else if (outcome.undo === 'reversed') {
        tx.update(ref, undoneUpdate(input.now));
      } else if (outcome.undo === 'tombstone') {
        tx.set(ref, tombstoneEntry({ undoCapability: input.capability, actorUid: input.uid, generation: 0, deviceCreatedAt: queuedCreatedAt, now: input.now }));
      }
    },
  };
  if (!undo) return { hooks };
  return {
    hooks,
    undo: {
      ledgerRef: ref,
      // Only the original person (another member's opId is never theirs to undo).
      assertActor: (original) => {
        if (original.actorUid !== input.uid) throw new OperationError('forbidden');
      },
      assertUndoable: (original) => {
        if (original.generation !== 0) throw new OperationError('not_undoable');
        // R1: the longer window only for a queued Undo of an operation that was itself a
        // queued replay, made within 15 s of it on the same client clock (JC-17).
        const queuedReplay = queuedCreatedAt !== null && original.deviceCreatedAt !== null && queuedUndoInTime(original.deviceCreatedAt, queuedCreatedAt);
        if (!undoWindowOpen(original.appliedAt, input.now, { queuedReplay })) throw new OperationError('undo_expired');
      },
    },
  };
}
