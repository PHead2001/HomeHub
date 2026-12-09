import 'server-only';

import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import { isDocId } from '@functions/shared/push-media';
import { slugify } from '@/lib/utils';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { storedPackageText } from '@/lib/shopping/scan';
import { itemNameKey } from '@/lib/shopping/items';
import { SCAN_CREDITS, isAlreadyCredited, scanCreditOf } from '@/lib/shopping/trip-plan';
import { packagesAfter, planRestock, planUsedUp } from '@/lib/barcode/pantry-by-barcode';
import { isDayString, safeTimeZone } from '@functions/shared/calendar';
import {
  MAX_PACKAGES,
  MAX_PACKAGE_SIZE,
  clampPantryName,
  editPackagesLimit,
  editResolvesPackage,
  findPantryMergeTarget,
  isCountUnit,
  pantryBatchFields,
  planBatchEdit,
  planMergeAdd,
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

/** +1 from the tablet's Pantry view: Restock's answers, or the chosen batch removed meanwhile. */
export type PantryBatchRestockResult = PantryRestockResult | { status: 'gone' };

/** The household's batches, an older ISO expiry read as its day in the household's time zone (as the personal page). */
const batchesIn = async (tx: FirebaseFirestore.Transaction, db: Firestore, householdId: string): Promise<PantryBatch[]> => {
  const timeZone = safeTimeZone((await tx.get(db.collection('households').doc(householdId))).get('timeZone'));
  return (await tx.get(pantryOf(db, householdId))).docs.map((doc) => readPantryBatch(doc.id, doc.data(), timeZone));
};

/* -------------------------------------------------------------------------- */
/* The cart: a scan of a purchased item records it (SH3-7)                     */
/* -------------------------------------------------------------------------- */

/**
 * A purchased cart item a scan reliably matches, and its scan credit as read: `room` is what
 * the scan may still record (the item's quantity less the credit so far).
 */
type CartMatch = { creditRef: DocumentReference; purchaseOpId: string; listId: string; itemId: string; before: number; room: number };

/**
 * The purchased item (status purchased, on any of the household's lists) a scan is the
 * purchase of, read in the scan's transaction before any write, or null. Reliable only:
 * exactly one purchased item with the scanned barcode (either form), or, when none has it,
 * exactly one purchased item without a barcode under the same name (`itemNameKey`). An item
 * whose purchase is already in the pantry (a put-away's stamp, or a scan credit as large as its
 * quantity or used by a trip) is not a candidate; one without a purchase id (older) never is.
 * Two candidates are ambiguous: nothing is recorded, and the put-away credits the purchase in full.
 */
const cartMatchIn = async (tx: FirebaseFirestore.Transaction, db: Firestore, householdId: string, scanned: { barcode: string; name: string }): Promise<CartMatch | null> => {
  const house = db.collection('households').doc(householdId);
  const lists = await tx.get(house.collection('shopping-lists'));
  const purchased = (await Promise.all(lists.docs.map((list) => tx.get(list.ref.collection('items').where('status', '==', 'purchased')))))
    .flatMap((query) => query.docs)
    .filter((doc) => isDocId(doc.get('purchaseOpId')) && !isAlreadyCredited(doc.data()));
  const codeOf = (doc: FirebaseFirestore.QueryDocumentSnapshot) => {
    const code = normalizeGtin(doc.get('barcode'));
    return code.ok ? code.id : null;
  };
  const byCode = purchased.filter((doc) => codeOf(doc) === scanned.barcode);
  const key = itemNameKey(scanned.name);
  const candidates = byCode.length > 0 ? byCode
    : key ? purchased.filter((doc) => !doc.get('barcode') && itemNameKey(String(doc.get('name') ?? '')) === key) : [];
  if (candidates.length === 0) return null;
  const credits = await tx.getAll(...candidates.map((doc) => house.collection(SCAN_CREDITS).doc(String(doc.get('purchaseOpId')))));
  const open = candidates.flatMap((doc, index): CartMatch[] => {
    const credit = credits[index];
    if (credit.exists && credit.get('consumedByTripId')) return [];
    const quantity = Number(doc.get('quantity'));
    const before = scanCreditOf(credit.exists ? credit.data() : undefined);
    const room = Number.isInteger(quantity) ? quantity - before : 0;
    return room > 0 ? [{ creditRef: credit.ref, purchaseOpId: String(doc.get('purchaseOpId')), listId: doc.ref.parent.parent!.id, itemId: doc.id, before, room }] : [];
  });
  return open.length === 1 ? open[0] : null;
};

/** What a scan recorded on the cart, kept in its ledger summary for the Undo. */
type CartCredit = { path: string; purchaseOpId: string; quantity: number };

/** The scan credit's write: `packages` more, capped at the item's quantity (so it errs toward the put-away adding the rest). */
const cartCreditWrite = (tx: FirebaseFirestore.Transaction, match: CartMatch | null, packages: number, ctx: OperationContext): CartCredit | null => {
  if (!match) return null;
  const quantity = Math.min(packages, match.room);
  if (quantity <= 0) return null;
  tx.set(match.creditRef, {
    purchaseOpId: match.purchaseOpId,
    listId: match.listId,
    itemId: match.itemId,
    quantity: match.before + quantity,
    consumedByTripId: null,
    updatedByUid: ctx.actor.uid,
    updatedAt: Timestamp.fromDate(ctx.now),
  });
  return { path: match.creditRef.path, purchaseOpId: match.purchaseOpId, quantity };
};

/** The scan credit a ledger entry recorded, or null (none, or out of shape). */
const cartCreditOf = (db: Firestore, householdId: string, value: unknown): { ref: DocumentReference; quantity: number } | null => {
  const credit = value as Partial<CartCredit> | null | undefined;
  const prefix = `households/${householdId}/${SCAN_CREDITS}/`;
  if (!credit || typeof credit.path !== 'string' || !credit.path.startsWith(prefix)) return null;
  const id = credit.path.slice(prefix.length);
  if (!isDocId(id) || !Number.isInteger(credit.quantity) || credit.quantity! <= 0) return null;
  return { ref: db.collection('households').doc(householdId).collection(SCAN_CREDITS).doc(id), quantity: credit.quantity! };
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
    const cart = await cartMatchIn(tx, db, householdId, scanned);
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
      const cartCredit = cartCreditWrite(tx, cart, 1, ctx);
      const result: PantryRestockResult = { status: 'restocked', itemId: batch.id, name: plan.product.name, created: false, before, after };
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, barcode: scanned.barcode, ...(cartCredit ? { cartCredit } : {}) }, targetName: plan.product.name });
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
    const cartCredit = cartCreditWrite(tx, cart, 1, ctx);
    const result: PantryRestockResult = { status: 'restocked', itemId: ref.id, name: fields.name, created: true };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, barcode: scanned.barcode, ...(cartCredit ? { cartCredit } : {}) }, targetName: fields.name });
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
    const cart = await cartMatchIn(tx, db, householdId, scanned);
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
    const cartCredit = cartCreditWrite(tx, cart, fields.packages, ctx);
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, barcode: scanned.barcode, ...(cartCredit ? { cartCredit } : {}) }, targetName: result.name });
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
    const cartCredit = kind === 'restocked' ? cartCreditOf(db, householdId, planned.summary.cartCredit) : null;
    const [snapshot, ledger, product, credit] = await Promise.all([
      tx.get(ref),
      tx.get(ctx.undo.ledgerRef),
      libraryRef ? tx.get(libraryRef) : Promise.resolve(null),
      cartCredit ? tx.get(cartCredit.ref) : Promise.resolve(null),
    ]);
    // A scan that recorded a cart purchase (SH3-7) is undone only while that record still
    // stands unused: once a put-away took it into account (or it is gone), taking the package
    // back would leave the purchase short in the pantry, so it is `changed_since`.
    if (cartCredit && !(credit?.exists && !credit.get('consumedByTripId') && Number(credit.get('quantity')) >= cartCredit.quantity)) {
      throw new OperationError('changed_since');
    }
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
    if (cartCredit && credit) {
      const left = Number(credit.get('quantity')) - cartCredit.quantity;
      if (left > 0) tx.update(cartCredit.ref, { quantity: left, updatedByUid: ctx.actor.uid, updatedAt: Timestamp.fromDate(ctx.now) });
      else tx.delete(cartCredit.ref);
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


/* -------------------------------------------------------------------------- */
/* The pantry view on a wall tablet (SH3-1, SH3-9): actions on a chosen batch  */
/* -------------------------------------------------------------------------- */

// The tablet's Pantry view and its Use soon chips act on the batch on screen, not on a scanned
// product: the batch id the view chose (the product's soonest-expiring batch, as the phone's
// "Used one" picks it, `chooseUsedUpBatch`) is the input, and the ledger replays by it
// (`summary.itemId` / `summary.itemIds`). Used one and +1 record the same results as the scan's
// Used up and Restock (`used` / `restocked` with the batch's count before and after, the batch as
// `targetPath`), so their Undo is `undoPantryTakeAs` / `undoPantryRestockAs` unchanged and they
// are recorded under `pantry.useUp` / `pantry.restock` (the scan card's Put in pantry precedent).
// Out of this and Log as discarded empty the batches (packages 0, never a delete: deleting is PIN
// level, WT-6) with an all-or-nothing Undo; a discard is its own capability, so the ledger tells
// what was thrown away from what was used. Correcting, moving and deleting are PIN level and have
// no Undo. None of these writes a batch in the older shape or one that needs repair (`needs_phone`).

/** At most this many batches in one Out of this, move or delete (a product's batches on one shelf). */
export const MAX_BATCHES_PER_ACTION = 50;

/** One batch the view chose (`itemId`, a pantry document id). */
export type PantryBatchTarget = { itemId?: unknown };
/** Several batches the view chose (one product's, `itemIds`). */
export type PantryBatchesTarget = { itemIds?: unknown };

const batchIdOf = (input: PantryBatchTarget | null | undefined): string => {
  const id = input?.itemId;
  if (typeof id !== 'string' || !isDocId(id)) throw new PantryOperationError();
  return id;
};

const batchIdsOf = (input: PantryBatchesTarget | null | undefined): string[] => {
  const ids = input?.itemIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_BATCHES_PER_ACTION) throw new PantryOperationError();
  if (ids.some((id) => typeof id !== 'string' || !isDocId(id))) throw new PantryOperationError();
  const unique = [...new Set(ids as string[])];
  if (unique.length !== ids.length) throw new PantryOperationError();
  return unique;
};

