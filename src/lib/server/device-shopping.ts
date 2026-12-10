import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { withoutEmails } from '@/lib/devices/without-emails';
import { authorizeDeviceAction, DEVICE_REQUEST_MAX_BYTES, householdRefOf, type DeviceAuthority } from '@/lib/server/device-gate';
import { opRef } from '@/lib/server/device-ops';
import { runTabletAi } from '@/lib/server/device-ai';
import type { AiQuotaLimits } from '@/lib/server/ai-quota';
import { HomeHubAiError } from '@/ai/errors';
import { categorizeGroceryItemsFlow } from '@/ai/tasks/categorize-grocery-items';
import { itemNameKey } from '@/lib/shopping/items';
import type { TabletAiOutcome } from '@/lib/devices/tablet-ai';
import { DeviceActionError, asDeviceError } from '@/lib/server/device-errors';
import { deviceOperationContext, deviceUndoContext } from '@/lib/server/operation-context';
import type { DeviceCapability } from '@/lib/devices/action-policy';
import { deviceRememberOf, withPhotoClaim } from '@/lib/server/device-library-photo';
import {
  addShoppingItemsAs,
  aiSortCandidates,
  editShoppingItemAs,
  removeShoppingItemAs,
  tickShoppingItemAs,
  undoShoppingAddAs,
  undoShoppingEditAs,
  undoShoppingRemoveAs,
  undoShoppingTickAs,
  undoShoppingUntickAs,
  untickShoppingItemAs,
  type AddResult,
  type ItemEditResult,
  type RemoveResult,
  type ShoppingUndoResult,
  type TickResult,
  type UntickResult,
} from '@/lib/server/shopping-item-operations';
import { putAwayTripAs, undoPutAwayAs, type PutAwayOutcome, type PutAwayUndoResult } from '@/lib/server/shopping-trips';
import {
  saveProductToLibraryAs,
  updateLibraryProductAs,
  type LibrarySaveInput,
  type LibrarySaveResult,
  type LibraryUpdateInput,
  type LibraryUpdateResult,
} from '@/lib/server/library-operations';

// Shopping from a registered wall tablet (docs/modules/devices/README.md, "Device actions:
// shopping"; audit HP-33, HP-36, SH-11, SH-28; WT-6a, WT-11c, WT-18c, WT-20). Each passes the
// device action gate (`authorizeDeviceAction`: the tablet, its household and generation, the
// person chosen in "Who's here?", that person's own shopping.edit permission (the one the rules
// ask of a phone), the Shopping section switch (`section_off` when it is off on the device
// record, WT-11c), the level: face once the Undo is proven, never the points PIN (WT-22d)),
// then runs the Shopping operation (src/lib/server/shopping-item-operations.ts) with the gate's
// hooks inside that operation's transaction: precheck first, finalize last. Requests are built
// here from an allow-list: the list, the item and the entries only. The adder, the buyer, the
// device, the level and the opId never come from the client's fields.

export type DeviceShoppingRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  opId: unknown;
  queued?: { createdAt: string; generation?: unknown };
};

/** `clock`: the server clock (the real time unless a test injects one); read again at every precheck. */
export type DeviceShoppingOptions = { clock?: () => Date; clientAddress?: string };

const sized = (input: unknown, budget = DEVICE_REQUEST_MAX_BYTES) => {
  if (!input || typeof input !== 'object' || exceedsPayloadBudget(input, budget)) throw new DeviceActionError('invalid_input');
};

/** A put-away carries up to 200 cart items as shown (`MAX_TRIP_ITEMS`), so its request may be larger. */
const TRIP_REQUEST_MAX_BYTES = 64 * 1024;

const authorize = (capability: DeviceCapability, input: DeviceShoppingRequest, options: DeviceShoppingOptions) => authorizeDeviceAction({
  idToken: input.idToken as string,
  householdId: input.householdId as string,
  capability,
  actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
  pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
  opId: input.opId as string,
  // The gate refuses a queued entry whose generation is missing or not the token's.
  ...(input.queued && typeof input.queued.createdAt === 'string' ? { queued: { createdAt: input.queued.createdAt, generation: input.queued.generation as number } } : {}),
}, { clientAddress: options.clientAddress, clock: options.clock });

const levelOf = (authority: DeviceAuthority): 'face' | 'pin' => (authority.level === 'pin' ? 'pin' : 'face');


/** Plain objects without emails (WT-10e). */
const answer = <T,>(value: T): T => withoutEmails(JSON.parse(JSON.stringify(value)) as T);

