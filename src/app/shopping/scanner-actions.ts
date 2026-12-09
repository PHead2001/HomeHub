'use server';

import { timeServerAction } from '@/lib/server/action-timing';
import { AuthorizationError } from '@/lib/server/auth';
import { OperationError } from '@/lib/server/operation-errors';
import {
  PersonalScanError,
  addOneToBatchForMember,
  addPantryStockForMember,
  clearPurchasedItemsForMember,
  addShoppingItemsForMember,
  deletePantryBatchesForMember,
  discardPantryForMember,
  editPantryBatchForMember,
  movePantryBatchesForMember,
  outOfPantryForMember,
  undoPantryDiscardForMember,
  undoPantryOutOfForMember,
  takeOneFromBatchForMember,
  putInPantryForMember,
  editShoppingItemForMember,
  removeShoppingItemForMember,
  tickShoppingItemForMember,
  undoShoppingRemoveForMember,
  undoShoppingTickForMember,
  untickShoppingItemForMember,
  restockPantryItemForMember,
  saveProductToLibraryForMember,
  takePantryItemForMember,
  undoPantryRestockForMember,
  undoPantryTakeForMember,
  undoShoppingAddForMember,
  updateLibraryProductForMember,
} from '@/lib/server/personal-scanner';
import type { PersonalScanRefusal } from '@/lib/scanner/refusals';
import type { CardPutInput, CardRemember, LibraryCorrection } from '@/lib/scanner/card-intents';

// A person's scanner writes (docs/modules/shopping/README.md, "Server operations"; audit 3
// EH-23): the kitchen scan station's Used up, Restock and Add to list, the shopping list's
// scan add, "Save to library", and the scan card's Put in pantry, Add to list and library
// correction (SH3-22). Each authorizes the person (`authorizeMember`, revocation
// aware) and runs the shared operation a wall tablet runs, with the personal op ledger.
// Answers carry a refusal code the client's queue and screens act on (`PersonalScanRefusal`).
// Logic: src/lib/server/personal-scanner.ts. Each call logs one timing line (PF-7,
// `timeServerAction`) as `scanner.<action>` with its outcome code.

export type ScannerActionResult<T> = { ok: true; data: T } | { ok: false; code: PersonalScanRefusal };

type Request = { idToken: string; householdId: string; uid: string; opId: string; queued?: { createdAt: string } };

const run = <T>(action: string, label: string, work: () => Promise<T>): Promise<ScannerActionResult<T>> =>
  timeServerAction(`scanner.${action}`, async (): Promise<ScannerActionResult<T>> => {
    try {
      return { ok: true, data: await work() };
    } catch (error) {
      if (error instanceof AuthorizationError) return { ok: false, code: error.code };
      if (error instanceof OperationError) return { ok: false, code: error.code };
      if (error instanceof PersonalScanError) return { ok: false, code: error.code };
      console.error(`${label} failed`, error instanceof Error ? error.message : String(error));
      return { ok: false, code: 'failed' };
    }
  });

type AddEntry = { name: string; quantity: number; size?: number; sizeUnit?: string; packCount?: number; packageText?: string; packageUnresolved?: true; mergeInto?: string; forceNew?: true; rememberAlias?: true };

export async function addScannedItemsAction(input: Request & { listId: string; entries: AddEntry[]; barcode?: string; imageUrl?: string; selectedCategory?: string; categorize?: 'later'; remember?: CardRemember | null }) {
  return run('addScannedItems', 'Scanner shopping add', () => addShoppingItemsForMember(input));
}

export async function undoScannedAddAction(input: Request) {
  return run('undoScannedAdd', 'Scanner shopping add Undo', () => undoShoppingAddForMember(input));
}

export async function usePantryItemAction(input: Request & { barcode: string; name: string }) {
  return run('usePantryItem', 'Scanner pantry used up', () => takePantryItemForMember(input));
}

export async function undoPantryUseAction(input: Request) {
  return run('undoPantryUse', 'Scanner pantry used up Undo', () => undoPantryTakeForMember(input));
}

export async function restockPantryItemAction(input: Request & { barcode: string; name: string }) {
  return run('restockPantryItem', 'Scanner pantry restock', () => restockPantryItemForMember(input));
}

export async function undoPantryRestockAction(input: Request) {
  return run('undoPantryRestock', 'Scanner pantry restock Undo', () => undoPantryRestockForMember(input));
}

export async function saveProductToLibraryAction(input: Request & { barcode: string; name: string; imageUrl?: string; allergens?: string[]; nutriScore?: string }) {
  return run('saveProductToLibrary', 'Scanner library save', () => saveProductToLibraryForMember(input));
}

// The scan card (SH3-22): Put in pantry is recorded as `pantry.restock` (its Undo is
// undoPantryRestockAction); Add to list is addScannedItemsAction with `remember`.