/** The ledger's replay, for the same batch (or batches) only: an opId sent for others is a conflict. */
const replayForBatches = <T,>(replay: { summary: Record<string, unknown> } | undefined, ids: readonly string[]): T | null => {
  if (!replay) return null;
  const stored = Array.isArray(replay.summary.itemIds) ? replay.summary.itemIds : typeof replay.summary.itemId === 'string' ? [replay.summary.itemId] : null;
  if (!stored || stored.length !== ids.length || stored.some((id, index) => id !== ids[index])) throw new OperationError('conflict');
  return replay.summary.result as T;
};

/** The batch's product on its shelf (same name key and location), for "how many are left". */
const productOf = (batches: readonly PantryBatch[], batch: PantryBatch) =>
  batches.filter((entry) => entry.nameKey === batch.nameKey && entry.location === batch.location && !entry.needsRepair);

/**
 * Used one (`pantry.useUp`, the view's form): one package out of the chosen batch, for the actor.
 * A batch gone or already empty is `not_stocked` and one in the older shape `needs_phone` (no-ops
 * in the ledger). The answer is the scan's: `remaining` across the product's batches on that
 * shelf, `askAddToList` at zero (D-8: the tablet asks; nothing is added here).
 */
export async function takeOneFromBatchAs(db: Firestore, householdId: string, input: PantryBatchTarget, ctx: OperationContext): Promise<PantryUseResult> {
  const itemId = batchIdOf(input);
  const pantry = pantryOf(db, householdId);
  return db.runTransaction(async (tx): Promise<PantryUseResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayForBatches<PantryUseResult>(replay, [itemId]);
    if (replayed) return replayed;
    const batches = await batchesIn(tx, db, householdId);
    const batch = batches.find((entry) => entry.id === itemId);
    const noop = (result: PantryUseResult) => {
      ctx.hooks?.finalize(tx, { targetPath: pantry.doc(itemId).path, summary: { result, itemId, noop: true } });
      return result;
    };
    if (!batch) return noop({ status: 'not_stocked', name: '' });
    const after = packagesAfter(batch.packages, -1);
    if (batch.legacy || batch.needsRepair) return noop({ status: 'needs_phone', name: batch.name });
    if (batch.packages <= 0 || after === null) return noop({ status: 'not_stocked', name: batch.name });
    const ref = pantry.doc(batch.id);
    tx.update(ref, packagesUpdate(batch, after, ctx.actor.uid, ctx.now));
    const remaining = productOf(batches, batch).reduce((sum, entry) => sum + Math.max(0, entry.packages), 0) - 1;
    const result: PantryUseResult = { status: 'used', itemId: batch.id, name: batch.name, before: batch.packages, after, remaining: Math.max(0, remaining), askAddToList: remaining <= 0 };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, itemId }, targetName: batch.name });
    return result;
  });
}

