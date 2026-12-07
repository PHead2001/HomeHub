import 'server-only';

import { FieldValue, type DocumentReference, type DocumentSnapshot, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { storedNutrition } from '@/lib/barcode/nutrition';
import {
  MAX_PRODUCT_NAME_LENGTH,
  newProductData,
  parseCardProductFields,
  photoPathAcceptedOnCreate,
  photoUrlAcceptedOnCreate,
  productName,
  type CardProductFields,
} from '@/lib/barcode/library-writes';
import type { OperationContext } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';
import { createdByOperation } from '@/lib/server/op-ledger';
import { libraryPhotoUploadRefOf, ticketPhoto, type RememberPhotoClaim, type UndonePhoto } from '@/lib/server/library-photo-uploads';

// Saving a product to the household library, on the server (docs/modules/barcode-library/
// README.md, "Server operations"; audit BL-19, BL-22, 3 EH-23, SH3-22). One implementation for
// every surface: a person's "Save to library" (src/lib/server/personal-scanner.ts), a wall
// tablet's device action (src/lib/server/device-shopping.ts, `library.save`, PIN level; no
// tablet screen offers it yet), and the scan card's "Remember this barcode", which creates the
// product inside the card action's own transaction (`rememberRead` / `rememberWrite`, used by
// `restockPantryItemAs`'s Put in pantry and `addShoppingItemsAs`). Create-only under the
// normalised barcode id, as the phone's former client transaction was: a product someone saved
// meanwhile is never replaced (`exists`, a no-op in the ledger). The Admin SDK bypasses the
// rules, so the operation re-applies what `validBarcodeItemFields` asks of a create: a name of
// at most 200 characters (the app keeps 120), a photo URL of this household's library folder or
// Open Food Facts (`photoUrlAcceptedOnCreate`), at most 20 allergens and a Nutri-Score of a to
// e, the card fields within their bounds (`parseCardProductFields`), the writer as
// `createdByUid`. No device field is stored on the product (its rules allow none, so phones
// keep editing it); a tablet is recorded in its op ledger.

export type LibrarySaveInput = {
  barcode?: unknown;
  name?: unknown;
  imageUrl?: unknown;
  /** The photo's Storage path (this household's barcode-library folder), so the Library page can clean it up later. */
  imagePath?: unknown;
  allergens?: unknown;
  nutriScore?: unknown;
  /** SH3-22: the scan card's fields (`CardProductFields`). */
  brand?: unknown;
  variant?: unknown;
  packageText?: unknown;
  category?: unknown;
  location?: unknown;
};

export type LibrarySaveResult =
  | { status: 'saved'; productId: string; name: string }
  /** Someone saved this barcode first: their product stays. */
  | { status: 'exists'; productId: string };

/** A product as the server creates it, validated. */
export type LibraryProduct = {
  id: string;
  name: string;
  imageUrl: string;
  imagePath: string | null;
  allergens: string[];
  nutriScore: ReturnType<typeof storedNutrition>['nutriScore'];
  card: CardProductFields;
  /**
   * SH3-23: a wall tablet's photo upload this product takes in the action's transaction (the
   * device layer's claim, never a client URL); its photo fields come from the ticket.
   */
  photoClaim?: RememberPhotoClaim;
};

/** A save's product, checked as the rules check a phone's create (`invalid` otherwise). */
export const libraryProductOf = (householdId: string, input: LibrarySaveInput | null | undefined): LibraryProduct => {
  const normalized = normalizeGtin(input?.barcode);
  if (!normalized.ok) throw new OperationError('invalid');
  const name = typeof input?.name === 'string' ? productName(input.name).slice(0, MAX_PRODUCT_NAME_LENGTH).trim() : '';
  if (!name) throw new OperationError('invalid');
  const imageUrl = input?.imageUrl === undefined || input.imageUrl === null || input.imageUrl === '' ? ''
    : typeof input.imageUrl === 'string' && photoUrlAcceptedOnCreate(householdId, input.imageUrl) ? input.imageUrl : null;
  if (imageUrl === null) throw new OperationError('invalid');
  const imagePath = input?.imagePath === undefined || input.imagePath === null || input.imagePath === '' ? null
    : typeof input.imagePath === 'string' && imageUrl && photoPathAcceptedOnCreate(householdId, input.imagePath) ? input.imagePath : undefined;
  if (imagePath === undefined) throw new OperationError('invalid');
  if (input?.allergens !== undefined && input.allergens !== null && (!Array.isArray(input.allergens) || input.allergens.length > 20)) throw new OperationError('invalid');
  if (input?.nutriScore !== undefined && input.nutriScore !== null && !['a', 'b', 'c', 'd', 'e'].includes(input.nutriScore as string)) throw new OperationError('invalid');
  const { allergens, nutriScore } = storedNutrition({ allergens: input?.allergens ?? undefined, nutriScore: input?.nutriScore ?? undefined });
  const card = parseCardProductFields(input as Record<string, unknown> | null | undefined);
  if (!card) throw new OperationError('invalid');
  return { id: normalized.id, name, imageUrl, imagePath, allergens, nutriScore, card };
};

export const libraryRefOf = (db: Firestore, householdId: string, productId: string): DocumentReference =>
  db.collection('households').doc(householdId).collection('barcode-library').doc(productId);

/** The document a new product is created with (as `newProductData`, plus what the input carried). */
const createData = (product: LibraryProduct, uid: string, now: Date) => ({
  ...newProductData({ name: product.name, photo: product.imageUrl ? { imageUrl: product.imageUrl, ...(product.imagePath ? { imagePath: product.imagePath } : {}) } : null, uid, now }),
  ...(product.allergens.length > 0 ? { allergens: product.allergens } : {}),
  ...(product.nutriScore ? { nutriScore: product.nutriScore } : {}),
  ...product.card,
});

/**
 * Saves a scanned product to the household library as the actor (`library.save`): created
 * under its normalised barcode with the name, the photo (if any), allergens, Nutri-Score and
 * the card fields, and the actor as `createdByUid`; a product already saved under that barcode
 * is left as it is (`exists`). The op ledger's target is the product, so the same opId sent for
 * another barcode is a `conflict`.
 */
export async function saveProductToLibraryAs(
  db: Firestore,
  householdId: string,
  input: LibrarySaveInput,
  ctx: OperationContext,
): Promise<LibrarySaveResult> {
  const product = libraryProductOf(householdId, input);
  const ref = libraryRefOf(db, householdId, product.id);
  return db.runTransaction(async (tx): Promise<LibrarySaveResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) {
      if (replay.targetPath !== ref.path) throw new OperationError('conflict');
      return replay.summary.result as LibrarySaveResult;
    }
    const existing = await tx.get(ref);
    if (existing.exists) {
      const result: LibrarySaveResult = { status: 'exists', productId: product.id };
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, noop: true } });
      return result;
    }
    tx.create(ref, createData(product, ctx.actor.uid, ctx.now));
    const result: LibrarySaveResult = { status: 'saved', productId: product.id, name: product.name };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result }, targetName: product.name });
    return result;
  });
}

