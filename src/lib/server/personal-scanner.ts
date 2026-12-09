import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { serverNow } from '@/lib/server/clock';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { authorizeMember, type IdTokenVerifier } from '@/lib/server/auth';
import { personalOperationContext, type OperationContext, type OperationUndoContext } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';
import { assertQueuedFresh, personalLedger } from '@/lib/server/personal-ops';
import type { DeviceCapability } from '@/lib/devices/action-policy';
import {
  addShoppingItemsAs,
  clearPurchasedItemsAs,
  editShoppingItemAs,
  removeShoppingItemAs,
  tickShoppingItemAs,
  undoShoppingAddAs,
  undoShoppingEditAs,
  undoShoppingRemoveAs,
  undoShoppingTickAs,
  undoShoppingUntickAs,
  untickShoppingItemAs,
  type AddExtras,
  type AddResult,
  type ClearResult,
  type ItemEditInput,
  type ItemEditResult,
  type RemoveResult,
  type ShoppingUndoResult,
  type TickResult,
  type UntickResult,
} from '@/lib/server/shopping-item-operations';
import {
  addOneToBatchAs,
  addPantryStockAs,
  deletePantryBatchesAs,
  editPantryBatchAs,
  emptyPantryBatchesAs,
  movePantryBatchesAs,
  undoPantryEmptyAs,
  takeOneFromBatchAs,
  type PantryAddInput,
  type PantryAddResult,
  type PantryBatchRestockResult,
  type PantryBatchesResult,
  type PantryBatchTarget,
  type PantryBatchesTarget,
  type PantryEditInput,
  type PantryEditResult,
  type PantryEmptyResult,
  type PantryMoveInput,
  putInPantryAs,
  restockPantryItemAs,
  takePantryItemAs,
  undoPantryRestockAs,
  undoPantryTakeAs,
  type PantryPutInput,
  type PantryRestockResult,
  type PantryScanInput,
  type PantryUndoResult,
  type PantryUseResult,
} from '@/lib/server/pantry-operations';
import {
  saveProductToLibraryAs,
  updateLibraryProductAs,
  type LibrarySaveInput,
  type LibrarySaveResult,
  type LibraryUpdateInput,
  type LibraryUpdateResult,
} from '@/lib/server/library-operations';

// A person's scanner writes, on the server (docs/modules/shopping/README.md, "Server
// operations"; audit 3 EH-23, EH-10, HH-03, HH-04). The personal counterpart of a wall tablet's
// device actions (src/lib/server/device-shopping.ts, device-pantry.ts): each authorizes the
// person with `authorizeMember` (the ID token verified with revocation checked; an approved,
// current member of the household holding `shopping.edit`, the permission the rules ask of a
// phone for these writes), checks the request names that same account (`wrong_account`: an
// offline entry made under another account is never applied under this one), refuses a queued
// replay older than the ledger can answer for (`stale_intent`), then runs the SAME operation a
// tablet runs, with `personalOperationContext`: the in-transaction re-check (HH-03) and the
// personal op ledger's hooks (src/lib/server/personal-ops.ts) for idempotency by opId and
// Undo. Requests are built here from an allow-list; the adder, the time and the ledger never
// come from the client.

/** Request size budget (as a tablet's). */
export const PERSONAL_REQUEST_MAX_BYTES = 16 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PersonalScanRequest = {
  idToken: unknown;
  householdId: unknown;
  /** The account the intent was made for (a queued entry keeps it); must be the token's. */
  uid: unknown;
  /** The client's idempotency key (a UUID taken once per scan; a resend reuses it). */
  opId: unknown;
  /** A replay from the personal offline queue: when the entry was made (client clock, ISO). */
  queued?: { createdAt?: unknown } | null;
};

/** `clock`: the server clock (`serverNow`: the real time, or the pinned test instant against the emulator, EH-15). */
export type PersonalScanOptions = { clock?: () => Date; verify?: IdTokenVerifier };

/** The request names another account than the one signed in: never applied. */
export class PersonalScanError extends Error {
  constructor(readonly code: 'wrong_account') {
    super(code);
    this.name = 'PersonalScanError';
  }
}

type Authorized = { ctx: OperationContext & { undo?: OperationUndoContext['undo'] }; householdId: string };