/**
 * +1 (`pantry.restock`, the view's form): one more package of the chosen batch, for the actor. A
 * batch gone is `gone`; one full (10,000, the rules' bound), in the older shape or needing repair
 * is `needs_phone` (no-ops in the ledger).
 */
export async function addOneToBatchAs(db: Firestore, householdId: string, input: PantryBatchTarget, ctx: OperationContext): Promise<PantryBatchRestockResult> {
  const itemId = batchIdOf(input);
  const pantry = pantryOf(db, householdId);
  const ref = pantry.doc(itemId);
  return db.runTransaction(async (tx): Promise<PantryBatchRestockResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayForBatches<PantryBatchRestockResult>(replay, [itemId]);
    if (replayed) return replayed;
    const snapshot = await tx.get(ref);
    const noop = (result: PantryBatchRestockResult) => {
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, itemId, noop: true } });
      return result;
    };
    if (!snapshot.exists) return noop({ status: 'gone' });
    const timeZone = safeTimeZone((await tx.get(db.collection('households').doc(householdId))).get('timeZone'));
    const batch = readPantryBatch(snapshot.id, snapshot.data(), timeZone);
    const after = packagesAfter(batch.packages, 1);
    if (batch.legacy || batch.needsRepair || after === null) return noop({ status: 'needs_phone', name: batch.name });
    tx.update(ref, packagesUpdate(batch, after, ctx.actor.uid, ctx.now));
    const result: PantryRestockResult = { status: 'restocked', itemId: batch.id, name: batch.name, created: false, before: batch.packages, after };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, itemId }, targetName: batch.name });
    return result;
  });
}