export async function putScannedInPantryAction(input: Request & CardPutInput) {
  return run('putScannedInPantry', 'Scanner put in pantry', () => putInPantryForMember(input));
}

export async function updateLibraryProductAction(input: Request & LibraryCorrection) {
  return run('updateLibraryProduct', 'Scanner library correction', () => updateLibraryProductForMember(input));
}

// The pantry actions on a chosen batch (SH3-1, SH3-9): the personal callers of the operations
// the wall tablet's Pantry view runs (Used one and +1 recorded as `pantry.useUp` / `pantry.restock`,
// so their Undo is undoPantryUseAction / undoPantryRestockAction; Out of this and Log as
// discarded with their Undo; correct, move and delete without one). The phone's Pantry page sends
// them through the personal offline queue (EH-23; src/lib/shopping/personal-pantry-ops.ts), with
// the Add Item form's pantry.add and the edit form's full edit (shelf, unit, package size).

type Batch = { itemId: string };
type Batches = { itemIds: string[] };

export async function takeOneFromBatchAction(input: Request & Batch) {
  return run('useOneFromBatch', 'Pantry used one', () => takeOneFromBatchForMember(input));
}

export async function addOneToBatchAction(input: Request & Batch) {
  return run('addOneToBatch', 'Pantry one more', () => addOneToBatchForMember(input));
}

export async function outOfPantryAction(input: Request & Batches) {
  return run('outOfPantry', 'Pantry out of this', () => outOfPantryForMember(input));
}

export async function undoPantryOutOfAction(input: Request) {
  return run('undoPantryOutOf', 'Pantry out of this Undo', () => undoPantryOutOfForMember(input));
}

export async function discardPantryAction(input: Request & Batches) {
  return run('discardPantry', 'Pantry discard', () => discardPantryForMember(input));
}

export async function undoPantryDiscardAction(input: Request) {
  return run('undoPantryDiscard', 'Pantry discard Undo', () => undoPantryDiscardForMember(input));
}

export async function editPantryBatchAction(input: Request & Batch & {
  name?: string; packages?: number; expiryDate?: string | null; location?: string; unit?: string; packageSize?: number | null; barcode?: string | null;
}) {
  return run('editPantryBatch', 'Pantry edit', () => editPantryBatchForMember(input));
}

export async function movePantryBatchesAction(input: Request & Batches & { location: string }) {
  return run('movePantryBatches', 'Pantry move', () => movePantryBatchesForMember(input));
}

export async function deletePantryBatchesAction(input: Request & Batches) {
  return run('deletePantryBatches', 'Pantry delete', () => deletePantryBatchesForMember(input));
}

export async function addPantryStockAction(input: Request & {
  name: string; location: string; unit: string; packages: number; packageSize?: number | null; expiryDate?: string | null; barcode?: string | null; packageText?: string | null;
}) {
  return run('addPantryStock', 'Pantry add', () => addPantryStockForMember(input));
}

// The Shopping page's item writes on a phone (EH-23): a tick and its Undo, Not bought, an
// edit from the item sheet, and Remove (shopping.delete) and its Undo. Each is the operation a
// wall tablet runs (src/app/shopping/device-actions.ts), queued on the phone like a scan
// (src/lib/shopping/personal-item-ops.ts). A typed or quick add is addScannedItemsAction.

type Item = { listId: string; itemId: string };

export async function tickShoppingItemAction(input: Request & Item) {
  return run('tickShoppingItem', 'Shopping tick', () => tickShoppingItemForMember(input));
}

export async function undoShoppingTickAction(input: Request) {
  return run('undoShoppingTick', 'Shopping tick Undo', () => undoShoppingTickForMember(input));
}

export async function untickShoppingItemAction(input: Request & Item) {
  return run('untickShoppingItem', 'Shopping not bought', () => untickShoppingItemForMember(input));
}

export async function editShoppingItemAction(input: Request & Item & { name?: string; quantity?: number; category?: string }) {
  return run('editShoppingItem', 'Shopping item edit', () => editShoppingItemForMember(input));
}

export async function removeShoppingItemAction(input: Request & Item) {
  return run('removeShoppingItem', 'Shopping item remove', () => removeShoppingItemForMember(input));
}

export async function undoShoppingRemoveAction(input: Request) {
  return run('undoShoppingRemove', 'Shopping item remove Undo', () => undoShoppingRemoveForMember(input));
}

// "Clear purchased" (EH-23): the confirmed purchased items still purchased, deleted (shopping.delete).
export async function clearPurchasedItemsAction(input: Request & { listId: string; itemIds: string[] }) {
  return run('clearPurchasedItems', 'Shopping clear purchased', () => clearPurchasedItemsForMember(input));
}
