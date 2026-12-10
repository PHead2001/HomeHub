'use server';

import { DeviceActionError } from '@/lib/server/device-errors';
import {
  addShoppingItemsFromTablet,
  tickShoppingItemFromTablet,
  undoShoppingAddFromTablet,
  undoShoppingTickFromTablet,
  untickShoppingItemFromTablet,
  undoShoppingUntickFromTablet,
  editShoppingItemFromTablet,
  undoShoppingEditFromTablet,
  removeShoppingItemFromTablet,
  undoShoppingRemoveFromTablet,
  putAwayFromTablet,
  undoPutAwayFromTablet,
  saveProductToLibraryFromTablet,
  updateLibraryProductFromTablet,
} from '@/lib/server/device-shopping';
import {
  addOneToBatchFromTablet,
  deletePantryBatchesFromTablet,
  discardPantryFromTablet,
  editPantryBatchFromTablet,
  movePantryBatchesFromTablet,
  outOfPantryFromTablet,
  undoPantryDiscardFromTablet,
  undoPantryOutOfFromTablet,
  takeOneFromBatchFromTablet,
  putInPantryFromTablet,
  restockPantryItemFromTablet,
  undoPantryRestockFromTablet,
  undoPantryTakeFromTablet,
  takePantryItemFromTablet,
} from '@/lib/server/device-pantry';
import { lookupBarcodeFromTablet } from '@/lib/server/device-barcode';
import { discardLibraryPhotoFromTablet, uploadLibraryPhotoFromTablet } from '@/lib/server/device-library-photo';
import { clientAddress, trustedProxyHopsFromEnv, UNKNOWN_CLIENT } from '@/lib/devices/client-address';
import type { DeviceRefusal } from '@/lib/devices/action-policy';
import type { CardPutInput, CardRemember, LibraryCorrection } from '@/lib/scanner/card-intents';
import type { TripChoice, TripMode } from '@/lib/shopping/trip-plan';

// Shopping actions a registered wall tablet calls with its own ID token and the selected
// person (docs/modules/devices/README.md, "Device actions: shopping"). Each passes the device
// action gate; results carry a refusal code from section 8.5 that the tablet turns into copy
// (`deviceRefusalResponse`). Logic: src/lib/server/device-shopping.ts.

export type ShoppingDeviceResult<T> = { ok: true; data: T } | { ok: false; code: DeviceRefusal; retryAfterSec?: number };

const requestAddress = async (): Promise<string> => {
  try {
    // Loaded here: the module is also imported outside a request (tests).
    const { headers } = await import('next/headers');
    return clientAddress(await headers(), trustedProxyHopsFromEnv(process.env.HOMEHUB_TRUSTED_PROXY_HOPS));
  } catch {
    return UNKNOWN_CLIENT;
  }
};

const run = async <T>(label: string, work: (address: string) => Promise<T>): Promise<ShoppingDeviceResult<T>> => {
  try {
    return { ok: true, data: JSON.parse(JSON.stringify(await work(await requestAddress()))) as T };
  } catch (error) {
    if (error instanceof DeviceActionError) {
      return { ok: false, code: error.code, ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}) };
    }
    console.error(`${label} failed`, error instanceof Error ? error.message : String(error));
    return { ok: false, code: 'failed' };
  }
};

type Request = { idToken: string; householdId: string; actorUid: string; pinSessionId?: string; opId: string; queued?: { createdAt: string; generation: number } };

export async function addShoppingItemsFromTabletAction(input: Request & {
  listId: string;
  entries: Array<{ name: string; quantity: number; size?: number; sizeUnit?: string; packCount?: number; packageText?: string; packageUnresolved?: true; mergeInto?: string; forceNew?: true; rememberAlias?: true }>;
  /** The scan card's Add to list (SH3-22). */
  barcode?: string;
  imageUrl?: string;
  selectedCategory?: string;
  remember?: CardRemember | null;
  /** SH3-24: sort unfamiliar names into aisles with AI, as the person adding (ignored when queued). */
  sortWithAi?: true;
}) {
  return run('Tablet shopping add', (address) => addShoppingItemsFromTablet(input, { clientAddress: address }));
}