/** Why batches were emptied: used up (Out of this) or thrown away (Log as discarded). */
export type PantryEmptyReason = 'used' | 'discarded';

export type PantryEmptyResult =
  | { status: 'emptied'; reason: PantryEmptyReason; name: string; batches: Array<{ itemId: string; before: number }>; askAddToList: boolean }
  /** Nothing of these batches is left (gone, or already empty). */
  | { status: 'not_stocked'; name: string }
  | { status: 'needs_phone'; name: string };

/**
 * Out of this (`pantry.outOf`, reason `used`: every stocked batch of a product on its shelf) and
 * Log as discarded (`pantry.discard`, reason `discarded`: the batch thrown away, often an expired
 * one): the chosen batches' packages to 0 in one transaction, for the actor. The documents stay
 * (the phone's page removes an emptied batch after a minute; deleting is PIN level); batches gone
 * or already empty are skipped; any batch in the older shape or needing repair leaves all of them
 * to a phone (`needs_phone`). `askAddToList` when the product has nothing left on that shelf.
 */
export async function emptyPantryBatchesAs(db: Firestore, householdId: string, input: PantryBatchesTarget, reason: PantryEmptyReason, ctx: OperationContext): Promise<PantryEmptyResult> {
  const itemIds = batchIdsOf(input);
  const pantry = pantryOf(db, householdId);
  return db.runTransaction(async (tx): Promise<PantryEmptyResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayForBatches<PantryEmptyResult>(replay, itemIds);
    if (replayed) return replayed;
    const batches = await batchesIn(tx, db, householdId);
    const chosen = itemIds.map((id) => batches.find((entry) => entry.id === id)).filter((entry): entry is PantryBatch => Boolean(entry));
    const name = chosen[0]?.name ?? '';
    const noop = (result: PantryEmptyResult) => {
      ctx.hooks?.finalize(tx, { targetPath: pantry.doc(itemIds[0]).path, summary: { result, itemIds, noop: true } });
      return result;
    };
    if (chosen.some((batch) => batch.legacy || batch.needsRepair)) return noop({ status: 'needs_phone', name });
    const stocked = chosen.filter((batch) => batch.packages > 0);
    if (stocked.length === 0) return noop({ status: 'not_stocked', name });
    for (const batch of stocked) tx.update(pantry.doc(batch.id), packagesUpdate(batch, 0, ctx.actor.uid, ctx.now));
    const emptied = new Set(stocked.map((batch) => batch.id));
    const left = productOf(batches, stocked[0]).filter((entry) => !emptied.has(entry.id)).reduce((sum, entry) => sum + Math.max(0, entry.packages), 0);
    const result: PantryEmptyResult = {
      status: 'emptied', reason, name: stocked[0].name, batches: stocked.map((batch) => ({ itemId: batch.id, before: batch.packages })), askAddToList: left === 0,
    };
    ctx.hooks?.finalize(tx, { targetPath: pantry.doc(stocked[0].id).path, summary: { result, itemIds }, targetName: stocked[0].name });
    return result;
  });
}

