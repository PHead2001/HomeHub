import 'server-only';

import { Timestamp } from 'firebase-admin/firestore';
import { undoAccepts } from '@/lib/devices/action-policy';

// The op ledger, neutral (audit 3 EH-23; docs/modules/devices/README.md, "Undo, idempotency
// and the op ledger"). One shape and one set of rules for every surface that records its
// operations by a client opId: the wall tablets' ledger (`households/{h}/devices/{d}/ops/{opId}`,
// src/lib/server/device-ops.ts) and the personal ledger (`households/{h}/personal-ops/{opId}`,
// src/lib/server/personal-ops.ts). An entry is written only by the server, inside the
// operation's own transaction (`OperationHooks.finalize`), and read by the next attempt with
// the same opId (`OperationHooks.precheck`). Replays return the stored summary; Undo leaves
// the entry `undone` (or a tombstone when the Undo arrives first), so a late retry can never
// bring an undone operation back. Times are the server's clock. The classification takes the
// error to throw, so each surface keeps its own refusal type.

export const OP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The Undo window (16.3) and the server's latency grace (JC-16). */
export const UNDO_WINDOW_MS = 10_000;
export const UNDO_GRACE_MS = 5_000;
/**
 * R1: an Undo sent from an offline queue for an operation that was itself a queued replay is
 * accepted up to this long after the operation's stored `appliedAt` (server time). Client
 * clocks never extend a window on their own.
 */
export const QUEUED_UNDO_WINDOW_MS = 10 * 60_000;

export type OpState = 'applied' | 'undone';

export type OpLedgerEntry = {
  /** The operation (a capability name such as `shopping.add`; an Undo's name on a tombstone). */
  capability: string;
  actorUid: string;
  /** The tablet credential generation (devices); always 0 in the personal ledger. */
  generation: number;
  targetPath: string | null;
  state: OpState;
  appliedAt: Timestamp | null;
  undoneAt: Timestamp | null;
  tombstone: boolean;
  summary: Record<string, unknown>;
  /** A queued replay: the client-clock time its queue entry was made (ISO), else null. */
  deviceCreatedAt: string | null;
  expireAt: Timestamp;
};

/** What a replay returns: the stored result, marked idempotent. */
export type OpReplay = { idempotent: true; summary: Record<string, unknown>; targetPath: string | null };

/** The refusals the classification can raise (each surface supplies its own error for them). */
export type LedgerRefusal = 'conflict' | 'already_undone';
export type LedgerFail = (code: LedgerRefusal) => Error;

export const readOpEntry = (snapshot: FirebaseFirestore.DocumentSnapshot): OpLedgerEntry | null => {
  if (!snapshot.exists) return null;
  const data = snapshot.data() || {};
  return {
    capability: typeof data.capability === 'string' ? data.capability : '',
    actorUid: typeof data.actorUid === 'string' ? data.actorUid : '',
    generation: typeof data.generation === 'number' ? data.generation : 0,
    targetPath: typeof data.targetPath === 'string' ? data.targetPath : null,
    state: data.state === 'undone' ? 'undone' : 'applied',
    appliedAt: data.appliedAt instanceof Timestamp ? data.appliedAt : null,
    undoneAt: data.undoneAt instanceof Timestamp ? data.undoneAt : null,
    tombstone: data.tombstone === true,
    summary: data.summary && typeof data.summary === 'object' ? data.summary as Record<string, unknown> : {},
    deviceCreatedAt: typeof data.deviceCreatedAt === 'string' ? data.deviceCreatedAt : null,
    expireAt: data.expireAt instanceof Timestamp ? data.expireAt : Timestamp.fromMillis(0),
  };
};

/**
 * An operation's attempt against its ledger entry: none → apply; `applied` by the same
 * capability, actor and credential generation → replay (write nothing); `applied` by
 * anything else → `conflict`; `undone` (tombstones included) → `already_undone`.
 */
export const classifyLedgerAttempt = (
  entry: OpLedgerEntry | null,
  attempt: { capability: string; actorUid: string; generation: number },
  fail: LedgerFail,
): { kind: 'apply' } | { kind: 'replay'; replay: OpReplay } => {
  if (!entry) return { kind: 'apply' };
  // A tombstone records the Undo capability that wrote it: only an action that Undo
  // reverses is "already undone"; anything else under the same opId is a conflict.
  if (entry.tombstone && !undoAccepts(entry.capability, attempt.capability)) throw fail('conflict');
  // A tombstone suppresses only the original of the same actor at the same credential
  // generation; anything else under that opId is a conflict.
  if (entry.tombstone && (entry.actorUid !== attempt.actorUid || entry.generation !== attempt.generation)) throw fail('conflict');
  if (entry.state === 'undone') throw fail('already_undone');
  if (entry.capability !== attempt.capability || entry.actorUid !== attempt.actorUid || entry.generation !== attempt.generation) {
    throw fail('conflict');
  }
  return { kind: 'replay', replay: { idempotent: true, summary: entry.summary, targetPath: entry.targetPath } };
};