/** The permission each personal capability needs (the pantry rules' own: a delete needs shopping.delete); every other one shopping.edit. */
const PERMISSION_OF: Partial<Record<DeviceCapability, 'shopping.edit' | 'shopping.delete'>> = {
  'pantry.delete': 'shopping.delete', 'shopping.remove': 'shopping.delete', 'shopping.clear': 'shopping.delete',
};

const authorize = async (capability: DeviceCapability, input: PersonalScanRequest, options: PersonalScanOptions): Promise<Authorized> => {
  if (!input || typeof input !== 'object' || exceedsPayloadBudget(input, PERSONAL_REQUEST_MAX_BYTES)) throw new OperationError('invalid');
  if (typeof input.opId !== 'string' || !UUID.test(input.opId)) throw new OperationError('invalid');
  const opId = input.opId.toLowerCase();
  const member = await authorizeMember({ idToken: input.idToken, householdId: input.householdId }, PERMISSION_OF[capability] ?? 'shopping.edit', { verify: options.verify });
  if (input.uid !== member.uid) throw new PersonalScanError('wrong_account');
  const now = (options.clock ?? (() => serverNow()))();
  let queuedCreatedAt: string | null = null;
  if (input.queued !== undefined && input.queued !== null) {
    if (typeof input.queued !== 'object' || typeof input.queued.createdAt !== 'string') throw new OperationError('invalid');
    assertQueuedFresh(input.queued.createdAt, now);
    queuedCreatedAt = input.queued.createdAt;
  }
  const ledger = personalLedger({ db: adminDb, householdId: member.householdId, uid: member.uid, capability, opId, now, queuedCreatedAt });
  return { householdId: member.householdId, ctx: personalOperationContext({ uid: member.uid, name: '', recheck: member.recheck }, now, opId, ledger) };
};

const undoContextOf = (ctx: Authorized['ctx']): OperationUndoContext => {
  if (!ctx.undo) throw new OperationError('invalid');
  return ctx as OperationUndoContext;
};

/** Plain JSON answers (ids, counts and names; never an email). */
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export type PersonalAddIntent = { listId: unknown; entries: unknown } & AddExtras;

/**
 * `shopping.add` for a person: entries onto one list (`addShoppingItemsAs`, with the
 * default same-name merge and the optional `mergeInto` / `forceNew` choices), the person as
 * `addedByUid`, the scan's barcode, photo and package size on a new item, the aisle the person
 * chose (`selectedCategory`), the share target's saved link (`sourceUrl`, new items only), and `categorize: 'later'` for the caller's own AI categorisation
 * of names nothing knows (a live send only: a queued replay saves them as `fallback`). The
 * scan card's Add to list (SH3-22) is this add with one entry and, with "Remember this
 * barcode" on, `remember`: the product saved to the library in the same transaction.
 */
export async function addShoppingItemsForMember(input: PersonalScanRequest & PersonalAddIntent, options: PersonalScanOptions = {}): Promise<AddResult> {
  const { ctx, householdId } = await authorize('shopping.add', input, options);
  // A queued replay has no caller waiting to sort it (as an offline typed add): a name nothing
  // knows is saved under Other as `fallback`, never left `pending`.
  const replay = input.queued !== undefined && input.queued !== null;
  return plain(await addShoppingItemsAs(adminDb, householdId, {
    listId: input.listId, entries: input.entries, barcode: input.barcode, imageUrl: input.imageUrl, sourceUrl: input.sourceUrl,
    selectedCategory: input.selectedCategory, categorize: replay && input.categorize === 'later' ? undefined : input.categorize,
    remember: input.remember,
  }, ctx));
}

/** `shopping.add.undo`: by the add's opId only, by the same person, inside the window. */
export async function undoShoppingAddForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<ShoppingUndoResult> {
  const { ctx, householdId } = await authorize('shopping.add.undo', input, options);
  return plain(await undoShoppingAddAs(adminDb, householdId, undoContextOf(ctx)));
}

const scanOf = (input: PantryScanInput): PantryScanInput => ({ barcode: input.barcode, name: input.name });

/** `pantry.useUp`: one package of the scanned product out of the pantry, for the person. */
export async function takePantryItemForMember(input: PersonalScanRequest & PantryScanInput, options: PersonalScanOptions = {}): Promise<PantryUseResult> {
  const { ctx, householdId } = await authorize('pantry.useUp', input, options);
  return plain(await takePantryItemAs(adminDb, householdId, scanOf(input), ctx));
}