/* -------------------------------------------------------------------------- */
/* "Remember this barcode" inside a card action (SH3-22)                      */
/* -------------------------------------------------------------------------- */

/**
 * What a card action did to the library: `saved` (this action created the product) or
 * `exists` (a product was already saved under the barcode: never overwritten; a correction
 * to it is the separate PIN-level `library.update`). Stored in the action's ledger result, so
 * a replay answers the same and its Undo knows whether a product is its own to take back.
 */
export type RememberOutcome = {
  status: 'saved' | 'exists';
  productId: string;
  /**
   * SH3-23, only with a tablet photo claim: `saved` (the product was created with the uploaded
   * photo and the upload ticket was taken in this transaction) or `dropped` (the ticket was gone
   * or expired, or the product was saved already: the photo is not used, and the device layer
   * discards the upload).
   */
  photo?: 'saved' | 'dropped';
};

/** The card's "Remember" input: the product fields besides the barcode and name, which come from the action. */
export type RememberInput = Omit<LibrarySaveInput, 'barcode' | 'name'>;

/**
 * A card action's product to remember (null: the switch is off), checked before the transaction.
 * `photo` (SH3-23): a wall tablet's upload, claimed by the device layer from the card's
 * `photoUpload` reference; a `remember` that names `photoUpload` itself (a personal client) is
 * `invalid`, and so is a claim beside a photo URL or path.
 */
export const rememberOf = (householdId: string, remember: unknown, barcode: unknown, name: string, photo?: RememberPhotoClaim | null): LibraryProduct | null => {
  if (remember === undefined || remember === null || remember === false) return null;
  if (typeof remember !== 'object' || Array.isArray(remember)) throw new OperationError('invalid');
  const extra = remember as Record<string, unknown>;
  // Only the product's own fields: the barcode and name are the action's.
  if ('barcode' in extra || 'name' in extra || 'photoUpload' in extra) throw new OperationError('invalid');
  const product = libraryProductOf(householdId, { ...extra, barcode, name } as LibrarySaveInput);
  if (!photo) return product;
  if (product.imageUrl || product.imagePath) throw new OperationError('invalid');
  return { ...product, photoClaim: photo };
};