/**
 * An Undo against the original's ledger entry: none → write a tombstone (the original,
 * if it arrives later, is refused); `undone` → already; `applied` → the operation checks
 * who may undo it and when, and reverses only the operation's own effect.
 */
export const classifyLedgerUndo = (
  entry: OpLedgerEntry | null,
  undoCapability: string,
  fail: LedgerFail,
): { kind: 'tombstone' } | { kind: 'already' } | { kind: 'applied'; entry: OpLedgerEntry } => {
  if (!entry) return { kind: 'tombstone' };
  // The same Undo arriving again after its own tombstone.
  if (entry.tombstone) {
    if (entry.capability === undoCapability) return { kind: 'already' };
    throw fail('conflict');
  }
  if (!undoAccepts(undoCapability, entry.capability)) throw fail('conflict');
  if (entry.state === 'undone') return { kind: 'already' };
  return { kind: 'applied', entry };
};

/** `serverNow ≤ appliedAt + 10 s + 5 s grace` (or the queued window); `appliedAt` is the stored server time. */
export const undoWindowOpen = (appliedAt: Timestamp | null, now: Date, options: { queuedReplay?: boolean } = {}): boolean =>
  Boolean(appliedAt) && now.getTime() <= appliedAt!.toMillis() + (options.queuedReplay ? QUEUED_UNDO_WINDOW_MS : UNDO_WINDOW_MS + UNDO_GRACE_MS);

/** A record the operation created is unchanged since: no write after its creation. */
export const createdRecordUnchanged = (snapshot: FirebaseFirestore.DocumentSnapshot): boolean =>
  Boolean(snapshot.exists && snapshot.createTime && snapshot.updateTime && snapshot.updateTime.isEqual(snapshot.createTime));

/**
 * A record this operation created, in this incarnation, unchanged since. The operation's
 * ledger entry is created in the operation's own transaction, so it shares that commit's
 * time: a record created then and never written again is the one the operation made. A
 * record deleted and re-created under the same id (a restore keeps its fields but not its
 * creation time) is a later incarnation and does not count.
 */
export const createdByOperation = (snapshot: FirebaseFirestore.DocumentSnapshot, ledger: FirebaseFirestore.DocumentSnapshot): boolean =>
  createdRecordUnchanged(snapshot)
  && Boolean(ledger.exists && ledger.createTime && snapshot.createTime!.isEqual(ledger.createTime));

export const appliedEntry = (input: {
  capability: string;
  actorUid: string;
  generation: number;
  targetPath: string;
  summary: Record<string, unknown>;
  deviceCreatedAt: string | null;
  now: Date;
}): OpLedgerEntry => ({
  capability: input.capability,
  actorUid: input.actorUid,
  generation: input.generation,
  targetPath: input.targetPath,
  state: 'applied',
  appliedAt: Timestamp.fromDate(input.now),
  undoneAt: null,
  tombstone: false,
  summary: input.summary,
  deviceCreatedAt: input.deviceCreatedAt,
  expireAt: Timestamp.fromMillis(input.now.getTime() + OP_TTL_MS),
});

export const tombstoneEntry = (input: {
  undoCapability: string;
  actorUid: string;
  generation: number;
  deviceCreatedAt: string | null;
  now: Date;
}): OpLedgerEntry => ({
  // The Undo capability itself, so a later action is matched through UNDO_OF.
  capability: input.undoCapability,
  actorUid: input.actorUid,
  generation: input.generation,
  targetPath: null,
  state: 'undone',
  appliedAt: null,
  undoneAt: Timestamp.fromDate(input.now),
  tombstone: true,
  summary: {},
  deviceCreatedAt: input.deviceCreatedAt,
  expireAt: Timestamp.fromMillis(input.now.getTime() + OP_TTL_MS),
});

export const undoneUpdate = (now: Date) => ({
  state: 'undone' as const,
  undoneAt: Timestamp.fromDate(now),
  expireAt: Timestamp.fromMillis(now.getTime() + OP_TTL_MS),
});