/** `pantry.useUp.undo`: by the original's opId only; `changed_since` when the batch changed since. */
export async function undoPantryTakeForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<PantryUndoResult> {
  const { ctx, householdId } = await authorize('pantry.useUp.undo', input, options);
  return plain(await undoPantryTakeAs(adminDb, householdId, undoContextOf(ctx)));
}

/** `pantry.restock`: one more package (or a new one-item batch) of the scanned product, for the person. */
export async function restockPantryItemForMember(input: PersonalScanRequest & PantryScanInput, options: PersonalScanOptions = {}): Promise<PantryRestockResult> {
  const { ctx, householdId } = await authorize('pantry.restock', input, options);
  return plain(await restockPantryItemAs(adminDb, householdId, scanOf(input), ctx));
}

/**
 * The scan card's Put in pantry (SH3-22), recorded as `pantry.restock` (its Undo is
 * `undoPantryRestockForMember`): the batch the card describes (shelf, expiry on the Fridge or
 * Freezer, package count, one package's size), merged as the Pantry page merges, and with
 * "Remember this barcode" on the product saved to the library in the same transaction.
 */
export async function putInPantryForMember(input: PersonalScanRequest & PantryPutInput, options: PersonalScanOptions = {}): Promise<PantryRestockResult> {
  const { ctx, householdId } = await authorize('pantry.restock', input, options);
  return plain(await putInPantryAs(adminDb, householdId, {
    barcode: input.barcode, name: input.name, location: input.location, expiryDate: input.expiryDate, packages: input.packages,
    packageSize: input.packageSize, unit: input.unit, packageText: input.packageText, packageUnresolved: input.packageUnresolved, remember: input.remember,
  }, ctx));
}

/** `pantry.restock.undo`: by the original's opId only; `changed_since` when the batch changed since. */
export async function undoPantryRestockForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<PantryUndoResult> {
  const { ctx, householdId } = await authorize('pantry.restock.undo', input, options);
  return plain(await undoPantryRestockAs(adminDb, householdId, undoContextOf(ctx)));
}

/** `library.save`: a scanned product into the household library, create-only under its barcode. */
export async function saveProductToLibraryForMember(input: PersonalScanRequest & LibrarySaveInput, options: PersonalScanOptions = {}): Promise<LibrarySaveResult> {
  const { ctx, householdId } = await authorize('library.save', input, options);
  return plain(await saveProductToLibraryAs(adminDb, householdId, {
    barcode: input.barcode, name: input.name, imageUrl: input.imageUrl, allergens: input.allergens, nutriScore: input.nutriScore,
  }, ctx));
}

/**
 * `library.update` (SH3-22): a correction to a product saved in the library (name, brand,
 * variant, package text, aisle, shelf, allergens, Nutri-Score), with the permission the Library
 * page's own edit needs (shopping.edit). Only the fields given; never re-creates a deleted
 * product. No Undo.
 */
export async function updateLibraryProductForMember(input: PersonalScanRequest & LibraryUpdateInput, options: PersonalScanOptions = {}): Promise<LibraryUpdateResult> {
  const { ctx, householdId } = await authorize('library.update', input, options);
  return plain(await updateLibraryProductAs(adminDb, householdId, {
    barcode: input.barcode, name: input.name, brand: input.brand, variant: input.variant, packageText: input.packageText,
    category: input.category, location: input.location, allergens: input.allergens, nutriScore: input.nutriScore,
  }, ctx));
}

/*
 * The pantry actions on a chosen batch (SH3-1, SH3-9), the personal side of the wall tablet's
 * Pantry view: the same operations, so a person and a tablet behave the same (proven side by
 * side in tests/server/scanner-ops-parity.test.ts). The phone's Pantry page writes through these
 * (EH-23; src/lib/shopping/personal-pantry-ops.ts), queued like scans, plus the Add Item form's
 * `pantry.add` and the edit form's full `pantry.edit`, which only a person sends.
 */

/** Used one on a chosen batch (recorded as `pantry.useUp`; its Undo is `undoPantryTakeForMember`). */
export async function takeOneFromBatchForMember(input: PersonalScanRequest & PantryBatchTarget, options: PersonalScanOptions = {}): Promise<PantryUseResult> {
  const { ctx, householdId } = await authorize('pantry.useUp', input, options);
  return plain(await takeOneFromBatchAs(adminDb, householdId, { itemId: input.itemId }, ctx));
}