/** What a card action read for its product: the library document, and a tablet photo's upload ticket. */
export type RememberSnapshot = { existing: DocumentSnapshot; ticket: DocumentSnapshot | null };

/**
 * READ (in the action's read phase): whether the barcode is free, and the upload ticket of a
 * tablet photo. A ticket of another tablet is `invalid` (a foreign reference); a ticket that is
 * gone (taken, discarded, swept) or expired only leaves the photo out (`rememberWrite`).
 */
export const rememberRead = async (tx: Transaction, db: Firestore, householdId: string, product: LibraryProduct | null): Promise<RememberSnapshot | null> => {
  if (!product) return null;
  const claim = product.photoClaim;
  const [existing, ticket] = await Promise.all([
    tx.get(libraryRefOf(db, householdId, product.id)),
    claim ? tx.get(libraryPhotoUploadRefOf(db, householdId, claim.uploadId)) : Promise.resolve(null),
  ]);
  if (claim && ticket?.exists && ticket.get('deviceId') !== claim.deviceId) throw new OperationError('invalid');
  return { existing, ticket };
};

/** WRITE (in the action's write phase, only when the action itself writes): create-only, never an overwrite. */
export const rememberWrite = (
  tx: Transaction,
  db: Firestore,
  householdId: string,
  product: LibraryProduct | null,
  read: RememberSnapshot | null,
  ctx: OperationContext,
): RememberOutcome | undefined => {
  if (!product || !read) return undefined;
  const claim = product.photoClaim;
  if (read.existing.exists) return { status: 'exists', productId: product.id, ...(claim ? { photo: 'dropped' as const } : {}) };
  let created = product;
  let photo: RememberOutcome['photo'];
  if (claim) {
    // SH3-23: the tablet's upload, taken in this transaction (its ticket deleted), so it belongs
    // to this product only; the URL and path are the ones the server wrote, never the client's.
    const taken = ticketPhoto(read.ticket, householdId, claim, ctx.now.getTime());
    if (taken && read.ticket) {
      created = { ...product, imageUrl: taken.imageUrl, imagePath: taken.imagePath };
      tx.delete(read.ticket.ref);
      photo = 'saved';
    } else {
      photo = 'dropped';
    }
  }
  tx.create(libraryRefOf(db, householdId, product.id), createData(created, ctx.actor.uid, ctx.now));
  return { status: 'saved', productId: product.id, ...(photo ? { photo } : {}) };
};

/** The product an action's stored result says it created (`library.status: 'saved'`), or null. */
export const rememberedRefOf = (db: Firestore, householdId: string, result: Record<string, unknown>): DocumentReference | null => {
  const library = result.library as { status?: unknown; productId?: unknown } | undefined;
  if (!library || library.status !== 'saved' || typeof library.productId !== 'string') return null;
  const normalized = normalizeGtin(library.productId);
  if (!normalized.ok || normalized.id !== library.productId) throw new OperationError('not_undoable');
  return libraryRefOf(db, householdId, library.productId);
};

/**
 * The Undo's library half (WRITE, after every read): the product this action created is
 * deleted only while it is still that document (created in the action's own commit, so not
 * deleted and saved again since), unchanged since (no edit, no scan count, no correction) and
 * created by this person. Otherwise it is kept: someone has used or corrected it meanwhile, and
 * the stock half of the Undo still applies. `removed` / `kept`; undefined when the action
 * created none.
 */
export const rememberUndo = (
  tx: Transaction,
  snapshot: DocumentSnapshot | null,
  ledger: DocumentSnapshot,
  actorUid: string,
): 'removed' | 'kept' | undefined => {
  if (!snapshot) return undefined;
  if (!createdByOperation(snapshot, ledger) || snapshot.get('createdByUid') !== actorUid) return 'kept';
  tx.delete(snapshot.ref);
  return 'removed';
};

/**
 * The photo of a product an Undo removed (`rememberUndo`: `removed`), for its cleanup after the
 * transaction (`removeUndonePhoto`): its managed path, and whether the action's own stored
 * result says it took a tablet upload for it (`library.photo: 'saved'`). Null without a managed photo.
 */
export const rememberedPhotoOf = (householdId: string, snapshot: DocumentSnapshot | null, stored: Record<string, unknown>): UndonePhoto | null => {
  const path = snapshot?.get('imagePath');
  if (typeof path !== 'string' || !photoPathAcceptedOnCreate(householdId, path)) return null;
  const library = stored.library as { photo?: unknown } | undefined;
  return { path, viaTicket: library?.photo === 'saved' };
};
/* -------------------------------------------------------------------------- */
/* Corrections to a saved product (`library.update`, SH3-22)                  */
/* -------------------------------------------------------------------------- */

