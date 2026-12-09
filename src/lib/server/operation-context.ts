import 'server-only';

import type { DocumentReference } from 'firebase-admin/firestore';
import { assertActorRule, householdRefOf, type DeviceAttribution, type DeviceAuthority } from '@/lib/server/device-gate';
import { assertUndoable, opRef } from '@/lib/server/device-ops';
import { OperationError } from '@/lib/server/operation-errors';
import type { OpLedgerEntry, OpReplay } from '@/lib/server/op-ledger';

// Feature operations take an actor and run the context's hooks (docs/modules/devices/
// README.md, "Feature operations take an actor"; design section 9, S1; audit 3 EH-23). Every
// `…As` operation follows the same order inside exactly one `db.runTransaction` it opens:
//   0. `await ctx.authorize?.(tx)` (personal callers: the in-transaction re-check, HH-03);
//   1. `const { replay } = await ctx.hooks?.precheck(tx) ?? {}`; if `replay`, return it
//      (no further reads, no writes);
//   2. its own reads, then its writes;
//   3. last: `ctx.hooks?.finalize(tx, { targetPath, summary })`.
// The actor's uid and name go into the module's actor fields; `ctx.actor.device`, when
// present, is stored as `deviceAttribution` (read it after precheck: the level can
// change there). The hooks are neutral: a wall tablet's come from the device action gate
// (its op ledger, PIN session and activity log), a personal caller's from the personal op
// ledger (src/lib/server/personal-ops.ts) when the operation is recorded by opId, and none at
// all for personal operations that keep no ledger. An operation never knows which.

export type OperationActor = {
  uid: string;
  name: string;
  /** Present only for device actions: the attribution to store with the record. */
  device?: DeviceAttribution;
  /**
   * The actor's effective permissions as re-checked inside the current transaction (the device
   * gate's precheck, or a personal caller's `authorize`): operations that decide on the
   * record's rules (an author's window, `pets.deleteLogs`) read them here, never a copy from
   * before the transaction.
   */
  permissions?: Readonly<Partial<Record<string, boolean>>>;
};

/**
 * Re-checks, inside a transaction, that the caller still holds the authority they were
 * authorized with (audit 3 HH-03): reads their membership record with `tx` and throws if it
 * no longer grants it. Reading it in the transaction makes a removal or permission change
 * that commits first always seen (a concurrent one conflicts and the retry sees it). Call it
 * first in every transaction of a personal operation, before any write.
 */
export type TxAuthorityCheck = (tx: FirebaseFirestore.Transaction) => Promise<void>;

/** What the ledger says before an operation reads anything (see `OperationHooks.precheck`). */
export type OperationPrecheck = {
  /** The ledger already holds this opId as applied: return it and write nothing. */
  replay?: OpReplay;
  /** Undo operations: the original operation's ledger entry (null: not applied yet). */
  original?: OpLedgerEntry | null;
  /** Undo operations: what the ledger says to do. */
  undo?: 'tombstone' | 'already' | 'applied';
};

export type OperationFinalizeOutcome = {
  /** The record the operation created or changed (`households/h/...`). */
  targetPath: string;
  /** Returned to retries with the same opId; ids and counts, no PII beyond names on the record. */
  summary: Record<string, unknown>;
  /** The changed record's display name for an activity log (device PIN-level actions). */
  targetName?: string | null;
  /** Undo operations: `reversed` (entry becomes undone), `tombstone`, or `already` (no write). */
  undo?: 'reversed' | 'tombstone' | 'already';
};

/** The surface's transaction hooks (the device gate's `DeviceTxHooks` has this shape). */
export type OperationHooks = {
  /** READS ONLY, first in the transaction: re-checks the caller and reads the ledger entry. */
  precheck(tx: FirebaseFirestore.Transaction): Promise<OperationPrecheck>;
  /** WRITES ONLY, called last: the ledger entry (and, on a tablet, the PIN-session slide and activity entry). */
  finalize(tx: FirebaseFirestore.Transaction, outcome: OperationFinalizeOutcome): void;
};

export type OperationContext = {
  actor: OperationActor;
  /**
   * Personal callers: the in-transaction authority re-check (HH-03). Every `…As` operation
   * awaits `ctx.authorize?.(tx)` first in each transaction it opens. Device contexts leave it
   * unset: their `hooks.precheck` re-reads the device, actor and PIN session instead.
   */
  authorize?: TxAuthorityCheck;
  /** The client's idempotency key (the op ledger id). */
  opId?: string;
  hooks?: OperationHooks;
  now: Date;
};

/**
 * Who may reverse a recorded operation, supplied by the surface (audit 3 EH-23): the
 * operation itself only compares records; these say whether this caller may undo it now.
 */
export type UndoAuthority = {
  /** The original operation's ledger document (its create time is the original's commit time). */
  ledgerRef: DocumentReference;
  /** The actor rule (the original person only); throws when this caller is someone else. Runs before the no-op check. */
  assertActor(original: OpLedgerEntry): void;
  /** The credential and the window (with the queued-Undo allowance of R1); throws when it can no longer be undone. */
  assertUndoable(original: OpLedgerEntry): void;
  /**
   * The device a record the original operation created names in `deviceAttribution`: this
   * tablet's id for a device Undo, none (absent or null) for a person's. A record naming another
   * (or none where one is expected) was not written by this surface and is never reversed here.
   */
  recordDeviceId?: string | null;
};

