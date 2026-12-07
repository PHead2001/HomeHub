import 'server-only';

import { Timestamp, type DocumentReference, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import { isDocId } from '@functions/shared/push-media';
import { slugify } from '@/lib/utils';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { packagesAfter, planRestock, planUsedUp } from '@/lib/barcode/pantry-by-barcode';
import { safeTimeZone } from '@functions/shared/calendar';
import { clampPantryName, isCountUnit, pantryBatchFields, readPantryBatch, type PantryBatch } from '@/lib/shopping/pantry-batches';
import { isLedgerEntry, undoPlan, type OperationContext, type OperationUndoContext } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';
import { createdByOperation, type OpLedgerEntry } from '@/lib/server/op-ledger';

// Pantry stock from a scan, on the server (docs/modules/pantry-recipes/README.md, "Server
// operations"; docs/modules/devices/README.md, "Device actions: pantry"; audit BL-20, BL-21,
// 17.3, D-8, 3 EH-23). One implementation of Used up and Restock for every surface: a wall
// tablet's device actions (src/lib/server/device-pantry.ts) and a person's scan station
// (src/lib/server/personal-scanner.ts). Each runs with the Admin SDK in one transaction, in
// the order every `…As` operation follows (operation-context.ts): the authority re-check and
// the context's precheck first, then the reads, then the writes, the finalize last; refusals
// are neutral (`OperationError`). The decisions are the phone's own (`planUsedUp`,
// `planRestock`): the product is found by barcode (either form), then by name; Used up takes
// ONE package from the soonest-expiring batch (never 1 g of a measured amount); Restock adds
// one package to the soonest batch, or creates a one-item batch on the Pantry shelf. At zero
// the caller asks "Add to list?" (D-8): nothing is added here. The actor is `updatedByUid`
// (and `addedByUid` on a new batch); the surface is recorded in its op ledger (pantry
// documents carry no device fields, so phones keep editing them under the pantry rules). A
// batch still in the legacy shape, or one whose count is not a whole number of packages within
// 0 to 10,000 after the change (the rules' bounds, which this Admin SDK write bypasses), is
// left to the Pantry page (`needs_phone`): it upgrades or edits it under the rules. Expiry
// days are read in the household's time zone.

const pantryOf = (db: Firestore, householdId: string) => db.collection('households').doc(householdId).collection('pantry-inventory');

/** A scan whose input is out of shape (the neutral `invalid`). */
export class PantryOperationError extends OperationError {
  constructor() {
    super('invalid');
  }
}

/**
 * What a pantry scan operation takes (audit 3 EH-23). Today the scanned product only: its
 * barcode and the name it was looked up as. Designed to grow without breaking the op ledger
 * (whose replay check is the normalised barcode, `summary.barcode`, and whose stored result
 * is self-describing): the next fields are optional and describe the package, never the count,
 * so an entry recorded before they existed still replays and undoes as it did:
 * - `location`: the shelf a Restock creates its batch on (today always Pantry);
 * - `expiryDate`: the `YYYY-MM-DD` day of a new batch, or which batch a Used up takes;
 * - `packageSize`: `{ amount, unit }` of ONE package (1 gallon is one container of 1 gal;
 *   a six-pack is one pack of 6), kept apart from `packages`, the count a scan changes by 1.
 * A field the operation does not know yet is ignored, as today.
 */
export type PantryScanInput = { barcode?: unknown; name?: unknown };

/** The scanned product: a barcode (6 to 32 digits, normalised) and the name it was looked up as. */
const scannedOf = (input: PantryScanInput | null | undefined) => {
  const normalized = normalizeGtin(input?.barcode);
  if (!normalized.ok) throw new PantryOperationError();
  const name = typeof input?.name === 'string' ? clampPantryName(input.name) : '';
  if (!name) throw new PantryOperationError();
  return { barcode: normalized.id, name };
};

export type PantryUseResult =
  | { status: 'used'; itemId: string; name: string; before: number; after: number; remaining: number; askAddToList: boolean }
  /** Nothing of this product is in the pantry (no batch with stock). */
  | { status: 'not_stocked'; name: string }
  /** The batch is in the older shape: a phone upgrades it first. */
  | { status: 'needs_phone'; name: string };

export type PantryRestockResult =
  | { status: 'restocked'; itemId: string; name: string; created: true }
  | { status: 'restocked'; itemId: string; name: string; created: false; before: number; after: number }
  | { status: 'needs_phone'; name: string };

/** The household's batches, an older ISO expiry read as its day in the household's time zone (as the personal page). */
const batchesIn = async (tx: FirebaseFirestore.Transaction, db: Firestore, householdId: string): Promise<PantryBatch[]> => {
  const timeZone = safeTimeZone((await tx.get(db.collection('households').doc(householdId))).get('timeZone'));
  return (await tx.get(pantryOf(db, householdId))).docs.map((doc) => readPantryBatch(doc.id, doc.data(), timeZone));
};

/** The ledger's replay, for the same product only (an opId sent for another product is a conflict). */
const replayFor = <T,>(replay: { summary: Record<string, unknown> } | undefined, barcode: string): T | null => {
  if (!replay) return null;
  if (replay.summary.barcode !== barcode) throw new OperationError('conflict');
  return replay.summary.result as T;
};

/** The writes of a new package count on a v2 batch (counted units dual-write `quantity`). */
const packagesUpdate = (batch: Pick<PantryBatch, 'unit'>, packages: number, uid: string, now: Date) => ({
  packages,
  ...(isCountUnit(batch.unit) ? { quantity: packages } : {}),
  updatedByUid: uid,
  updatedAt: Timestamp.fromDate(now),
});

/**
 * Used up (`pantry.useUp` on a tablet): one package of the scanned product, from its
 * soonest-expiring batch, for the actor. Not stocked, nothing left, or an older batch shape
 * write nothing (a no-op in the ledger).
 */
export async function takePantryItemAs(db: Firestore, householdId: string, input: PantryScanInput, ctx: OperationContext): Promise<PantryUseResult> {
  const scanned = scannedOf(input);
  const pantry = pantryOf(db, householdId);
  return db.runTransaction(async (tx): Promise<PantryUseResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayFor<PantryUseResult>(replay, scanned.barcode);
    if (replayed) return replayed;
    const plan = planUsedUp(await batchesIn(tx, db, householdId), scanned);
    const noop = (result: PantryUseResult) => {
      ctx.hooks?.finalize(tx, { targetPath: pantry.path, summary: { result, barcode: scanned.barcode, noop: true } });
      return result;
    };
    if (plan.kind !== 'use') return noop({ status: 'not_stocked', name: plan.kind === 'nothing-left' ? plan.product.name : scanned.name });
    const before = plan.batch.packages;
    const after = packagesAfter(before, -1);
    if (plan.batch.legacy || plan.batch.needsRepair || after === null) return noop({ status: 'needs_phone', name: plan.product.name });
    const ref = pantry.doc(plan.batch.id);
    tx.update(ref, packagesUpdate(plan.batch, after, ctx.actor.uid, ctx.now));
    const result: PantryUseResult = {
      status: 'used', itemId: plan.batch.id, name: plan.product.name, before, after, remaining: plan.remaining, askAddToList: plan.askAddToList,
    };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, barcode: scanned.barcode }, targetName: plan.product.name });
    return result;
  });
}