/**
 * The Undo of Out of this or Log as discarded (`pantry.outOf.undo`, `pantry.discard.undo`): every
 * emptied batch gets its packages back, all or nothing, while each is untouched since (its last
 * write is the action's own and it still holds 0): any change since, by anyone, or a batch the
 * phone's page removed meanwhile, is `changed_since` and nothing is written (WT-20b).
 */
export async function undoPantryEmptyAs(db: Firestore, householdId: string, ctx: PantryUndoContext): Promise<PantryUndoResult> {
  return db.runTransaction(async (tx): Promise<PantryUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const stored = (planned.summary.result ?? {}) as Record<string, unknown>;
    if (stored.status !== 'emptied' || !Array.isArray(stored.batches) || stored.batches.length === 0) throw new OperationError('not_undoable');
    const emptied = (stored.batches as Array<Record<string, unknown>>).map((entry) => {
      const id = entry.itemId;
      if (typeof id !== 'string' || !isDocId(id) || typeof entry.before !== 'number') throw new OperationError('not_undoable');
      return { ref: pantryOf(db, householdId).doc(id), before: entry.before };
    });
    const ledger = await tx.get(ctx.undo.ledgerRef);
    const snapshots = await Promise.all(emptied.map((entry) => tx.get(entry.ref)));
    if (snapshots.some((snapshot) => !untouchedSince(snapshot, ledger, 0))) throw new OperationError('changed_since');
    emptied.forEach((entry, index) => {
      tx.update(entry.ref, packagesUpdate({ unit: snapshots[index].get('unit') as PantryBatch['unit'] }, entry.before, ctx.actor.uid, ctx.now));
    });
    const result: PantryUndoResult = { status: 'undone' };
    ctx.hooks!.finalize(tx, { targetPath: emptied[0].ref.path, summary: { result }, undo: 'reversed', targetName: typeof stored.name === 'string' ? stored.name : null });
    return result;
  });
}

/* PIN level: correct, move and delete (no Undo; WT-6: permanent deletes need a PIN) */

/**
 * A correction to one batch (`pantry.edit`): any of `name` (1 to 120 characters, as the rules),
 * `packages` (a whole 1 to 10,000) and `expiryDate` (a real `YYYY-MM-DD` day, or null for none).
 * The shelf changes through `pantry.move`; the unit and package size are a full edit's (below).
 *
 * A full edit (the Pantry page's edit form, EH-23) gives `unit` and with it every field of the
 * batch: `name`, `location`, `unit`, `packages` (a whole 0 to 10,000, or up to an older
 * batch's stored count above 10,000, which is then split as the page split it: `planBatchEdit`),
 * `packageSize` (one package's size for a weight or volume, or null) and `expiryDate`, and an
 * optional `barcode`. It rewrites the batch from those fields as the page's form saved it, so
 * it also upgrades a batch in the older shape and repairs one that needs it.
 */
export type PantryEditInput = PantryBatchTarget & {
  name?: unknown;
  packages?: unknown;
  expiryDate?: unknown;
  location?: unknown;
  unit?: unknown;
  packageSize?: unknown;
  barcode?: unknown;
};

export type PantryEditResult =
  /** `at`: the server's stamp of this write (ms; the batch's `updatedAt`), by which a phone's overlay recognises it. */
  | { status: 'saved'; itemId: string; name: string; itemIds?: string[]; at: number }
  | { status: 'gone' }
  | { status: 'needs_phone'; name: string };

const ALL_UNITS: readonly string[] = [...pantryItemUnitCategories.Weight, ...pantryItemUnitCategories.Volume, ...pantryItemUnitCategories.Count];

const expiryOf = (day: unknown): string | null => {
  if (day === null) return null;
  if (!isDayString(day) || !realDay(day)) throw new PantryOperationError();
  return day;
};

/** A barcode a form keeps on the batch (as the page's form: at most 128 characters), or null. */
const formBarcodeOf = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 128) throw new PantryOperationError();
  return value.trim() || null;
};

/** One package's size for a weight or volume (null: unknown); a counted unit has none. */
const formSizeOf = (unit: string, value: unknown): number | null => {
  if (isCountUnit(unit) || value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_PACKAGE_SIZE) throw new PantryOperationError();
  return value;
};

type FullEdit = { name: string; location: PantryItemLocation; unit: PantryItemUnit; packages: number; packageSize: number | null; expiryDate: string | null; barcode?: string | null };