/**
 * The quick add's list and entries; the scan card's Add to list (SH3-22) also sends the scanned
 * `barcode`, its photo (`imageUrl`), the aisle chosen on the card (`selectedCategory`) and,
 * with "Remember this barcode" on, `remember` (the product saved to the library in the same
 * transaction). The quick add may ask for AI aisles (`sortWithAi`, SH3-24).
 */
export type AddIntent = {
  listId: unknown; entries: unknown; barcode?: unknown; imageUrl?: unknown; selectedCategory?: unknown; remember?: unknown;
  /**
   * SH3-24: sort names nothing deterministic knows into aisles with AI before saving
   * (`ai.categorize`, charged to the person adding). Ignored for a queued replay.
   */
  sortWithAi?: unknown;
};
/** `aiSort`: present only when AI was asked (or would have been): `used`, or why it was not. */
export type DeviceAddResult = { result: AddResult; level: 'face' | 'pin'; aiSort?: TabletAiOutcome };

/** How long a tablet add waits for its aisles before saving under Other anyway. */
export const TABLET_SORT_WAIT_MS = 5_000;

/** Test hooks for the AI sort (the daily limits; the model task). */
export type DeviceAiSortOptions = { aiLimits?: AiQuotaLimits; categorize?: typeof categorizeGroceryItemsFlow; sortWaitMs?: number };

const withinWait = <T,>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HomeHubAiError('timeout')), ms); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
};

/**
 * SH3-24 (OD-5, level 1): before a tablet add is saved, the names nothing deterministic knows (no
 * merge target, no remembered category on the list, no keyword; `aiSortCandidates`) are sorted
 * into the list's aisles by AI, as the person adding: the gate for `ai.categorize` (their own
 * shopping.edit, never below the add's level), then `runTabletAi` (their quota and burst limit,
 * the household's tablet cap). The add then stores those aisles with `categorySource: 'ai'` in its
 * own single write, so the add's Undo is untouched and nothing is left pending. No AI when every
 * name is known, for a queued replay, or for a retry of an add already applied (its opId is in the
 * ledger). Anything that stops the AI (a quota, the cap, a timeout, a refusal) saves the item
 * under Other and says why (`aiSort`).
 */
const sortForTabletAdd = async (
  input: DeviceShoppingRequest & AddIntent,
  authority: DeviceAuthority,
  options: DeviceShoppingOptions & DeviceAiSortOptions,
): Promise<{ aiSort?: TabletAiOutcome; aiCategories?: Map<string, string> }> => {
  if (authority.opId && (await opRef(householdRefOf(authority.householdId), authority.deviceId, authority.opId).get()).exists) return {};
  const candidates = await aiSortCandidates(adminDb, authority.householdId, input);
  if (!candidates || candidates.names.length === 0) return {};
  let aiAuthority: DeviceAuthority;
  try {
    aiAuthority = await authorizeDeviceAction({
      idToken: input.idToken as string,
      householdId: input.householdId as string,
      capability: 'ai.categorize',
      actorUid: authority.actor?.uid,
      pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
    }, { clientAddress: options.clientAddress, clock: options.clock });
  } catch (error) {
    if (!(error instanceof DeviceActionError)) throw error;
    return { aiSort: { status: 'unavailable', reason: error.code === 'forbidden' || error.code.startsWith('pin_') ? 'not_allowed' : 'unavailable' } };
  }
  const categorize = options.categorize ?? categorizeGroceryItemsFlow;
  const work = runTabletAi(
    aiAuthority,
    { flowName: 'categorization-batch', maxRequestsPerMinute: 10 },
    () => categorize({ itemNames: candidates.names, categories: candidates.categories }),
    { limits: options.aiLimits, now: options.clock?.() },
  );
  // The add waits for its aisles only so long; the model request is not cancelled, so the wait
  // is around the whole run and the person's burst guard stays held until the request settles
  // (a second request of theirs meanwhile is told AI is busy). A late answer is dropped.
  const answer = await withinWait(work, options.sortWaitMs ?? TABLET_SORT_WAIT_MS).catch((error: unknown) => {
    if (!(error instanceof HomeHubAiError && error.code === 'timeout')) throw error;
    work.catch(() => undefined);
    return { status: 'unavailable', reason: 'unavailable' } as const;
  });
  if (answer.status === 'unavailable') return { aiSort: answer };
  const aiCategories = new Map<string, string>();
  candidates.names.forEach((name, index) => {
    const category = answer.data.categories[index];
    if (category) aiCategories.set(itemNameKey(name), category);
  });
  return { aiSort: { status: 'used' }, aiCategories };
};