/**
 * Restock (`pantry.restock` on a tablet): one more package of the scanned product's soonest
 * batch, or (nothing stocked, or that batch full) a new batch of one on the Pantry shelf with
 * the barcode and the actor as `addedByUid`.
 */
export async function restockPantryItemAs(db: Firestore, householdId: string, input: PantryScanInput, ctx: OperationContext): Promise<PantryRestockResult> {
  const scanned = scannedOf(input);
  const pantry = pantryOf(db, householdId);
  return db.runTransaction(async (tx): Promise<PantryRestockResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayFor<PantryRestockResult>(replay, scanned.barcode);
    if (replayed) return replayed;
    const plan = planRestock(await batchesIn(tx, db, householdId), scanned);
    if (plan.kind === 'add-one' && plan.plan.kind === 'increment') {
      const batch = plan.plan.batch;
      const before = batch.packages;
      const after = packagesAfter(before, 1);
      if (batch.legacy || batch.needsRepair || after === null) {
        const result: PantryRestockResult = { status: 'needs_phone', name: plan.product.name };
        ctx.hooks?.finalize(tx, { targetPath: pantry.path, summary: { result, barcode: scanned.barcode, noop: true } });
        return result;
      }
      const ref = pantry.doc(batch.id);
      tx.update(ref, packagesUpdate(batch, after, ctx.actor.uid, ctx.now));
      const result: PantryRestockResult = { status: 'restocked', itemId: batch.id, name: plan.product.name, created: false, before, after };
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, barcode: scanned.barcode }, targetName: plan.product.name });
      return result;
    }
    // Nothing stocked: a new batch of one; the soonest batch full (10,000): an overflow batch of one.
    const batchInput = plan.kind === 'new' ? plan.input
      : plan.plan.kind === 'create' ? { ...plan.plan.input, packages: 1, barcode: plan.plan.input.barcode ?? scanned.barcode }
        : null;
    if (!batchInput) throw new PantryOperationError();
    const fields = pantryBatchFields(batchInput);
    const ref = pantry.doc(slugify(fields.name));
    tx.create(ref, { ...fields, addedByUid: ctx.actor.uid, updatedByUid: ctx.actor.uid, updatedAt: Timestamp.fromDate(ctx.now) });
    const result: PantryRestockResult = { status: 'restocked', itemId: ref.id, name: fields.name, created: true };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, barcode: scanned.barcode }, targetName: fields.name });
    return result;
  });
}