export async function undoShoppingAddFromTabletAction(input: Request) {
  return run('Tablet shopping add Undo', (address) => undoShoppingAddFromTablet(input, { clientAddress: address }));
}

export async function tickShoppingItemFromTabletAction(input: Request & { listId: string; itemId: string }) {
  return run('Tablet shopping tick', (address) => tickShoppingItemFromTablet(input, { clientAddress: address }));
}

export async function undoShoppingTickFromTabletAction(input: Request) {
  return run('Tablet shopping tick Undo', (address) => undoShoppingTickFromTablet(input, { clientAddress: address }));
}

// The cart and the item sheet (SH3-7, SH3-8): Not bought, an edit, Remove and Put away (& clear),
// each face once proven with its Undo. Logic: src/lib/server/device-shopping.ts.

type ItemRequest = Request & { listId: string; itemId: string };

export async function untickShoppingItemFromTabletAction(input: ItemRequest) {
  return run('Tablet shopping not bought', (address) => untickShoppingItemFromTablet(input, { clientAddress: address }));
}

export async function undoShoppingUntickFromTabletAction(input: Request) {
  return run('Tablet shopping not bought Undo', (address) => undoShoppingUntickFromTablet(input, { clientAddress: address }));
}

export async function editShoppingItemFromTabletAction(input: ItemRequest & { name?: string; quantity?: number; category?: string }) {
  return run('Tablet shopping item edit', (address) => editShoppingItemFromTablet(input, { clientAddress: address }));
}

export async function undoShoppingEditFromTabletAction(input: Request) {
  return run('Tablet shopping item edit Undo', (address) => undoShoppingEditFromTablet(input, { clientAddress: address }));
}

export async function removeShoppingItemFromTabletAction(input: ItemRequest) {
  return run('Tablet shopping remove', (address) => removeShoppingItemFromTablet(input, { clientAddress: address }));
}

export async function undoShoppingRemoveFromTabletAction(input: Request) {
  return run('Tablet shopping remove Undo', (address) => undoShoppingRemoveFromTablet(input, { clientAddress: address }));
}

export async function putAwayFromTabletAction(input: Request & { listId: string; mode: TripMode; items: TripChoice[] }) {
  return run('Tablet put away', (address) => putAwayFromTablet(input, { clientAddress: address }));
}

export async function undoPutAwayFromTabletAction(input: Request) {
  return run('Tablet put away Undo', (address) => undoPutAwayFromTablet(input, { clientAddress: address }));
}

// The pantry from the kitchen tablet's scan (BL-20): Used up and Restock with their Undo.
// Logic: src/lib/server/device-pantry.ts.

export async function takePantryItemFromTabletAction(input: Request & { barcode: string; name: string }) {
  return run('Tablet pantry used up', (address) => takePantryItemFromTablet(input, { clientAddress: address }));
}

export async function undoPantryTakeFromTabletAction(input: Request) {
  return run('Tablet pantry used up Undo', (address) => undoPantryTakeFromTablet(input, { clientAddress: address }));
}

export async function restockPantryItemFromTabletAction(input: Request & { barcode: string; name: string }) {
  return run('Tablet pantry restock', (address) => restockPantryItemFromTablet(input, { clientAddress: address }));
}

export async function undoPantryRestockFromTabletAction(input: Request) {
  return run('Tablet pantry restock Undo', (address) => undoPantryRestockFromTablet(input, { clientAddress: address }));
}

// Saving a scanned product to the household library (audit 3 EH-23), PIN level; no tablet
// screen calls it yet. Logic: src/lib/server/library-operations.ts.

export async function saveProductToLibraryFromTabletAction(input: Request & { barcode: string; name: string; imageUrl?: string; allergens?: string[]; nutriScore?: string }) {
  return run('Tablet library save', (address) => saveProductToLibraryFromTablet(input, { clientAddress: address }));
}

// The kitchen tablet's product lookup (SH3-22): the household library, then Open Food Facts.
// Read-only and face level: no opId, nothing written to the household. Open Food Facts being
// down answers `source: 'unavailable'`, not a refusal. Logic: src/lib/server/device-barcode.ts.