/**
 * `shopping.add`: up to 20 entries ("milk, 2 bread") onto one list, credited to the selected
 * person (`addedByUid`) with the tablet's `deviceAttribution` on each new item; a name still
 * needed on the list raises that item's quantity instead. A list deleted meanwhile is `gone`.
 * SH3-23: the scan card's `remember.photoUpload` names the tablet's own photo upload
 * (`library.photo`), which the product takes in the add's transaction; an upload it does not
 * take is removed (`withPhotoClaim`).
 */
export async function addShoppingItemsFromTablet(input: DeviceShoppingRequest & AddIntent, options: DeviceShoppingOptions & DeviceAiSortOptions = {}): Promise<DeviceAddResult> {
  sized(input);
  const authority = await authorize('shopping.add', input, options);
  const { remember, claim } = deviceRememberOf(input.remember, authority.deviceId);
  // SH3-24: AI aisles for unfamiliar names, asked live only (a queued replay is saved as it is).
  const { aiSort, aiCategories } = input.sortWithAi === true && !authority.queued
    ? await sortForTabletAdd(input, authority, options)
    : {};
  const result = await withPhotoClaim(authority.householdId, claim, () => addShoppingItemsAs(adminDb, authority.householdId, {
    listId: input.listId, entries: input.entries, barcode: input.barcode, imageUrl: input.imageUrl,
    selectedCategory: input.selectedCategory, remember, rememberPhoto: claim,
  }, deviceOperationContext(authority), { aiCategories })).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority), ...(aiSort ? { aiSort } : {}) };
}