export type LibraryUpdateInput = {
  barcode?: unknown;
  name?: unknown;
  brand?: unknown;
  variant?: unknown;
  packageText?: unknown;
  category?: unknown;
  location?: unknown;
  allergens?: unknown;
  nutriScore?: unknown;
};

export type LibraryUpdateResult =
  | { status: 'updated'; productId: string; name: string; fields: string[] }
  /** Nothing differed from what is saved: nothing written. */
  | { status: 'unchanged'; productId: string }
  /** No product is saved under the barcode (deleted meanwhile): nothing written. */
  | { status: 'gone'; productId: string };

const CLEARABLE = ['brand', 'variant', 'packageText', 'category', 'location'] as const;

/**
 * A correction's changes: the name (never cleared), the card fields (null or '' clears one),
 * allergens (an array; [] clears) and Nutri-Score (null clears). Fields not given are left as
 * they are. No photo here (the Library page's own edit uploads and cleans photos up).
 */
const correctionOf = (input: LibraryUpdateInput | null | undefined) => {
  const normalized = normalizeGtin(input?.barcode);
  if (!normalized.ok) throw new OperationError('invalid');
  const set: Record<string, unknown> = {};
  const clear: string[] = [];
  if (input?.name !== undefined) {
    const name = typeof input.name === 'string' ? productName(input.name) : '';
    if (!name) throw new OperationError('invalid');
    set.name = name;
  }
  const given = Object.fromEntries(CLEARABLE.filter((key) => input?.[key] !== undefined).map((key) => [key, input![key]]));
  const card = parseCardProductFields(given);
  if (!card) throw new OperationError('invalid');
  for (const key of Object.keys(given) as Array<typeof CLEARABLE[number]>) {
    if (card[key] !== undefined) set[key] = card[key];
    else clear.push(key);
  }
  if (input?.allergens !== undefined) {
    if (!Array.isArray(input.allergens) || input.allergens.length > 20) throw new OperationError('invalid');
    const { allergens } = storedNutrition({ allergens: input.allergens });
    if (allergens.length > 0) set.allergens = allergens;
    else clear.push('allergens');
  }
  if (input?.nutriScore !== undefined) {
    if (input.nutriScore === null) clear.push('nutriScore');
    else if (['a', 'b', 'c', 'd', 'e'].includes(input.nutriScore as string)) set.nutriScore = input.nutriScore;
    else throw new OperationError('invalid');
  }
  if (Object.keys(set).length === 0 && clear.length === 0) throw new OperationError('invalid');
  return { id: normalized.id, set, clear };
};

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Corrects a saved product as the actor (`library.update`; a person with the permission the
 * Library page's edit needs, shopping.edit; on a tablet PIN level, as editing or deleting a
 * saved product is): only the fields given, only those that differ from what is saved now
 * (read in the transaction), never `createdAt` or `createdByUid`. A product deleted meanwhile
 * is `gone` and is never re-created. Recorded in the surface's op ledger by opId (a replay
 * answers the same); there is no Undo: the previous values are not kept (a person corrects again).
 */
export async function updateLibraryProductAs(
  db: Firestore,
  householdId: string,
  input: LibraryUpdateInput,
  ctx: OperationContext,
): Promise<LibraryUpdateResult> {
  const correction = correctionOf(input);
  const ref = libraryRefOf(db, householdId, correction.id);
  return db.runTransaction(async (tx): Promise<LibraryUpdateResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) {
      if (replay.targetPath !== ref.path) throw new OperationError('conflict');
      return replay.summary.result as LibraryUpdateResult;
    }
    const current = await tx.get(ref);
    const noop = (result: LibraryUpdateResult) => {
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, noop: true } });
      return result;
    };
    if (!current.exists) return noop({ status: 'gone', productId: correction.id });
    const update: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(correction.set)) if (!sameValue(current.get(key), value)) update[key] = value;
    for (const key of correction.clear) if (current.get(key) !== undefined) update[key] = FieldValue.delete();
    if (Object.keys(update).length === 0) return noop({ status: 'unchanged', productId: correction.id });
    tx.update(ref, update as FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>);
    const name = typeof update.name === 'string' ? update.name : typeof current.get('name') === 'string' ? current.get('name') as string : 'Saved product';
    const result: LibraryUpdateResult = { status: 'updated', productId: correction.id, name, fields: Object.keys(update).sort() };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result }, targetName: name });
    return result;
  });
}