export async function lookupBarcodeFromTabletAction(input: { idToken: string; householdId: string; actorUid: string; pinSessionId?: string; barcode: string }) {
  return run('Tablet barcode lookup', (address) => lookupBarcodeFromTablet(input, { clientAddress: address }));
}

// The scan card (SH3-22): Put in pantry (face once proven, recorded as `pantry.restock`, so its
// Undo is undoPantryRestockFromTabletAction) and a correction to a saved product (PIN level).

export async function putInPantryFromTabletAction(input: Request & CardPutInput) {
  return run('Tablet put in pantry', (address) => putInPantryFromTablet(input, { clientAddress: address }));
}

export async function updateLibraryProductFromTabletAction(input: Request & LibraryCorrection) {
  return run('Tablet library correction', (address) => updateLibraryProductFromTablet(input, { clientAddress: address }));
}

// The scan card's optional product photo (SH3-23): the tablet sends the bytes (base64, at most
// 640 KB) and the server checks, re-encodes and stores them, staged until the card's action takes
// the upload (`remember.photoUpload`). Face level, never queued. Logic:
// src/lib/server/device-library-photo.ts.

type PhotoRequest = { idToken: string; householdId: string; actorUid: string; pinSessionId?: string; uploadId: string };

export async function uploadLibraryPhotoFromTabletAction(input: PhotoRequest & { contentType: string; data: string }) {
  return run('Tablet product photo', (address) => uploadLibraryPhotoFromTablet(input, { clientAddress: address }));
}

/** Skip on a card with an uploaded photo: the upload and its photo are removed. */
export async function discardLibraryPhotoFromTabletAction(input: PhotoRequest) {
  return run('Tablet product photo discard', (address) => discardLibraryPhotoFromTablet(input, { clientAddress: address }));
}

// The Pantry view and the Use soon chips (SH3-1, SH3-9): actions on the batch on screen. Used one
// and +1 are `pantry.useUp` / `pantry.restock` (their Undo above); Out of this and Log as discarded
// (face, with Undo); correct, move and delete (PIN, no Undo). Logic: src/lib/server/device-pantry.ts.

type BatchRequest = Request & { itemId: string };
type BatchesRequest = Request & { itemIds: string[] };

export async function takeOneFromBatchFromTabletAction(input: BatchRequest) {
  return run('Tablet pantry used one', (address) => takeOneFromBatchFromTablet(input, { clientAddress: address }));
}

export async function addOneToBatchFromTabletAction(input: BatchRequest) {
  return run('Tablet pantry one more', (address) => addOneToBatchFromTablet(input, { clientAddress: address }));
}

export async function outOfPantryFromTabletAction(input: BatchesRequest) {
  return run('Tablet pantry out of this', (address) => outOfPantryFromTablet(input, { clientAddress: address }));
}

export async function undoPantryOutOfFromTabletAction(input: Request) {
  return run('Tablet pantry out of this Undo', (address) => undoPantryOutOfFromTablet(input, { clientAddress: address }));
}

export async function discardPantryFromTabletAction(input: BatchesRequest) {
  return run('Tablet pantry discard', (address) => discardPantryFromTablet(input, { clientAddress: address }));
}

export async function undoPantryDiscardFromTabletAction(input: Request) {
  return run('Tablet pantry discard Undo', (address) => undoPantryDiscardFromTablet(input, { clientAddress: address }));
}

export async function editPantryBatchFromTabletAction(input: BatchRequest & { name?: string; packages?: number; expiryDate?: string | null }) {
  return run('Tablet pantry edit', (address) => editPantryBatchFromTablet(input, { clientAddress: address }));
}

export async function movePantryBatchesFromTabletAction(input: BatchesRequest & { location: string }) {
  return run('Tablet pantry move', (address) => movePantryBatchesFromTablet(input, { clientAddress: address }));
}

export async function deletePantryBatchesFromTabletAction(input: BatchesRequest) {
  return run('Tablet pantry delete', (address) => deletePantryBatchesFromTablet(input, { clientAddress: address }));
}