export type OperationUndoContext = OperationContext & { undo: UndoAuthority };

export type UndoPlanAnswer = { status: 'already' } | { status: 'not_applied' };

/**
 * The ledger's verdict on an Undo, shared by every recorded operation: already undone;
 * never applied (a tombstone now holds the opId, so the original is refused if it arrives
 * later); applied: the original person (`assertActor`), a no-op answers `already` and
 * touches nothing, then the credential and window (`assertUndoable`). Returns the original
 * entry to reverse, or the answer.
 */
export const undoPlan = async (tx: FirebaseFirestore.Transaction, ctx: OperationUndoContext): Promise<UndoPlanAnswer | OpLedgerEntry> => {
  await ctx.authorize?.(tx);
  if (!ctx.hooks || !ctx.undo) throw new OperationError('invalid');
  const plan = await ctx.hooks.precheck(tx);
  if (plan.undo === 'already') return { status: 'already' };
  if (plan.undo !== 'applied' || !plan.original) {
    ctx.hooks.finalize(tx, { targetPath: '', summary: {}, undo: 'tombstone' });
    return { status: 'not_applied' };
  }
  const original = plan.original;
  ctx.undo.assertActor(original);
  if (original.summary.noop === true) return { status: 'already' };
  ctx.undo.assertUndoable(original);
  return original;
};

export const isLedgerEntry = (value: UndoPlanAnswer | OpLedgerEntry): value is OpLedgerEntry => 'capability' in value;

/**
 * A personal caller as an operation actor (no device), with the in-transaction authority
 * re-check from their authorization (`authorizeMember(...).recheck`, HH-03). `ledger`: the
 * personal op ledger's hooks (and, for an Undo, its authority), for operations recorded by
 * opId (`personalLedger` in src/lib/server/personal-ops.ts); without it no hooks run.
 */
export const personalOperationContext = (
  caller: { uid: string; name: string; recheck: TxAuthorityCheck | PermissionRecheck },
  now = new Date(),
  opId?: string,
  ledger?: { hooks: OperationHooks; undo?: UndoAuthority },
): OperationContext & { undo?: UndoAuthority } => {
  const actor: OperationActor = { uid: caller.uid, name: caller.name };
  return {
    actor,
    // The re-check's answer (the membership read in this transaction) is the actor's permissions.
    authorize: async (tx) => {
      const current = await caller.recheck(tx);
      if (current && typeof current === 'object' && 'permissions' in current) actor.permissions = current.permissions;
    },
    now,
    ...(opId ? { opId } : {}),
    ...(ledger ? { hooks: ledger.hooks } : {}),
    ...(ledger?.undo ? { undo: ledger.undo } : {}),
  };
};

/** A re-check that answers the authority it read (`authorizeMember(...).recheck`). */
export type PermissionRecheck = (tx: FirebaseFirestore.Transaction) => Promise<{ permissions: Readonly<Partial<Record<string, boolean>>> } | void>;

/**
 * A device authority as an operation context. The actor and attribution are read
 * through getters so the values the gate re-checked inside the transaction
 * (`precheck`) are the ones the operation stores.
 */
export const deviceOperationContext = (authority: DeviceAuthority): OperationContext => {
  if (!authority.actor) throw new Error('A device operation needs an actor.');
  return {
    get actor(): OperationActor {
      return {
        uid: authority.actor!.uid,
        name: authority.actor!.name,
        permissions: authority.actor!.permissions,
        ...(authority.attribution ? { device: authority.attribution } : {}),
      };
    },
    opId: authority.opId ?? undefined,
    hooks: authority.hooks,
    // The time of the latest gate check (re-read by every transaction attempt's precheck).
    get now(): Date {
      return authority.now;
    },
  };
};

/**
 * A device authority as an Undo context: the device op ledger's entry, the capability's
 * actor rule (`assertActorRule`) and the device checks of `assertUndoable` (this tablet's
 * credential generation, the original person, the window with R1's queued allowance), all
 * read from the authority as the gate's precheck left it (getters, never a copy).
 */
export const deviceUndoContext = (authority: DeviceAuthority): OperationUndoContext => {
  const base = deviceOperationContext(authority);
  return {
    get actor() { return base.actor; },
    get now() { return base.now; },
    opId: base.opId,
    hooks: base.hooks,
    undo: {
      ledgerRef: opRef(householdRefOf(authority.householdId), authority.deviceId, authority.opId ?? ''),
      recordDeviceId: authority.deviceId,
      assertActor: (original) => assertActorRule(authority, original.actorUid),
      assertUndoable: (original) => assertUndoable(original, {
        generation: authority.generation, actorUid: authority.actor!.uid, now: authority.now, actorRuleAllows: false,
        queuedUndo: authority.queued, queuedUndoCreatedAt: authority.queuedCreatedAt,
      }),
    },
  };
};