/** +1 on a chosen batch (recorded as `pantry.restock`; its Undo is `undoPantryRestockForMember`). */
export async function addOneToBatchForMember(input: PersonalScanRequest & PantryBatchTarget, options: PersonalScanOptions = {}): Promise<PantryBatchRestockResult> {
  const { ctx, householdId } = await authorize('pantry.restock', input, options);
  return plain(await addOneToBatchAs(adminDb, householdId, { itemId: input.itemId }, ctx));
}

/** Out of this (`pantry.outOf`): the chosen batches emptied, used up. */
export async function outOfPantryForMember(input: PersonalScanRequest & PantryBatchesTarget, options: PersonalScanOptions = {}): Promise<PantryEmptyResult> {
  const { ctx, householdId } = await authorize('pantry.outOf', input, options);
  return plain(await emptyPantryBatchesAs(adminDb, householdId, { itemIds: input.itemIds }, 'used', ctx));
}

/** `pantry.outOf.undo`: by the original's opId only, all or nothing. */
export async function undoPantryOutOfForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<PantryUndoResult> {
  const { ctx, householdId } = await authorize('pantry.outOf.undo', input, options);
  return plain(await undoPantryEmptyAs(adminDb, householdId, undoContextOf(ctx)));
}

/** Log as discarded (`pantry.discard`): the chosen batches emptied, thrown away. */
export async function discardPantryForMember(input: PersonalScanRequest & PantryBatchesTarget, options: PersonalScanOptions = {}): Promise<PantryEmptyResult> {
  const { ctx, householdId } = await authorize('pantry.discard', input, options);
  return plain(await emptyPantryBatchesAs(adminDb, householdId, { itemIds: input.itemIds }, 'discarded', ctx));
}

/** `pantry.discard.undo`: by the original's opId only, all or nothing. */
export async function undoPantryDiscardForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<PantryUndoResult> {
  const { ctx, householdId } = await authorize('pantry.discard.undo', input, options);
  return plain(await undoPantryEmptyAs(adminDb, householdId, undoContextOf(ctx)));
}

/**
 * `pantry.edit`: a correction to one batch's name, count or expiry, or (the Pantry page's edit
 * form) a full edit with its shelf, unit, package size and barcode. No Undo.
 */
export async function editPantryBatchForMember(input: PersonalScanRequest & PantryEditInput, options: PersonalScanOptions = {}): Promise<PantryEditResult> {
  const { ctx, householdId } = await authorize('pantry.edit', input, options);
  return plain(await editPantryBatchAs(adminDb, householdId, {
    itemId: input.itemId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.packages !== undefined ? { packages: input.packages } : {}),
    ...(input.expiryDate !== undefined ? { expiryDate: input.expiryDate } : {}),
    ...(input.location !== undefined ? { location: input.location } : {}),
    ...(input.unit !== undefined ? { unit: input.unit } : {}),
    ...(input.packageSize !== undefined ? { packageSize: input.packageSize } : {}),
    ...(input.barcode !== undefined ? { barcode: input.barcode } : {}),
  }, ctx));
}

/** `pantry.add` (the Add Item form): stock merged into the matching batch or a new one. No Undo. */
export async function addPantryStockForMember(input: PersonalScanRequest & PantryAddInput, options: PersonalScanOptions = {}): Promise<PantryAddResult> {
  const { ctx, householdId } = await authorize('pantry.add', input, options);
  return plain(await addPantryStockAs(adminDb, householdId, {
    name: input.name, location: input.location, unit: input.unit, packages: input.packages,
    packageSize: input.packageSize, expiryDate: input.expiryDate, barcode: input.barcode, packageText: input.packageText,
  }, ctx));
}

/** `pantry.move`: the chosen batches to another shelf. No Undo. */
export async function movePantryBatchesForMember(input: PersonalScanRequest & PantryMoveInput, options: PersonalScanOptions = {}): Promise<PantryBatchesResult> {
  const { ctx, householdId } = await authorize('pantry.move', input, options);
  return plain(await movePantryBatchesAs(adminDb, householdId, { itemIds: input.itemIds, location: input.location }, ctx));
}

/** `pantry.delete` (shopping.delete): the chosen batches removed for good. No Undo. */
export async function deletePantryBatchesForMember(input: PersonalScanRequest & PantryBatchesTarget, options: PersonalScanOptions = {}): Promise<PantryBatchesResult> {
  const { ctx, householdId } = await authorize('pantry.delete', input, options);
  return plain(await deletePantryBatchesAs(adminDb, householdId, { itemIds: input.itemIds }, ctx));
}