/* -------------------------------------------------------------------------- */
/* Undo (WT-20a/b, EH-23): by the original's opId, compare-and-revert          */
/* -------------------------------------------------------------------------- */

export type PantryUndoResult = { status: 'undone' } | { status: 'already' } | { status: 'not_applied' };

/** An Undo's context: the surface's actor, hooks and `UndoAuthority` (see `undoPlan`). */
export type PantryUndoContext = OperationUndoContext;

/** The batch a ledger entry points at (`households/h/pantry-inventory/<id>`). */
const batchOfEntry = (db: Firestore, householdId: string, entry: OpLedgerEntry): DocumentReference => {
  const prefix = `households/${householdId}/pantry-inventory/`;
  const id = entry.targetPath?.startsWith(prefix) ? entry.targetPath.slice(prefix.length) : '';
  if (!isDocId(id)) throw new OperationError('not_undoable');
  return pantryOf(db, householdId).doc(id);
};

/**
 * A batch this action changed is untouched since: its last write is the action's own (the
 * ledger entry was created in the same transaction, so their times are equal) and it still
 * holds the count the action left. A use, a restock, an edit or a delete and re-create by
 * anyone since is `changed_since`, and nothing is written (WT-20b).
 */
const untouchedSince = (snapshot: DocumentSnapshot, ledger: DocumentSnapshot, packages: number): boolean =>
  Boolean(snapshot.exists && ledger.exists && ledger.createTime && snapshot.updateTime?.isEqual(ledger.createTime))
  && snapshot.get('packages') === packages;

const undoCount = async (db: Firestore, householdId: string, ctx: PantryUndoContext, kind: 'used' | 'restocked'): Promise<PantryUndoResult> =>
  db.runTransaction(async (tx): Promise<PantryUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const ref = batchOfEntry(db, householdId, planned);
    const stored = (planned.summary.result ?? {}) as Record<string, unknown>;
    if (stored.status !== kind) throw new OperationError('not_undoable');
    const [snapshot, ledger] = await Promise.all([
      tx.get(ref),
      tx.get(ctx.undo.ledgerRef),
    ]);
    if (stored.created === true) {
      // A batch this restock created: deleted while it is still that document (created in the
      // restock's own commit, so not deleted and restored since) and nobody wrote to it since.
      if (!createdByOperation(snapshot, ledger) || snapshot.get('addedByUid') !== ctx.actor.uid) throw new OperationError('changed_since');
      tx.delete(ref);
    } else {
      const before = stored.before;
      const after = stored.after;
      if (typeof before !== 'number' || typeof after !== 'number') throw new OperationError('not_undoable');
      if (!untouchedSince(snapshot, ledger, after)) throw new OperationError('changed_since');
      tx.update(ref, packagesUpdate({ unit: snapshot.get('unit') as PantryBatch['unit'] }, before, ctx.actor.uid, ctx.now));
    }
    const result: PantryUndoResult = { status: 'undone' };
    ctx.hooks!.finalize(tx, { targetPath: ref.path, summary: { result }, undo: 'reversed', targetName: typeof stored.name === 'string' ? stored.name : null });
    return result;
  });

/** The Undo of a Used up (`pantry.useUp.undo`, a tablet's or a person's): the package back while the batch is untouched since. */
export const undoPantryTakeAs = (db: Firestore, householdId: string, ctx: PantryUndoContext) => undoCount(db, householdId, ctx, 'used');

/** The Undo of a Restock (`pantry.restock.undo`, a tablet's or a person's): the package off, or the new batch deleted, while untouched since. */
export const undoPantryRestockAs = (db: Firestore, householdId: string, ctx: PantryUndoContext) => undoCount(db, householdId, ctx, 'restocked');
