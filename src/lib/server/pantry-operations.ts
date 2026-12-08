import 'server-only';

import { Timestamp, type DocumentReference, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import { isDocId } from '@functions/shared/push-media';
import { slugify } from '@/lib/utils';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { storedPackageText } from '@/lib/shopping/scan';
import { packagesAfter, planRestock, planUsedUp } from '@/lib/barcode/pantry-by-barcode';
import { isDayString, safeTimeZone } from '@functions/shared/calendar';
import {
  MAX_PACKAGES,
  MAX_PACKAGE_SIZE,
  clampPantryName,
  findPantryMergeTarget,
  isCountUnit,
  pantryBatchFields,
  readPantryBatch,
  type PantryBatch,
  type PantryBatchInput,
} from '@/lib/shopping/pantry-batches';
import { pantryItemUnitCategories, type PantryItemLocation, type PantryItemUnit } from '@/lib/types';
import { rememberOf, rememberRead, rememberUndo, rememberWrite, rememberedPhotoOf, rememberedRefOf, type RememberOutcome } from '@/lib/server/library-operations';
import { removeUndonePhoto, type RememberPhotoClaim, type UndonePhoto } from '@/lib/server/library-photo-uploads';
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

/**
 * `library`: present only on a card's Put in pantry with "Remember this barcode" on (SH3-22):
 * whether this action saved the product to the library or found it saved already.
 */
export type PantryRestockResult =
  | { status: 'restocked'; itemId: string; name: string; created: true; library?: RememberOutcome }
  | { status: 'restocked'; itemId: string; name: string; created: false; before: number; after: number; library?: RememberOutcome }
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
/* Put in pantry: the scan card's action (SH3-22)                             */
/* -------------------------------------------------------------------------- */

/**
 * The scan card's Put in pantry: the scanned product (barcode and the name on the card) and
 * where and how it goes in. Every field but the product is optional:
 * - `location`: the shelf, Pantry (the default), Fridge or Freezer;
 * - `expiryDate`: a `YYYY-MM-DD` day, only on the Fridge or Freezer (the card's chips), never
 *   invented: absent or null is no expiry;
 * - `packages`: how many packages go in (a whole number from 1 to 10,000; default 1), the count;
 * - `packageSize`: `{ amount, unit }` of ONE package in a weight or volume unit (1 gallon is one
 *   package of 128 fl oz; a six-pack of 330 ml cans is 6 packages of 330 ml), never multiplied
 *   by the count, or absent/null when unknown;
 * - `unit`: without a size, what a package is (items, cans, bottles, pieces or slices; default items);
 * - `packageText` with `packageUnresolved: true` (both or neither, never with a `packageSize`): the
 *   scanned package as written when the card did not understand it ("100 cups"; 1 to 80
 *   characters), kept on the batch rather than dropped (SH3-22), never the count;
 * - `remember`: the card's "Remember this barcode" (on: the product's fields besides its
 *   barcode and name, `RememberInput`), saved to the library in the same transaction.
 */
export type PantryPutInput = PantryScanInput & {
  location?: unknown;
  expiryDate?: unknown;
  packages?: unknown;
  packageSize?: unknown;
  unit?: unknown;
  packageText?: unknown;
  packageUnresolved?: unknown;
  remember?: unknown;
  /**
   * SH3-23, set only by the wall tablet's device layer (never from a client field): the tablet
   * upload `remember`'s product takes as its photo (`rememberOf`).
   */
  rememberPhoto?: RememberPhotoClaim | null;
};

const LOCATIONS: readonly PantryItemLocation[] = ['Pantry', 'Fridge', 'Freezer'];
/** A calendar day that exists (`2026-02-30` does not), in years a pantry can mean. */
const realDay = (day: string) => {
  const date = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day && day >= '2000-01-01' && day <= '2100-12-31';
};
const MEASURED_UNITS: readonly string[] = [...pantryItemUnitCategories.Weight, ...pantryItemUnitCategories.Volume];

/** The batch a Put describes, checked as the pantry rules check a phone's batch (`invalid` otherwise). */
const putOf = (input: PantryPutInput | null | undefined): { scanned: { barcode: string; name: string }; batch: PantryBatchInput } => {
  const scanned = scannedOf(input);
  const location = input?.location === undefined || input.location === null ? 'Pantry' : input.location;
  if (!(LOCATIONS as readonly unknown[]).includes(location)) throw new PantryOperationError();
  const expiryDate = input?.expiryDate === undefined || input.expiryDate === null ? null : input.expiryDate;
  // Expiry only for the Fridge and Freezer (the card offers its chips there only), and a real day.
  if (expiryDate !== null && (location === 'Pantry' || !isDayString(expiryDate) || !realDay(expiryDate))) throw new PantryOperationError();
  const packages = input?.packages === undefined || input.packages === null ? 1 : input.packages;
  if (typeof packages !== 'number' || !Number.isInteger(packages) || packages < 1 || packages > MAX_PACKAGES) throw new PantryOperationError();
  let packageSize: number | null = null;
  let unit: PantryItemUnit;
  if (input?.packageSize !== undefined && input.packageSize !== null) {
    const size = input.packageSize as { amount?: unknown; unit?: unknown };
    if (typeof size !== 'object' || Array.isArray(size) || Object.keys(size).some((key) => key !== 'amount' && key !== 'unit')) throw new PantryOperationError();
    // One package's size in a weight or volume: a counted unit has no size (refused, never dropped).
    if (typeof size.amount !== 'number' || !Number.isFinite(size.amount) || size.amount <= 0 || size.amount > MAX_PACKAGE_SIZE) throw new PantryOperationError();
    if (typeof size.unit !== 'string' || !MEASURED_UNITS.includes(size.unit)) throw new PantryOperationError();
    if (input.unit !== undefined && input.unit !== null && input.unit !== size.unit) throw new PantryOperationError();
    packageSize = size.amount;
    unit = size.unit as PantryItemUnit;
  } else {
    const counted = input?.unit === undefined || input.unit === null ? 'items' : input.unit;
    if (typeof counted !== 'string' || !isCountUnit(counted)) throw new PantryOperationError();
    unit = counted as PantryItemUnit;
  }
  // An unresolved package: its text and the marker together, and never beside a size.
  const unresolvedGiven = input?.packageText !== undefined && input.packageText !== null;
  if (unresolvedGiven !== (input?.packageUnresolved !== undefined && input.packageUnresolved !== null)) throw new PantryOperationError();
  const packageText = unresolvedGiven ? storedPackageText(input!.packageText) : null;
  if (unresolvedGiven && (!packageText || input!.packageUnresolved !== true || packageSize !== null)) throw new PantryOperationError();
  return {
    scanned,
    batch: {
      name: scanned.name, location: location as PantryItemLocation, unit, packages, packageSize, expiryDate: expiryDate as string | null, barcode: scanned.barcode,
      ...(packageText ? { packageText } : {}),
    },
  };
};

/**
 * Put in pantry (the scan card, SH3-22; recorded as `pantry.restock`, so it has the same
 * Undo, ledger and tablet level): the batch the card describes, written as the Pantry page's
 * add writes it (`pantryBatchFields`, the page's own document builder): into the household's
 * batch with the same merge key (name, shelf, package size, unit and expiry,
 * `findPantryMergeTarget`) when there is one with room, else a new batch with the actor as
 * `addedByUid`. A batch in the older shape, one that needs repair, or one without room for all
 * the packages is never written by the server: a new batch is created beside it (two batches
 * with the same key show on one tile). With "Remember this barcode" on, the product is saved to
 * the library in the same transaction (create-only: a product saved meanwhile is kept, never
 * overwritten), under the same opId, and the result says which (`library`).
 */
export async function putInPantryAs(db: Firestore, householdId: string, input: PantryPutInput, ctx: OperationContext): Promise<PantryRestockResult> {
  const { scanned, batch } = putOf(input);
  const remembered = rememberOf(householdId, input?.remember, input?.barcode, scanned.name, input?.rememberPhoto);
  const pantry = pantryOf(db, householdId);
  return db.runTransaction(async (tx): Promise<PantryRestockResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayFor<PantryRestockResult>(replay, scanned.barcode);
    if (replayed) return replayed;
    const batches = await batchesIn(tx, db, householdId);
    const saved = await rememberRead(tx, db, householdId, remembered);
    const fields = pantryBatchFields(batch);
    const target = findPantryMergeTarget(batches, fields);
    const after = target && !target.legacy && !target.needsRepair ? packagesAfter(target.packages, fields.packages) : null;
    let result: PantryRestockResult;
    let ref: DocumentReference;
    if (target && after !== null) {
      ref = pantry.doc(target.id);
      tx.update(ref, packagesUpdate(target, after, ctx.actor.uid, ctx.now));
      result = { status: 'restocked', itemId: target.id, name: target.name, created: false, before: target.packages, after };
    } else {
      ref = pantry.doc(slugify(fields.name));
      tx.create(ref, { ...fields, addedByUid: ctx.actor.uid, updatedByUid: ctx.actor.uid, updatedAt: Timestamp.fromDate(ctx.now) });
      result = { status: 'restocked', itemId: ref.id, name: fields.name, created: true };
    }
    const library = rememberWrite(tx, db, householdId, remembered, saved, ctx);
    if (library) result = { ...result, library };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, barcode: scanned.barcode }, targetName: result.name });
    return result;
  });
}