/*
 * The Shopping page on a phone (EH-23) and the cart and item sheet (SH3-7, SH3-8): the
 * operations a wall tablet runs, for a person. The phone's ticks, Not bought, item edits and
 * removes go through these (src/lib/shopping/personal-item-ops.ts), queued like scans.
 */

type ItemTarget = { listId: unknown; itemId: unknown };

/**
 * A tick (`shopping.tick`): a needed item into the cart with the person as `purchasedByUid`,
 * the server's time and the opId as `purchaseOpId` (the id its Undo names). An item someone
 * bought first is `already` (their purchase stays); one removed is `gone`.
 */
export async function tickShoppingItemForMember(input: PersonalScanRequest & ItemTarget, options: PersonalScanOptions = {}): Promise<TickResult> {
  const { ctx, householdId } = await authorize('shopping.tick', input, options);
  return plain(await tickShoppingItemAs(adminDb, householdId, { listId: input.listId, itemId: input.itemId }, ctx));
}

/** `shopping.tick.undo`: back to needed, only while the item is still this person's purchase under this tick. */
export async function undoShoppingTickForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<ShoppingUndoResult> {
  const { ctx, householdId } = await authorize('shopping.tick.undo', input, options);
  return plain(await undoShoppingTickAs(adminDb, householdId, undoContextOf(ctx)));
}

/** "Not bought" (`shopping.untick`): a purchased item back on the list; the purchase kept for the Undo. */
export async function untickShoppingItemForMember(input: PersonalScanRequest & ItemTarget, options: PersonalScanOptions = {}): Promise<UntickResult> {
  const { ctx, householdId } = await authorize('shopping.untick', input, options);
  return plain(await untickShoppingItemAs(adminDb, householdId, { listId: input.listId, itemId: input.itemId }, ctx));
}

/** `shopping.untick.undo`: back in the cart as it was, while nobody wrote the item since. */
export async function undoShoppingUntickForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<ShoppingUndoResult> {
  const { ctx, householdId } = await authorize('shopping.untick.undo', input, options);
  return plain(await undoShoppingUntickAs(adminDb, householdId, undoContextOf(ctx)));
}

/** `shopping.editItem`: the changed fields of an item (name, quantity, aisle). */
export async function editShoppingItemForMember(input: PersonalScanRequest & ItemEditInput, options: PersonalScanOptions = {}): Promise<ItemEditResult> {
  const { ctx, householdId } = await authorize('shopping.editItem', input, options);
  return plain(await editShoppingItemAs(adminDb, householdId, {
    listId: input.listId, itemId: input.itemId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
    ...(input.category !== undefined ? { category: input.category } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  }, ctx));
}

/** `shopping.editItem.undo`: every changed field back, while nobody wrote the item since. */
export async function undoShoppingEditForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<ShoppingUndoResult> {
  const { ctx, householdId } = await authorize('shopping.editItem.undo', input, options);
  return plain(await undoShoppingEditAs(adminDb, householdId, undoContextOf(ctx)));
}

/** `shopping.remove` (shopping.delete): the item deleted, kept for the Undo. */
export async function removeShoppingItemForMember(input: PersonalScanRequest & ItemTarget, options: PersonalScanOptions = {}): Promise<RemoveResult> {
  const { ctx, householdId } = await authorize('shopping.remove', input, options);
  return plain(await removeShoppingItemAs(adminDb, householdId, { listId: input.listId, itemId: input.itemId }, ctx));
}

/** `shopping.remove.undo`: the item back as it was, while it is absent and its list exists. */
export async function undoShoppingRemoveForMember(input: PersonalScanRequest, options: PersonalScanOptions = {}): Promise<ShoppingUndoResult> {
  const { ctx, householdId } = await authorize('shopping.remove.undo', input, options);
  return plain(await undoShoppingRemoveAs(adminDb, householdId, undoContextOf(ctx)));
}

/** `shopping.clear` (shopping.delete): the confirmed purchased items still purchased, deleted. No Undo. */
export async function clearPurchasedItemsForMember(input: PersonalScanRequest & { listId: unknown; itemIds: unknown }, options: PersonalScanOptions = {}): Promise<ClearResult> {
  const { ctx, householdId } = await authorize('shopping.clear', input, options);
  return plain(await clearPurchasedItemsAs(adminDb, householdId, { listId: input.listId, itemIds: input.itemIds }, ctx));
}