const fullEditOf = (input: PantryEditInput): FullEdit => {
  const name = typeof input.name === 'string' ? clampPantryName(input.name) : '';
  if (!name) throw new PantryOperationError();
  if (!(LOCATIONS as readonly unknown[]).includes(input.location)) throw new PantryOperationError();
  if (typeof input.unit !== 'string' || !ALL_UNITS.includes(input.unit)) throw new PantryOperationError();
  const packages = input.packages;
  // The upper bound is checked against the stored batch (`editPackagesLimit`).
  if (typeof packages !== 'number' || !Number.isInteger(packages) || packages < 0) throw new PantryOperationError();
  if (input.expiryDate === undefined) throw new PantryOperationError();
  return {
    name,
    location: input.location as PantryItemLocation,
    unit: input.unit as PantryItemUnit,
    packages,
    packageSize: formSizeOf(input.unit, input.packageSize),
    expiryDate: expiryOf(input.expiryDate),
    ...(input.barcode !== undefined ? { barcode: formBarcodeOf(input.barcode) } : {}),
  };
};

const editOf = (input: PantryEditInput | null | undefined) => {
  const itemId = batchIdOf(input);
  if (input?.unit !== undefined) return { itemId, full: fullEditOf(input), changes: null };
  const changes: { name?: string; packages?: number; expiryDate?: string | null } = {};
  if (input?.location !== undefined || input?.packageSize !== undefined || input?.barcode !== undefined) throw new PantryOperationError();
  if (input?.name !== undefined) {
    const name = typeof input.name === 'string' ? clampPantryName(input.name) : '';
    if (!name) throw new PantryOperationError();
    changes.name = name;
  }
  if (input?.packages !== undefined) {
    const packages = input.packages;
    if (typeof packages !== 'number' || !Number.isInteger(packages) || packages < 1 || packages > MAX_PACKAGES) throw new PantryOperationError();
    changes.packages = packages;
  }
  if (input?.expiryDate !== undefined) changes.expiryDate = expiryOf(input.expiryDate);
  if (Object.keys(changes).length === 0) throw new PantryOperationError();
  return { itemId, full: null, changes };
};

/**
 * `pantry.edit`: the given fields of one batch, rebuilt with the Pantry page's builder
 * (`pantryBatchFields`). A correction leaves a batch in the older shape or needing repair to a
 * full edit (`needs_phone`); a full edit rewrites it (`planBatchEdit`: a count above 10,000
 * split across new batches of the same product, written with it), and a real package size
 * resolves a scanned package kept as written (its text and marker removed, `editResolvesPackage`).
 */
export async function editPantryBatchAs(db: Firestore, householdId: string, input: PantryEditInput, ctx: OperationContext): Promise<PantryEditResult> {
  const { itemId, full, changes } = editOf(input);
  const pantry = pantryOf(db, householdId);
  const ref = pantry.doc(itemId);
  return db.runTransaction(async (tx): Promise<PantryEditResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayForBatches<PantryEditResult>(replay, [itemId]);
    if (replayed) return replayed;
    const snapshot = await tx.get(ref);
    const noop = (result: PantryEditResult) => {
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, itemId, noop: true } });
      return result;
    };
    if (!snapshot.exists) return noop({ status: 'gone' });
    const timeZone = safeTimeZone((await tx.get(db.collection('households').doc(householdId))).get('timeZone'));
    const batch = readPantryBatch(snapshot.id, snapshot.data(), timeZone);
    const touched = { updatedByUid: ctx.actor.uid, updatedAt: Timestamp.fromDate(ctx.now) };
    if (full) {
      if (full.packages > editPackagesLimit(batch)) throw new PantryOperationError();
      const edited: PantryBatchInput = {
        name: full.name, location: full.location, unit: full.unit, packages: full.packages, packageSize: full.packageSize, expiryDate: full.expiryDate,
        barcode: full.barcode !== undefined ? full.barcode : batch.barcode,
      };
      const plan = planBatchEdit(edited);
      const resolved = editResolvesPackage(edited) ? { packageText: FieldValue.delete(), packageUnresolved: FieldValue.delete() } : {};
      tx.update(ref, { ...plan.fields, ...resolved, ...touched });
      const extra = plan.newBatches.map((fields) => {
        const created = pantry.doc(slugify(fields.name));
        tx.create(created, { ...fields, addedByUid: ctx.actor.uid, ...touched });
        return created.id;
      });
      const result: PantryEditResult = { status: 'saved', itemId, name: plan.fields.name, ...(extra.length > 0 ? { itemIds: [itemId, ...extra] } : {}), at: ctx.now.getTime() };
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, itemId }, targetName: plan.fields.name });
      return result;
    }
    if (batch.legacy || batch.needsRepair) return noop({ status: 'needs_phone', name: batch.name });
    const fields = pantryBatchFields({
      name: changes.name ?? batch.name, location: batch.location, unit: batch.unit, packages: changes.packages ?? batch.packages,
      packageSize: batch.packageSize, expiryDate: changes.expiryDate !== undefined ? changes.expiryDate : batch.expiryDate,
    });
    tx.update(ref, {
      name: fields.name, nameKey: fields.nameKey, packages: fields.packages, quantity: fields.quantity, expiryDate: fields.expiryDate, ...touched,
    });
    const result: PantryEditResult = { status: 'saved', itemId, name: fields.name, at: ctx.now.getTime() };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, itemId }, targetName: fields.name });
    return result;
  });
}