/** `shopping.add.undo`: by the original's opId only; `changed_since` when any of its items changed. */
export async function undoShoppingAddFromTablet(input: DeviceShoppingRequest, options: DeviceShoppingOptions = {}): Promise<ShoppingUndoResult> {
  sized(input);
  const authority = await authorize('shopping.add.undo', input, options);
  return answer(await undoShoppingAddAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

export type TickIntent = { listId: unknown; itemId: unknown };
export type DeviceTickResult = { result: TickResult; level: 'face' | 'pin' };

/**
 * `shopping.tick` (the Shopping view's rows and the dashboard's Shopping tile on a tablet):
 * one needed item into the cart for the selected person (`purchasedByUid`), with the tablet's
 * `purchaseDeviceAttribution`. An item someone ticked first keeps its buyer (`already`).
 */
export async function tickShoppingItemFromTablet(input: DeviceShoppingRequest & TickIntent, options: DeviceShoppingOptions = {}): Promise<DeviceTickResult> {
  sized(input);
  const authority = await authorize('shopping.tick', input, options);
  const result = await tickShoppingItemAs(adminDb, authority.householdId, { listId: input.listId, itemId: input.itemId }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `shopping.tick.undo`: by the original's opId only; `changed_since` when it was ticked or un-ticked again since. */
export async function undoShoppingTickFromTablet(input: DeviceShoppingRequest, options: DeviceShoppingOptions = {}): Promise<ShoppingUndoResult> {
  sized(input);
  const authority = await authorize('shopping.tick.undo', input, options);
  return answer(await undoShoppingTickAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

export type ItemIntent = { listId: unknown; itemId: unknown };

/**
 * `shopping.untick` (the cart's "Not bought", SH3-7): a purchased item back on the list for the
 * selected person; the purchase it reverses is kept for the Undo. Not in the cart: `not_purchased`.
 */
export async function untickShoppingItemFromTablet(input: DeviceShoppingRequest & ItemIntent, options: DeviceShoppingOptions = {}): Promise<{ result: UntickResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('shopping.untick', input, options);
  const result = await untickShoppingItemAs(adminDb, authority.householdId, { listId: input.listId, itemId: input.itemId }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `shopping.untick.undo`: back in the cart as it was; `changed_since` when anyone wrote the item since. */
export async function undoShoppingUntickFromTablet(input: DeviceShoppingRequest, options: DeviceShoppingOptions = {}): Promise<ShoppingUndoResult> {
  sized(input);
  const authority = await authorize('shopping.untick.undo', input, options);
  return answer(await undoShoppingUntickAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

/** The item sheet's changed fields only (SH3-8): any of the name, quantity and aisle. */
export type ItemEditIntent = ItemIntent & { name?: unknown; quantity?: unknown; category?: unknown };

/** `shopping.editItem` (the item sheet, SH3-8): the changed fields, signed by the selected person. */
export async function editShoppingItemFromTablet(input: DeviceShoppingRequest & ItemEditIntent, options: DeviceShoppingOptions = {}): Promise<{ result: ItemEditResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('shopping.editItem', input, options);
  const result = await editShoppingItemAs(adminDb, authority.householdId, {
    listId: input.listId, itemId: input.itemId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
    ...(input.category !== undefined ? { category: input.category } : {}),
  }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `shopping.editItem.undo`: every changed field back; `changed_since` when anyone wrote the item since. */
export async function undoShoppingEditFromTablet(input: DeviceShoppingRequest, options: DeviceShoppingOptions = {}): Promise<ShoppingUndoResult> {
  sized(input);
  const authority = await authorize('shopping.editItem.undo', input, options);
  return answer(await undoShoppingEditAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

/** `shopping.remove` (the item sheet's Remove, SH3-8; shopping.delete): the item deleted, kept for the Undo. */
export async function removeShoppingItemFromTablet(input: DeviceShoppingRequest & ItemIntent, options: DeviceShoppingOptions = {}): Promise<{ result: RemoveResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('shopping.remove', input, options);
  const result = await removeShoppingItemAs(adminDb, authority.householdId, { listId: input.listId, itemId: input.itemId }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `shopping.remove.undo`: the item back as it was while it is still absent and its list exists. */
export async function undoShoppingRemoveFromTablet(input: DeviceShoppingRequest, options: DeviceShoppingOptions = {}): Promise<ShoppingUndoResult> {
  sized(input);
  const authority = await authorize('shopping.remove.undo', input, options);
  return answer(await undoShoppingRemoveAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

/** The put-away dialog's choices (the phone's `TripChoice`s) and mode; the opId is the trip id. */
export type PutAwayIntent = { listId: unknown; mode: unknown; items: unknown };

/**
 * `shopping.putAway` (the cart's Put away & clear, SH3-7): the phone's trip (`applyTrip`) for
 * the selected person, keyed by the opId. Clearing needs the selected person's shopping.delete
 * (as re-read in the transaction); without it only Put away is allowed (`forbidden`).
 */
export async function putAwayFromTablet(input: DeviceShoppingRequest & PutAwayIntent, options: DeviceShoppingOptions = {}): Promise<{ result: PutAwayOutcome; level: 'face' | 'pin' }> {
  sized(input, TRIP_REQUEST_MAX_BYTES);
  const authority = await authorize('shopping.putAway', input, options);
  const result = await putAwayTripAs(adminDb, authority.householdId, { listId: input.listId, mode: input.mode, items: input.items }, deviceOperationContext(authority),
    () => authority.actor?.permissions['shopping.delete'] === true).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

/** `shopping.putAway.undo`: the trip's own Undo, by the original's opId; a later trip is `changed_since`. */
export async function undoPutAwayFromTablet(input: DeviceShoppingRequest, options: DeviceShoppingOptions = {}): Promise<PutAwayUndoResult> {
  sized(input);
  const authority = await authorize('shopping.putAway.undo', input, options);
  return answer(await undoPutAwayAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asDeviceError));
}

export type LibrarySaveIntent = LibrarySaveInput;

/**
 * `library.save` (audit 3 EH-23): a scanned product into the household library, create-only
 * under its normalised barcode, credited to the selected person (`createdByUid`), the tablet
 * recorded in its op ledger (a product stores no device field). The same operation a phone's
 * "Save to library" runs (src/lib/server/library-operations.ts). PIN level (no Undo); no tablet
 * screen offers it yet.
 */
export async function saveProductToLibraryFromTablet(input: DeviceShoppingRequest & LibrarySaveIntent, options: DeviceShoppingOptions = {}): Promise<{ result: LibrarySaveResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('library.save', input, options);
  const result = await saveProductToLibraryAs(adminDb, authority.householdId, {
    barcode: input.barcode, name: input.name, imageUrl: input.imageUrl, allergens: input.allergens, nutriScore: input.nutriScore,
  }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}

export type LibraryUpdateIntent = LibraryUpdateInput;

/**
 * `library.update` (SH3-22): a correction to a product saved in the library, PIN level (editing
 * or deleting a saved product stays PIN level on a tablet; the scan card's own actions and
 * their "Remember" are face level), credited to the selected person in the tablet's op ledger.
 * The same operation as a person's correction (src/lib/server/library-operations.ts).
 */
export async function updateLibraryProductFromTablet(input: DeviceShoppingRequest & LibraryUpdateIntent, options: DeviceShoppingOptions = {}): Promise<{ result: LibraryUpdateResult; level: 'face' | 'pin' }> {
  sized(input);
  const authority = await authorize('library.update', input, options);
  const result = await updateLibraryProductAs(adminDb, authority.householdId, {
    barcode: input.barcode, name: input.name, brand: input.brand, variant: input.variant, packageText: input.packageText,
    category: input.category, location: input.location, allergens: input.allergens, nutriScore: input.nutriScore,
  }, deviceOperationContext(authority)).catch(asDeviceError);
  return { result: answer(result), level: levelOf(authority) };
}
