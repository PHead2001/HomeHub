import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { withoutEmails } from '@/lib/devices/without-emails';
import { authorizeDeviceAction, DEVICE_REQUEST_MAX_BYTES, type DeviceAuthority } from '@/lib/server/device-gate';
import { DeviceActionError, asDeviceError } from '@/lib/server/device-errors';
import { deviceOperationContext, deviceUndoContext } from '@/lib/server/operation-context';
import type { DeviceCapability } from '@/lib/devices/action-policy';
import { deviceRememberOf, withPhotoClaim } from '@/lib/server/device-library-photo';
import {
  addOneToBatchAs,
  deletePantryBatchesAs,
  editPantryBatchAs,
  emptyPantryBatchesAs,
  movePantryBatchesAs,
  undoPantryEmptyAs,
  takeOneFromBatchAs,
  type PantryBatchRestockResult,
  type PantryBatchesResult,
  type PantryEditResult,
  type PantryEmptyResult,
  putInPantryAs,
  restockPantryItemAs,
  undoPantryRestockAs,
  undoPantryTakeAs,
  takePantryItemAs,
  type PantryPutInput,
  type PantryRestockResult,
  type PantryUndoResult,
  type PantryUseResult,
} from '@/lib/server/pantry-operations';

// The pantry from a registered wall tablet's scan (docs/modules/devices/README.md, "Device
// actions: pantry"; audit BL-20, BL-21). As the shopping device actions: each passes the
// device action gate (`authorizeDeviceAction`: the tablet, its household and generation, the
// person chosen in "Who's here?", that person's own shopping.edit (the permission the pantry
// rules ask of a phone), the Shopping section switch (`section_off`), the level: face once
// the Undo is proven, never the points PIN), then runs the pantry operation
// (src/lib/server/pantry-operations.ts) with the gate's hooks inside its transaction. The
// request is built here from an allow-list: the barcode and the product name only.

export type DevicePantryRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  opId: unknown;
  queued?: { createdAt: string; generation?: unknown };
};

export type DevicePantryOptions = { clock?: () => Date; clientAddress?: string };

export type ScanIntent = { barcode: unknown; name: unknown };

const sized = (input: unknown) => {
  if (!input || typeof input !== 'object' || exceedsPayloadBudget(input, DEVICE_REQUEST_MAX_BYTES)) throw new DeviceActionError('invalid_input');
};

const authorize = (capability: DeviceCapability, input: DevicePantryRequest, options: DevicePantryOptions) => authorizeDeviceAction({
  idToken: input.idToken as string,
  householdId: input.householdId as string,
  capability,
  actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
  pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
  opId: input.opId as string,
  ...(input.queued && typeof input.queued.createdAt === 'string' ? { queued: { createdAt: input.queued.createdAt, generation: input.queued.generation as number } } : {}),
}, { clientAddress: options.clientAddress, clock: options.clock });

const levelOf = (authority: DeviceAuthority): 'face' | 'pin' => (authority.level === 'pin' ? 'pin' : 'face');

const answer = <T,>(value: T): T => withoutEmails(JSON.parse(JSON.stringify(value)) as T);

const scanOf = (input: ScanIntent) => ({ barcode: input.barcode, name: input.name });