/* -------------------------------------------------------------------------- */
/* Undo (WT-20a/b, EH-23): by the original's opId, compare-and-revert          */
/* -------------------------------------------------------------------------- */

/**
 * `library` (a Put in pantry that saved the product to the library, SH3-22): `removed` with the
 * stock, or `kept` because someone used or corrected the product meanwhile.
 */
export type PantryUndoResult = { status: 'undone'; library?: 'removed' | 'kept' } | { status: 'already' } | { status: 'not_applied' };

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

const undoCount = async (db: Firestore, householdId: string, ctx: PantryUndoContext, kind: 'used' | 'restocked'): Promise<PantryUndoResult> => {
  // The photo of a product this Undo removed, deleted after the commit (SH3-23, `removeUndonePhoto`).
  let undonePhoto = null as UndonePhoto | null;
  const outcome = await db.runTransaction(async (tx): Promise<PantryUndoResult> => {
    undonePhoto = null;
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const ref = batchOfEntry(db, householdId, planned);
    const stored = (planned.summary.result ?? {}) as Record<string, unknown>;
    if (stored.status !== kind) throw new OperationError('not_undoable');
    const libraryRef = rememberedRefOf(db, householdId, stored);
    const [snapshot, ledger, product] = await Promise.all([
      tx.get(ref),
      tx.get(ctx.undo.ledgerRef),
      libraryRef ? tx.get(libraryRef) : Promise.resolve(null),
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
    // A product the card saved with this action: removed while still untouched, else kept.
    const library = rememberUndo(tx, product, ledger, ctx.actor.uid);
    if (library === 'removed') undonePhoto = rememberedPhotoOf(householdId, product, stored);
    const result: PantryUndoResult = library ? { status: 'undone', library } : { status: 'undone' };
    ctx.hooks!.finalize(tx, { targetPath: ref.path, summary: { result }, undo: 'reversed', targetName: typeof stored.name === 'string' ? stored.name : null });
    return result;
  });
  if (undonePhoto) await removeUndonePhoto(db, householdId, undonePhoto, ctx.actor.uid);
  return outcome;
};

/** The Undo of a Used up (`pantry.useUp.undo`, a tablet's or a person's): the package back while the batch is untouched since. */
export const undoPantryTakeAs = (db: Firestore, householdId: string, ctx: PantryUndoContext) => undoCount(db, householdId, ctx, 'used');

/** The Undo of a Restock (`pantry.restock.undo`, a tablet's or a person's): the package off, or the new batch deleted, while untouched since. */
export const undoPantryRestockAs = (db: Firestore, householdId: string, ctx: PantryUndoContext) => undoCount(db, householdId, ctx, 'restocked');