export type PantryMoveInput = PantryBatchesTarget & { location?: unknown };
export type PantryBatchesResult =
  | { status: 'moved'; name: string; count: number; location: PantryItemLocation }
  | { status: 'deleted'; name: string; count: number }
  | { status: 'gone' };

/** `pantry.move`: the chosen batches (one product's) to another shelf, as the phone's `moveBatches`. Batches gone are skipped. */
export async function movePantryBatchesAs(db: Firestore, householdId: string, input: PantryMoveInput, ctx: OperationContext): Promise<PantryBatchesResult> {
  const itemIds = batchIdsOf(input);
  const location = input?.location;
  if (!(LOCATIONS as readonly unknown[]).includes(location)) throw new PantryOperationError();
  const pantry = pantryOf(db, householdId);
  return db.runTransaction(async (tx): Promise<PantryBatchesResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayForBatches<PantryBatchesResult>(replay, itemIds);
    if (replayed) return replayed;
    const snapshots = (await Promise.all(itemIds.map((id) => tx.get(pantry.doc(id))))).filter((snapshot) => snapshot.exists);
    if (snapshots.length === 0) {
      const result: PantryBatchesResult = { status: 'gone' };
      ctx.hooks?.finalize(tx, { targetPath: pantry.doc(itemIds[0]).path, summary: { result, itemIds, noop: true } });
      return result;
    }
    for (const snapshot of snapshots) tx.update(snapshot.ref, { location, updatedByUid: ctx.actor.uid, updatedAt: Timestamp.fromDate(ctx.now) });
    const name = String(snapshots[0].get('name') ?? '');
    const result: PantryBatchesResult = { status: 'moved', name, count: snapshots.length, location: location as PantryItemLocation };
    ctx.hooks?.finalize(tx, { targetPath: snapshots[0].ref.path, summary: { result, itemIds }, targetName: name });
    return result;
  });
}

/** `pantry.delete`: the chosen batches removed for good (PIN level, shopping.delete; no Undo). Batches gone are skipped. */
export async function deletePantryBatchesAs(db: Firestore, householdId: string, input: PantryBatchesTarget, ctx: OperationContext): Promise<PantryBatchesResult> {
  const itemIds = batchIdsOf(input);
  const pantry = pantryOf(db, householdId);
  return db.runTransaction(async (tx): Promise<PantryBatchesResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayForBatches<PantryBatchesResult>(replay, itemIds);
    if (replayed) return replayed;
    const snapshots = (await Promise.all(itemIds.map((id) => tx.get(pantry.doc(id))))).filter((snapshot) => snapshot.exists);
    if (snapshots.length === 0) {
      const result: PantryBatchesResult = { status: 'gone' };
      ctx.hooks?.finalize(tx, { targetPath: pantry.doc(itemIds[0]).path, summary: { result, itemIds, noop: true } });
      return result;
    }
    for (const snapshot of snapshots) tx.delete(snapshot.ref);
    const name = String(snapshots[0].get('name') ?? '');
    const result: PantryBatchesResult = { status: 'deleted', name, count: snapshots.length };
    ctx.hooks?.finalize(tx, { targetPath: snapshots[0].ref.path, summary: { result, itemIds }, targetName: name });
    return result;
  });
}

/* -------------------------------------------------------------------------- */
/* The Pantry page's Add Item form (EH-23)                                     */
/* -------------------------------------------------------------------------- */

/**
 * The Add Item form's stock (`pantry.add`): what the form saved, checked as the pantry rules
 * check a phone's batch: `name`, `location`, `unit`, `packages` (a whole 1 to 10,000),
 * `packageSize` (one package of a weight or volume, or null), `expiryDate` (a real day or null,
 * on any shelf, as the form allows) and an optional `barcode` (a scan that filled the form in).
 */