/** `pantry.useUp`: one package of the scanned product out of the pantry, for the selected person. */
export async function takePantryItemFromTablet(input: DevicePantryRequest & ScanIntent, options: DevicePantryOptions = {}): Promise<{ result: PantryUseResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('pantry.useUp', input, options);
  const result = await takePantryItemAs(adminDb, authority.householdId, scanOf(input), deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `pantry.useUp.undo`: by the original's opId only; `changed_since` when the batch changed since. */
export async function undoPantryTakeFromTablet(input: DevicePantryRequest, options: DevicePantryOptions = {}): Promise<PantryUndoResult> {
  sized(input);
  const authority = await authorize('pantry.useUp.undo', input, options);
  return answer(await undoPantryTakeAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

/** `pantry.restock`: one more package (or a new one-item batch) of the scanned product, for the selected person. */
export async function restockPantryItemFromTablet(input: DevicePantryRequest & ScanIntent, options: DevicePantryOptions = {}): Promise<{ result: PantryRestockResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('pantry.restock', input, options);
  const result = await restockPantryItemAs(adminDb, authority.householdId, scanOf(input), deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/**
 * The scan card's Put in pantry (SH3-22) for the selected person, recorded as `pantry.restock`
 * (face once proven, with its Undo `undoPantryRestockFromTablet`): the batch the card
 * describes, and with "Remember this barcode" on the product saved to the library in the same
 * transaction (create-only; correcting a saved product stays PIN level, `library.update`).
 * SH3-23: `remember.photoUpload` names the tablet's own photo upload (`library.photo`), which the
 * product takes in that transaction; an upload it does not take is removed (`withPhotoClaim`).
 */
export async function putInPantryFromTablet(input: DevicePantryRequest & Omit<PantryPutInput, 'rememberPhoto'>, options: DevicePantryOptions = {}): Promise<{ result: PantryRestockResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('pantry.restock', input, options);
  const { remember, claim } = deviceRememberOf(input.remember, authority.deviceId);
  const result = await withPhotoClaim(authority.householdId, claim, () => putInPantryAs(adminDb, authority.householdId, {
    barcode: input.barcode, name: input.name, location: input.location, expiryDate: input.expiryDate, packages: input.packages,
    packageSize: input.packageSize, unit: input.unit, packageText: input.packageText, packageUnresolved: input.packageUnresolved, remember, rememberPhoto: claim,
  }, deviceOperationContext(authority))).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `pantry.restock.undo`: by the original's opId only; `changed_since` when the batch changed since. */
export async function undoPantryRestockFromTablet(input: DevicePantryRequest, options: DevicePantryOptions = {}): Promise<PantryUndoResult> {
  sized(input);
  const authority = await authorize('pantry.restock.undo', input, options);
  return answer(await undoPantryRestockAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

/* The tablet's Pantry view and Use soon chips (SH3-1, SH3-9): actions on the batch on screen. */

/** The chosen batch (a pantry document id). */
export type BatchIntent = { itemId: unknown };
/** The chosen batches (one product's on one shelf). */
export type BatchesIntent = { itemIds: unknown };

/** Used one from the Pantry view: `pantry.useUp` on the chosen batch (its Undo is `undoPantryTakeFromTablet`). */
export async function takeOneFromBatchFromTablet(input: DevicePantryRequest & BatchIntent, options: DevicePantryOptions = {}): Promise<{ result: PantryUseResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('pantry.useUp', input, options);
  const result = await takeOneFromBatchAs(adminDb, authority.householdId, { itemId: input.itemId }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** +1 from the Pantry view: `pantry.restock` on the chosen batch (its Undo is `undoPantryRestockFromTablet`). */
export async function addOneToBatchFromTablet(input: DevicePantryRequest & BatchIntent, options: DevicePantryOptions = {}): Promise<{ result: PantryBatchRestockResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('pantry.restock', input, options);
  const result = await addOneToBatchAs(adminDb, authority.householdId, { itemId: input.itemId }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** Out of this (`pantry.outOf`): the product's batches emptied, for the selected person; "Add to list?" is the tablet's question. */
export async function outOfPantryFromTablet(input: DevicePantryRequest & BatchesIntent, options: DevicePantryOptions = {}): Promise<{ result: PantryEmptyResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('pantry.outOf', input, options);
  const result = await emptyPantryBatchesAs(adminDb, authority.householdId, { itemIds: input.itemIds }, 'used', deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `pantry.outOf.undo`: by the original's opId only; `changed_since` when any emptied batch changed since. */
export async function undoPantryOutOfFromTablet(input: DevicePantryRequest, options: DevicePantryOptions = {}): Promise<PantryUndoResult> {
  sized(input);
  const authority = await authorize('pantry.outOf.undo', input, options);
  return answer(await undoPantryEmptyAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

/** Log as discarded (`pantry.discard`): the batch thrown away, recorded as a discard (not as used), for the selected person. */
export async function discardPantryFromTablet(input: DevicePantryRequest & BatchesIntent, options: DevicePantryOptions = {}): Promise<{ result: PantryEmptyResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('pantry.discard', input, options);
  const result = await emptyPantryBatchesAs(adminDb, authority.householdId, { itemIds: input.itemIds }, 'discarded', deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `pantry.discard.undo`: by the original's opId only; `changed_since` when the batch changed since. */
export async function undoPantryDiscardFromTablet(input: DevicePantryRequest, options: DevicePantryOptions = {}): Promise<PantryUndoResult> {
  sized(input);
  const authority = await authorize('pantry.discard.undo', input, options);
  return answer(await undoPantryEmptyAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

/** `pantry.edit` (PIN): a correction to one batch's name, count or expiry. */
export async function editPantryBatchFromTablet(input: DevicePantryRequest & BatchIntent & { name?: unknown; packages?: unknown; expiryDate?: unknown }, options: DevicePantryOptions = {}): Promise<{ result: PantryEditResult }> {
  sized(input);
  const authority = await authorize('pantry.edit', input, options);
  const result = await editPantryBatchAs(adminDb, authority.householdId, {
    itemId: input.itemId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.packages !== undefined ? { packages: input.packages } : {}),
    ...(input.expiryDate !== undefined ? { expiryDate: input.expiryDate } : {}),
  }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result) };
}

/** `pantry.move` (PIN): the product's batches to another shelf. */
export async function movePantryBatchesFromTablet(input: DevicePantryRequest & BatchesIntent & { location: unknown }, options: DevicePantryOptions = {}): Promise<{ result: PantryBatchesResult }> {
  sized(input);
  const authority = await authorize('pantry.move', input, options);
  const result = await movePantryBatchesAs(adminDb, authority.householdId, { itemIds: input.itemIds, location: input.location }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result) };
}

/** `pantry.delete` (PIN, shopping.delete): the product's batches removed for good. */
export async function deletePantryBatchesFromTablet(input: DevicePantryRequest & BatchesIntent, options: DevicePantryOptions = {}): Promise<{ result: PantryBatchesResult }> {
  sized(input);
  const authority = await authorize('pantry.delete', input, options);
  const result = await deletePantryBatchesAs(adminDb, authority.householdId, { itemIds: input.itemIds }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result) };
}