export type PantryAddInput = {
  name?: unknown;
  location?: unknown;
  unit?: unknown;
  packages?: unknown;
  packageSize?: unknown;
  expiryDate?: unknown;
  barcode?: unknown;
  /** An unresolved package as written (1 to 80 characters, never with a `packageSize`): One more's overflow of such a batch. */
  packageText?: unknown;
};

export type PantryAddResult = {
  status: 'added';
  name: string;
  /** The batches written: the one merged into first (when `merged`), then each new one. */
  itemIds: string[];
  /** Some of the packages went into an existing batch with the same merge key. */
  merged: boolean;
  packages: number;
  /** The server's stamp of this write (ms; the batches' `updatedAt`): a batch written at or after it has the add. */
  at: number;
};

const addInputOf = (input: PantryAddInput | null | undefined): PantryBatchInput => {
  const name = typeof input?.name === 'string' ? clampPantryName(input.name) : '';
  if (!name) throw new PantryOperationError();
  if (!(LOCATIONS as readonly unknown[]).includes(input?.location)) throw new PantryOperationError();
  if (typeof input?.unit !== 'string' || !ALL_UNITS.includes(input.unit)) throw new PantryOperationError();
  const packages = input.packages;
  if (typeof packages !== 'number' || !Number.isInteger(packages) || packages < 1 || packages > MAX_PACKAGES) throw new PantryOperationError();
  const packageSize = formSizeOf(input.unit, input.packageSize);
  const textGiven = input.packageText !== undefined && input.packageText !== null;
  const packageText = textGiven ? storedPackageText(input.packageText) : null;
  if (textGiven && (!packageText || packageSize !== null)) throw new PantryOperationError();
  return {
    name,
    location: input.location as PantryItemLocation,
    unit: input.unit as PantryItemUnit,
    packages,
    packageSize,
    expiryDate: input.expiryDate === undefined ? null : expiryOf(input.expiryDate),
    barcode: formBarcodeOf(input.barcode),
    ...(packageText ? { packageText } : {}),
  };
};

/** The ledger's replay, for the same stock only (an opId sent for another name is a conflict). */
const replayForName = <T,>(replay: { summary: Record<string, unknown> } | undefined, name: string): T | null => {
  if (!replay) return null;
  if (replay.summary.name !== name) throw new OperationError('conflict');
  return replay.summary.result as T;
};

/**
 * `pantry.add`: the form's stock into the household's pantry, as the Pantry page's add saved it
 * and as the scan card's Put in pantry does: into the batch with the same merge key (name,
 * shelf, unit, package size and expiry; `findPantryMergeTarget`, read in this transaction, so
 * a queued add replayed later merges only into what matches then) up to its 10,000 packages,
 * the rest as new batches of the same product (`planMergeAdd`); a new batch when nothing
 * matches, or when the match is in the older shape or needs repair (never written here). No
 * Undo (the form has none).
 */
export async function addPantryStockAs(db: Firestore, householdId: string, input: PantryAddInput, ctx: OperationContext): Promise<PantryAddResult> {
  const batch = addInputOf(input);
  const pantry = pantryOf(db, householdId);
  return db.runTransaction(async (tx): Promise<PantryAddResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    const replayed = replayForName<PantryAddResult>(replay, batch.name);
    if (replayed) return replayed;
    const batches = await batchesIn(tx, db, householdId);
    const fields = pantryBatchFields(batch);
    const target = findPantryMergeTarget(batches, fields);
    const touched = { updatedByUid: ctx.actor.uid, updatedAt: Timestamp.fromDate(ctx.now) };
    const create = (created: ReturnType<typeof pantryBatchFields>) => {
      const ref = pantry.doc(slugify(created.name));
      tx.create(ref, { ...created, addedByUid: ctx.actor.uid, ...touched });
      return ref.id;
    };
    const itemIds: string[] = [];
    let merged = false;
    if (target && !target.legacy && !target.needsRepair) {
      const plan = planMergeAdd(target.packages, batch);
      if (plan.toTarget > 0) {
        tx.update(pantry.doc(target.id), packagesUpdate(target, target.packages + plan.toTarget, ctx.actor.uid, ctx.now));
        itemIds.push(target.id);
        merged = true;
      }
      for (const extra of plan.newBatches) itemIds.push(create(extra));
    } else {
      itemIds.push(create(fields));
    }
    const result: PantryAddResult = { status: 'added', name: merged && target ? target.name : fields.name, itemIds, merged, packages: fields.packages, at: ctx.now.getTime() };
    ctx.hooks?.finalize(tx, { targetPath: pantry.doc(itemIds[0]).path, summary: { result, name: batch.name }, targetName: result.name });
    return result;
  });
}
