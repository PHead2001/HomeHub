import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { AuthorizationError, authorizeMember } from '../../src/lib/server/auth';
import { DeviceActionError, authorizeDeviceAction } from '../../src/lib/server/device-gate';
import { OperationError, type OperationErrorCode } from '../../src/lib/server/operation-errors';
import { deviceOperationContext, personalOperationContext } from '../../src/lib/server/operation-context';
import { personalLedger, personalOpRef } from '../../src/lib/server/personal-ops';
import { undoQuickAddItemsOnServer } from '../../src/lib/server/quick-add-undo';
import { mergeStampOf, parseItemUndos } from '../../src/lib/dashboard/quick-add-undo';
import { saveTargetOf, undoRequestsOf } from '../../src/lib/shopping/typed-add';
import { addShoppingItemsAs, tickShoppingItemAs, type AddResult, type ItemEditResult, type RemoveResult, type ShoppingUndoResult, type TickResult, type UntickResult } from '../../src/lib/server/shopping-item-operations';
import {
  emptyPantryBatchesAs,
  restockPantryItemAs,
  type PantryBatchRestockResult,
  type PantryBatchesResult,
  type PantryEditResult,
  type PantryEmptyResult,
  type PantryRestockResult,
  type PantryUndoResult,
  type PantryUseResult,
} from '../../src/lib/server/pantry-operations';
import type { LibrarySaveResult } from '../../src/lib/server/library-operations';
import {
  PersonalScanError,
  addOneToBatchForMember,
  addShoppingItemsForMember,
  deletePantryBatchesForMember,
  discardPantryForMember,
  editPantryBatchForMember,
  movePantryBatchesForMember,
  outOfPantryForMember,
  undoPantryDiscardForMember,
  undoPantryOutOfForMember,
  takeOneFromBatchForMember,
  restockPantryItemForMember,
  saveProductToLibraryForMember,
  takePantryItemForMember,
  undoPantryRestockForMember,
  undoPantryTakeForMember,
  undoShoppingAddForMember,
  tickShoppingItemForMember,
  undoShoppingTickForMember,
  untickShoppingItemForMember,
  undoShoppingUntickForMember,
  editShoppingItemForMember,
  undoShoppingEditForMember,
  removeShoppingItemForMember,
  undoShoppingRemoveForMember,
  type PersonalScanRequest,
} from '../../src/lib/server/personal-scanner';
import {
  addShoppingItemsFromTablet,
  saveProductToLibraryFromTablet,
  undoShoppingAddFromTablet,
  tickShoppingItemFromTablet,
  undoShoppingTickFromTablet,
  untickShoppingItemFromTablet,
  undoShoppingUntickFromTablet,
  editShoppingItemFromTablet,
  undoShoppingEditFromTablet,
  removeShoppingItemFromTablet,
  undoShoppingRemoveFromTablet,
  type DeviceShoppingRequest,
} from '../../src/lib/server/device-shopping';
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
  restockPantryItemFromTablet,
  takePantryItemFromTablet,
  undoPantryRestockFromTablet,
  undoPantryTakeFromTablet,
} from '../../src/lib/server/device-pantry';
import { setMyPin, verifyDevicePin } from '../../src/lib/server/pins';
import { putAwayFromTablet } from '../../src/lib/server/device-shopping';
import { applyTrip } from '../../src/lib/server/shopping-trips';
import { deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, tokenGeneration, type Tablet } from './device-actor-helpers';

// EH-23: one implementation per scanner write, shared by a person and a wall tablet. Every
// scenario below runs twice, through the personal path (the personal scanner wrappers:
// `authorizeMember`, the in-transaction re-check, the personal op ledger) and through the
// device path (the device action gate and its op ledger), and must behave the same: add (new,
// same-name merge, explicit merge, forced new item), Restock, Used up and library save; a
// replay of the same opId; Undo, refused after another member changed the record and for
// another person; a member removed mid-request; another household. Plus the owner's
// scenarios: two people on the same list at once, the same product scanned several times,
// purchases made offline (queued replays) and conflicting inventory edits.

const H = 'scanner-parity-house';
const H2 = 'scanner-parity-other';
const owner: Person = { uid: 'sp-owner', email: 'sp.owner@example.test', displayName: 'Olive Stone', role: 'owner' };
const sam: Person = { uid: 'sp-sam', email: 'sp.sam@example.test', displayName: 'Sam', role: 'member' };
const max: Person = { uid: 'sp-max', email: 'sp.max@example.test', displayName: 'Max', role: 'member' };
const noEdit: Person = { uid: 'sp-noedit', email: 'sp.noedit@example.test', displayName: 'Nell', role: 'member', permissions: { 'shopping.edit': false } };
const otherOwner: Person = { uid: 'sp-other-owner', email: 'sp.other@example.test', displayName: 'Ola', role: 'owner' };
const LIST = 'groceries';
const EAN = '4006381333931';
const PINS: Record<string, string> = { [owner.uid]: '3690', [sam.uid]: '2580', [max.uid]: '1470' };
const created = new Set<string>();
const time = clock(Date.parse('2026-11-22T15:00:00Z'));
const tokens: Record<string, string> = {};
let tablet: Tablet;

let at: Date;
const later = (ms: number) => new Date(at.getTime() + ms);

const list = () => house(H).collection('shopping-lists').doc(LIST);
const item = (id: string) => list().collection('items').doc(id);
const itemsNamed = async (name: string) => (await list().collection('items').where('name', '==', name).get()).docs;
const pantry = () => house(H).collection('pantry-inventory');
const batch = (id: string) => pantry().doc(id);
const packagesOf = async (id: string) => (await batch(id).get()).get('packages') as number | undefined;
const product = (id: string) => house(H).collection('barcode-library').doc(id);

const seedItem = (id: string, fields: Record<string, unknown> = {}) => item(id).set({
  name: 'Milk', nameKey: 'milk', quantity: 1, category: 'Dairy', status: 'needed',
  createdAt: Timestamp.fromDate(new Date('2026-11-18T10:00:00Z')), addedByUid: owner.uid, ...fields,
});
const seedBatch = (id: string, fields: Record<string, unknown> = {}) => batch(id).set({
  name: 'Beans', nameKey: 'beans', location: 'Pantry', unit: 'items', packages: 3, packageSize: null, expiryDate: null, quantity: 3,
  schemaVersion: 2, barcode: EAN, addedByUid: owner.uid, ...fields,
});

type Scan = { barcode?: string; name?: string };
type Product = { barcode: string; name: string; imageUrl?: string; allergens?: string[]; nutriScore?: string };
type AddInput = { listId?: string; entries: unknown[] };
type Options = { when?: Date; queuedAgoMs?: number; householdId?: string };

/**
 * One surface: the same operation through a person's path or a tablet's. Every call takes the
 * person who acts (on a tablet: the person chosen in "Who's here?") and the opId.
 */
type Surface = {
  name: 'personal' | 'device';
  add(who: Person, op: string, input: AddInput, options?: Options): Promise<AddResult>;
  undoAdd(who: Person, op: string, options?: Options): Promise<ShoppingUndoResult>;
  use(who: Person, op: string, scan?: Scan, options?: Options): Promise<PantryUseResult>;
  undoUse(who: Person, op: string, options?: Options): Promise<PantryUndoResult>;
  restock(who: Person, op: string, scan?: Scan, options?: Options): Promise<PantryRestockResult>;
  undoRestock(who: Person, op: string, options?: Options): Promise<PantryUndoResult>;
  save(who: Person, op: string, input: Product, options?: Options): Promise<LibrarySaveResult>;
  // The pantry on a chosen batch (SH3-1, SH3-9): the wall tablet's Pantry view and its personal counterpart.
  useBatch(who: Person, op: string, itemId: string, options?: Options): Promise<PantryUseResult>;
  addBatch(who: Person, op: string, itemId: string, options?: Options): Promise<PantryBatchRestockResult>;
  outOf(who: Person, op: string, itemIds: string[], options?: Options): Promise<PantryEmptyResult>;
  undoOutOf(who: Person, op: string, options?: Options): Promise<PantryUndoResult>;
  discard(who: Person, op: string, itemIds: string[], options?: Options): Promise<PantryEmptyResult>;
  undoDiscard(who: Person, op: string, options?: Options): Promise<PantryUndoResult>;
  /** PIN level on a tablet: the person enters their PIN first. */
  editBatch(who: Person, op: string, input: { itemId: string; name?: string; packages?: number; expiryDate?: string | null }, options?: Options): Promise<PantryEditResult>;
  moveBatches(who: Person, op: string, itemIds: string[], location: string, options?: Options): Promise<PantryBatchesResult>;
  deleteBatches(who: Person, op: string, itemIds: string[], options?: Options): Promise<PantryBatchesResult>;
  // A tick (the phone's Shopping page, EH-23; a tablet's rows and dashboard tile).
  tick(who: Person, op: string, itemId: string, options?: Options): Promise<TickResult>;
  undoTick(who: Person, op: string, options?: Options): Promise<ShoppingUndoResult>;
  // The cart and the item sheet (SH3-7, SH3-8).
  untick(who: Person, op: string, itemId: string, options?: Options): Promise<UntickResult>;
  undoUntick(who: Person, op: string, options?: Options): Promise<ShoppingUndoResult>;
  editItem(who: Person, op: string, input: { itemId: string; name?: string; quantity?: number; category?: string }, options?: Options): Promise<ItemEditResult>;
  undoEdit(who: Person, op: string, options?: Options): Promise<ShoppingUndoResult>;
  remove(who: Person, op: string, itemId: string, options?: Options): Promise<RemoveResult>;
  undoRemove(who: Person, op: string, options?: Options): Promise<ShoppingUndoResult>;
  /** The surface's refusal for a neutral operation code (or an authorization refusal). */
  refused(promise: Promise<unknown>, code: OperationErrorCode | 'member_removed' | 'other_household'): Promise<void>;
  /** The ledger entry the surface records for this opId. */
  ledger(op: string): FirebaseFirestore.DocumentReference;
  /** Whether a created item carries the tablet's attribution. */
  device: boolean;
};

const personalRequest = (who: Person, op: string, options: Options = {}): PersonalScanRequest => ({
  idToken: tokens[who.uid], householdId: options.householdId ?? H, uid: who.uid, opId: op,
  ...(options.queuedAgoMs !== undefined ? { queued: { createdAt: new Date((options.when ?? at).getTime() - options.queuedAgoMs).toISOString() } } : {}),
});
const personalOptions = (options: Options = {}) => ({ clock: () => options.when ?? at });

const personal: Surface = {
  name: 'personal',
  device: false,
  add: (who, op, input, options) => addShoppingItemsForMember({ ...personalRequest(who, op, options), listId: input.listId ?? LIST, entries: input.entries }, personalOptions(options)),
  undoAdd: (who, op, options = { when: later(2000) }) => undoShoppingAddForMember(personalRequest(who, op, options), personalOptions(options)),
  use: (who, op, scan = {}, options) => takePantryItemForMember({ ...personalRequest(who, op, options), barcode: scan.barcode ?? EAN, name: scan.name ?? 'Beans' }, personalOptions(options)),
  undoUse: (who, op, options = { when: later(2000) }) => undoPantryTakeForMember(personalRequest(who, op, options), personalOptions(options)),
  restock: (who, op, scan = {}, options) => restockPantryItemForMember({ ...personalRequest(who, op, options), barcode: scan.barcode ?? EAN, name: scan.name ?? 'Beans' }, personalOptions(options)),
  undoRestock: (who, op, options = { when: later(2000) }) => undoPantryRestockForMember(personalRequest(who, op, options), personalOptions(options)),
  save: (who, op, input, options) => saveProductToLibraryForMember({ ...personalRequest(who, op, options), ...input }, personalOptions(options)),
  useBatch: (who, op, itemId, options) => takeOneFromBatchForMember({ ...personalRequest(who, op, options), itemId }, personalOptions(options)),
  addBatch: (who, op, itemId, options) => addOneToBatchForMember({ ...personalRequest(who, op, options), itemId }, personalOptions(options)),
  outOf: (who, op, itemIds, options) => outOfPantryForMember({ ...personalRequest(who, op, options), itemIds }, personalOptions(options)),
  undoOutOf: (who, op, options = { when: later(2000) }) => undoPantryOutOfForMember(personalRequest(who, op, options), personalOptions(options)),
  discard: (who, op, itemIds, options) => discardPantryForMember({ ...personalRequest(who, op, options), itemIds }, personalOptions(options)),
  undoDiscard: (who, op, options = { when: later(2000) }) => undoPantryDiscardForMember(personalRequest(who, op, options), personalOptions(options)),
  editBatch: (who, op, input, options) => editPantryBatchForMember({ ...personalRequest(who, op, options), ...input }, personalOptions(options)),
  moveBatches: (who, op, itemIds, location, options) => movePantryBatchesForMember({ ...personalRequest(who, op, options), itemIds, location }, personalOptions(options)),
  deleteBatches: (who, op, itemIds, options) => deletePantryBatchesForMember({ ...personalRequest(who, op, options), itemIds }, personalOptions(options)),
  tick: (who, op, itemId, options) => tickShoppingItemForMember({ ...personalRequest(who, op, options), listId: LIST, itemId }, personalOptions(options)),
  undoTick: (who, op, options = { when: later(2000) }) => undoShoppingTickForMember(personalRequest(who, op, options), personalOptions(options)),
  untick: (who, op, itemId, options) => untickShoppingItemForMember({ ...personalRequest(who, op, options), listId: LIST, itemId }, personalOptions(options)),
  undoUntick: (who, op, options = { when: later(2000) }) => undoShoppingUntickForMember(personalRequest(who, op, options), personalOptions(options)),
  editItem: (who, op, input, options) => editShoppingItemForMember({ ...personalRequest(who, op, options), listId: LIST, ...input }, personalOptions(options)),
  undoEdit: (who, op, options = { when: later(2000) }) => undoShoppingEditForMember(personalRequest(who, op, options), personalOptions(options)),
  remove: (who, op, itemId, options) => removeShoppingItemForMember({ ...personalRequest(who, op, options), listId: LIST, itemId }, personalOptions(options)),
  undoRemove: (who, op, options = { when: later(2000) }) => undoShoppingRemoveForMember(personalRequest(who, op, options), personalOptions(options)),
  refused: async (promise, code) => {
    await assert.rejects(promise, (error: unknown) => {
      if (code === 'member_removed' || code === 'other_household' || code === 'forbidden' && error instanceof AuthorizationError) {
        assert.ok(error instanceof AuthorizationError, `expected AuthorizationError, got ${String(error)}`);
        assert.equal(error.code, 'forbidden');
        return true;
      }
      assert.ok(error instanceof OperationError, `expected OperationError(${code}), got ${String(error)}`);
      assert.equal(error.code, code);
      return true;
    });
  },
  ledger: (op) => personalOpRef(adminDb, H, op),
};

const deviceRequest = (who: Person, op: string, options: Options = {}): DeviceShoppingRequest => ({
  idToken: tablet.idToken, householdId: options.householdId ?? H, actorUid: who.uid, opId: op,
  ...(options.queuedAgoMs !== undefined ? { queued: { createdAt: new Date((options.when ?? at).getTime() - options.queuedAgoMs).toISOString(), generation: tokenGeneration(tablet.idToken) } } : {}),
});
const deviceOptions = (options: Options = {}) => ({ clock: () => options.when ?? at });
/** One PIN session per person and test (a PIN entry is rate limited per tablet). */
const pinSessions = new Map<string, string>();
const pinSession = async (who: Person) => {
  const known = pinSessions.get(who.uid);
  if (known) return known;
  const { pinSessionId } = await verifyDevicePin({ idToken: tablet.idToken, householdId: H, actorUid: who.uid, pin: PINS[who.uid] });
  pinSessions.set(who.uid, pinSessionId);
  return pinSessionId;
};
const DEVICE_CODES: Record<string, string> = { invalid: 'invalid_input', member_removed: 'actor_not_member', other_household: 'wrong_household' };

const device: Surface = {
  name: 'device',
  device: true,
  add: async (who, op, input, options) => (await addShoppingItemsFromTablet({ ...deviceRequest(who, op, options), listId: input.listId ?? LIST, entries: input.entries }, deviceOptions(options))).result,
  undoAdd: (who, op, options = { when: later(2000) }) => undoShoppingAddFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  use: async (who, op, scan = {}, options) => (await takePantryItemFromTablet({ ...deviceRequest(who, op, options), barcode: scan.barcode ?? EAN, name: scan.name ?? 'Beans' }, deviceOptions(options))).result,
  undoUse: (who, op, options = { when: later(2000) }) => undoPantryTakeFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  restock: async (who, op, scan = {}, options) => (await restockPantryItemFromTablet({ ...deviceRequest(who, op, options), barcode: scan.barcode ?? EAN, name: scan.name ?? 'Beans' }, deviceOptions(options))).result,
  undoRestock: (who, op, options = { when: later(2000) }) => undoPantryRestockFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  // library.save is PIN level on a tablet: the person enters their PIN first.
  save: async (who, op, input, options) => {
    const { pinSessionId } = await verifyDevicePin({ idToken: tablet.idToken, householdId: H, actorUid: who.uid, pin: PINS[who.uid] });
    return (await saveProductToLibraryFromTablet({ ...deviceRequest(who, op, options), pinSessionId, ...input }, deviceOptions(options))).result;
  },
  useBatch: async (who, op, itemId, options) => (await takeOneFromBatchFromTablet({ ...deviceRequest(who, op, options), itemId }, deviceOptions(options))).result,
  addBatch: async (who, op, itemId, options) => (await addOneToBatchFromTablet({ ...deviceRequest(who, op, options), itemId }, deviceOptions(options))).result,
  outOf: async (who, op, itemIds, options) => (await outOfPantryFromTablet({ ...deviceRequest(who, op, options), itemIds }, deviceOptions(options))).result,
  undoOutOf: (who, op, options = { when: later(2000) }) => undoPantryOutOfFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  discard: async (who, op, itemIds, options) => (await discardPantryFromTablet({ ...deviceRequest(who, op, options), itemIds }, deviceOptions(options))).result,
  undoDiscard: (who, op, options = { when: later(2000) }) => undoPantryDiscardFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  // Correcting, moving and deleting are PIN level on a tablet (WT-6): one PIN entry per person and test.
  editBatch: async (who, op, input, options) => {
    const pinSessionId = await pinSession(who);
    return (await editPantryBatchFromTablet({ ...deviceRequest(who, op, options), pinSessionId, ...input }, deviceOptions(options))).result;
  },
  moveBatches: async (who, op, itemIds, location, options) => {
    const pinSessionId = await pinSession(who);
    return (await movePantryBatchesFromTablet({ ...deviceRequest(who, op, options), pinSessionId, itemIds, location }, deviceOptions(options))).result;
  },
  deleteBatches: async (who, op, itemIds, options) => {
    const pinSessionId = await pinSession(who);
    return (await deletePantryBatchesFromTablet({ ...deviceRequest(who, op, options), pinSessionId, itemIds }, deviceOptions(options))).result;
  },
  tick: async (who, op, itemId, options) => (await tickShoppingItemFromTablet({ ...deviceRequest(who, op, options), listId: LIST, itemId }, deviceOptions(options))).result,
  undoTick: (who, op, options = { when: later(2000) }) => undoShoppingTickFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  untick: async (who, op, itemId, options) => (await untickShoppingItemFromTablet({ ...deviceRequest(who, op, options), listId: LIST, itemId }, deviceOptions(options))).result,
  undoUntick: (who, op, options = { when: later(2000) }) => undoShoppingUntickFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  editItem: async (who, op, input, options) => (await editShoppingItemFromTablet({ ...deviceRequest(who, op, options), listId: LIST, ...input }, deviceOptions(options))).result,
  undoEdit: (who, op, options = { when: later(2000) }) => undoShoppingEditFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  remove: async (who, op, itemId, options) => (await removeShoppingItemFromTablet({ ...deviceRequest(who, op, options), listId: LIST, itemId }, deviceOptions(options))).result,
  undoRemove: (who, op, options = { when: later(2000) }) => undoShoppingRemoveFromTablet(deviceRequest(who, op, options), deviceOptions(options)),
  refused: async (promise, code) => {
    await assert.rejects(promise, (error: unknown) => {
      assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
      assert.equal(error.code, DEVICE_CODES[code] ?? code);
      return true;
    });
  },
  ledger: (op) => house(H).collection('devices').doc(tablet.deviceId).collection('ops').doc(op),
};

before(async () => {
  await seedHousehold(H, [owner, sam, max, noEdit], { timeZone: 'America/Chicago' });
  await seedHousehold(H2, [otherOwner], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  for (const person of [owner, sam, max, noEdit]) tokens[person.uid] = await personToken(person);
  await setMyPin(owner, { householdId: H, pin: PINS[owner.uid] });
  await setMyPin(sam, { householdId: H, pin: PINS[sam.uid] });
  await setMyPin(max, { householdId: H, pin: PINS[max.uid] });
});

beforeEach(async () => {
  // A fresh minute for each test keeps every call inside the per-tablet rate windows.
  at = time.advance(61_000);
  pinSessions.clear();
  await adminDb.recursiveDelete(list());
  await adminDb.recursiveDelete(pantry());
  await adminDb.recursiveDelete(house(H).collection('barcode-library'));
  await list().set({ name: 'Groceries', type: 'Grocery' });
});

after(async () => {
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  await adminDb.recursiveDelete(house(H2));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map(d => d.ref.delete()));
  for (const person of [sam, max, noEdit]) await adminAuth.deleteUser(person.uid).catch(() => undefined);
});

for (const surface of [personal, device]) {
  describe(`${surface.name} path`, () => {
    test('add new: the person is the adder, the category is local, the surface records the opId', async () => {
      const op = opId();
      const result = await surface.add(sam, op, { entries: [{ name: 'oat milk', quantity: 2 }] });
      assert.equal(result.status, 'added');
      assert.ok(result.status === 'added');
      assert.deepEqual(result.items.map((entry) => [entry.name, entry.quantity, entry.created]), [['Oat milk', 2, true]]);
      const [stored] = await itemsNamed('Oat milk');
      assert.equal(stored.get('addedByUid'), sam.uid);
      assert.equal(stored.get('status'), 'needed');
      assert.equal(stored.get('quantity'), 2);
      assert.equal(stored.get('category'), 'Dairy');
      assert.equal(stored.get('deviceAttribution') !== undefined, surface.device);
      const ledger = (await surface.ledger(op).get()).data()!;
      assert.equal(ledger.state, 'applied');
      assert.equal(ledger.actorUid, sam.uid);
      assert.equal(ledger.capability, 'shopping.add');
      assert.equal(ledger.targetPath, list().path);
    });

    test('add merge: the same name still needed raises its quantity; Undo puts it back', async () => {
      await seedItem('milk');
      const op = opId();
      const result = await surface.add(sam, op, { entries: [{ name: 'MILK', quantity: 1 }] });
      assert.ok(result.status === 'added');
      assert.deepEqual(result.items, [{ itemId: 'milk', name: 'Milk', quantity: 1, created: false, before: 1, after: 2 }]);
      assert.equal((await item('milk').get()).get('quantity'), 2);
      assert.deepEqual(await surface.undoAdd(sam, op), { status: 'undone' });
      assert.equal((await item('milk').get()).get('quantity'), 1);
    });

    test('a merge answers the version of the item it read (mergeStamp), so the command palette\'s own Undo (QA-9) takes its quantity back', async () => {
      // An item edited, ticked and un-ticked before: the merge itself changes none of that.
      const editedAt = Timestamp.fromDate(new Date('2026-11-19T09:00:00.123Z'));
      await seedItem('milk', { editedAt, editedByUid: owner.uid, purchaseOpId: 'earlier-tick' });
      const stamp = mergeStampOf((await item('milk').get()).data());
      assert.ok(stamp);
      const result = await surface.add(sam, opId(), { entries: [{ name: 'Milk', quantity: 2 }] });
      assert.ok(result.status === 'added');
      assert.deepEqual(result.items, [{ itemId: 'milk', name: 'Milk', quantity: 2, created: false, before: 1, after: 3, mergeStamp: stamp }]);
      const merged = await undoQuickAddItemsOnServer(adminDb, { householdId: H, uid: sam.uid, listId: LIST, items: [{ itemId: 'milk', merged: true, quantity: 2, editStamp: stamp }] });
      assert.deepEqual(merged, { undone: 1, kept: [] });
      assert.equal((await item('milk').get()).get('quantity'), 1);
      // A new item the add created: the same Undo deletes it (the person added it a moment ago).
      const created = await surface.add(sam, opId(), { entries: [{ name: 'Rye bread', quantity: 1 }] });
      assert.ok(created.status === 'added' && created.items[0].created && !('mergeStamp' in created.items[0]));
      assert.deepEqual(await undoQuickAddItemsOnServer(adminDb, { householdId: H, uid: sam.uid, listId: LIST, items: [{ itemId: created.items[0].itemId, merged: false, quantity: 1 }] }), { undone: 1, kept: [] });
      assert.equal((await itemsNamed('Rye bread')).length, 0);
    });

    test('the answer names the item of each entry sent, also when the automatic match raises a differently named item (Codex review of #363)', async () => {
      await seedItem('egg', { name: 'Egg', nameKey: 'egg', quantity: 5 });
      await seedItem('banana', { name: 'Banana', nameKey: 'banana', quantity: 5 });
      const result = await surface.add(sam, opId(), { entries: [{ name: 'Eggs', quantity: 1 }, { name: 'Bananas', quantity: 1 }, { name: 'Rye', quantity: 1 }, { name: 'rye', quantity: 2 }] });
      assert.ok(result.status === 'added');
      const rye = result.items.find((entry) => entry.created)!;
      assert.deepEqual(result.entryItemIds, ['egg', 'banana', rye.itemId, rye.itemId]);
      // The palette's Undo built from them puts both quantities back and removes the new item.
      const undo = await undoQuickAddItemsOnServer(adminDb, { householdId: H, uid: sam.uid, listId: LIST, items: [
        { itemId: 'egg', merged: true, quantity: 1, editStamp: null },
        { itemId: 'banana', merged: true, quantity: 1, editStamp: null },
        { itemId: rye.itemId, merged: false, quantity: 3 },
      ] });
      assert.deepEqual(undo, { undone: 3, kept: [] });
      assert.deepEqual([(await item('egg').get()).get('quantity'), (await item('banana').get()).get('quantity'), (await itemsNamed('Rye')).length], [5, 5, 0]);
    });

    test('a merge at the quantity ceiling answers the increase it applied, and the palette\'s Undo of it restores the earlier quantity (Codex review of #363)', async () => {
      await seedItem('rice', { name: 'Rice', nameKey: 'rice', quantity: 99_999 });
      await seedItem('salt', { name: 'Salt', nameKey: 'salt', quantity: 100_000 });
      const result = await surface.add(sam, opId(), { entries: [{ name: 'Rice', quantity: 2 }, { name: 'Salt', quantity: 3 }] });
      assert.ok(result.status === 'added');
      const [rice, salt] = result.entryItemIds!.map((id) => result.items.find((entry) => entry.itemId === id)!);
      assert.ok(!rice.created && !salt.created);
      assert.deepEqual([rice.before, rice.after, salt.before, salt.after], [99_999, 100_000, 100_000, 100_000]);
      assert.equal((await item('rice').get()).get('quantity'), 100_000);
      // What the palette sends: the applied increase (1), and nothing for an item it did not raise.
      const requests = undoRequestsOf([{ target: saveTargetOf(rice), fallback: 2 }, { target: saveTargetOf(salt), fallback: 3 }]);
      assert.deepEqual(requests, [{ itemId: 'rice', merged: true, quantity: 1, editStamp: null }]);
      assert.deepEqual(await undoQuickAddItemsOnServer(adminDb, { householdId: H, uid: sam.uid, listId: LIST, items: requests }), { undone: 1, kept: [] });
      assert.deepEqual([(await item('rice').get()).get('quantity'), (await item('salt').get()).get('quantity')], [99_999, 100_000]);
    });

    test('the palette Undo of several adds and of an increase above 999 puts every item back (Codex review of #363)', async () => {
      await seedItem('egg', { name: 'Egg', nameKey: 'egg', quantity: 5 });
      // One add raises Egg by 1998 (999 Egg + 999 Eggs); two later adds create Tea, then raise it.
      const big = await surface.add(sam, opId(), { entries: [{ name: 'Egg', quantity: 999 }, { name: 'Eggs', quantity: 999 }] });
      const first = await surface.add(sam, opId(), { entries: [{ name: 'Tea', quantity: 1 }, { name: 'Egg', quantity: 1 }] });
      const second = await surface.add(sam, opId(), { entries: [{ name: 'Tea', quantity: 2 }, { name: 'Eggs', quantity: 1 }] });
      const targets = [big, first, second].flatMap((result, op) => {
        assert.ok(result.status === 'added');
        return result.entryItemIds!.map((id) => ({ target: saveTargetOf(result.items.find((entry) => entry.itemId === id)!), fallback: 1, op }));
      });
      assert.equal((await item('egg').get()).get('quantity'), 2005);
      const requests = undoRequestsOf(targets);
      assert.ok(requests.every((request) => request.quantity <= 999));
      assert.ok(parseItemUndos(requests));
      const result = await undoQuickAddItemsOnServer(adminDb, { householdId: H, uid: sam.uid, listId: LIST, items: requests });
      assert.deepEqual(result.kept, []);
      assert.equal((await item('egg').get()).get('quantity'), 5);
      assert.equal((await itemsNamed('Tea')).length, 0);
    });

    test('explicit merge: into the chosen needed item, several entries into it are one change; Undo restores it', async () => {
      await seedItem('semi', { name: 'Semi-skimmed milk', nameKey: 'semi-skimmed milk' });
      await seedItem('milk');
      const op = opId();
      const result = await surface.add(sam, op, { entries: [{ name: 'Milk', quantity: 1, mergeInto: 'semi' }, { name: 'Semi-skimmed milk', quantity: 2 }] });
      assert.ok(result.status === 'added');
      assert.deepEqual(result.items, [{ itemId: 'semi', name: 'Semi-skimmed milk', quantity: 3, created: false, before: 1, after: 4 }]);
      assert.equal((await item('semi').get()).get('quantity'), 4);
      assert.equal((await item('milk').get()).get('quantity'), 1, 'the same-name item is not touched');
      assert.deepEqual(await surface.undoAdd(sam, op), { status: 'undone' });
      assert.equal((await item('semi').get()).get('quantity'), 1);
    });

    test('explicit merge into an item no longer needed is target_changed: nothing written, and a replay answers the same', async () => {
      await seedItem('bought', { status: 'purchased', purchasedByUid: max.uid });
      const op = opId();
      const entries = [{ name: 'Milk', quantity: 1, mergeInto: 'bought' }, { name: 'Bread', quantity: 1 }];
      assert.deepEqual(await surface.add(sam, op, { entries }), { status: 'target_changed', listId: LIST, itemIds: ['bought'] });
      assert.deepEqual(await surface.add(sam, op, { entries }, { when: later(1000) }), { status: 'target_changed', listId: LIST, itemIds: ['bought'] });
      assert.equal((await itemsNamed('Bread')).length, 0);
      assert.equal((await item('bought').get()).get('quantity'), 1);
      assert.equal((await surface.ledger(op).get()).get('summary.noop'), true);
      assert.deepEqual(await surface.add(sam, opId(), { entries: [{ name: 'Milk', quantity: 1, mergeInto: 'nowhere' }] }, { when: later(2000) }),
        { status: 'target_changed', listId: LIST, itemIds: ['nowhere'] });
    });

    test('forceNew: a new item even with the same name still needed', async () => {
      await seedItem('milk');
      const result = await surface.add(sam, opId(), { entries: [{ name: 'Milk', quantity: 1, forceNew: true }] });
      assert.ok(result.status === 'added');
      assert.equal(result.items[0].created, true);
      assert.notEqual(result.items[0].itemId, 'milk');
      assert.equal((await itemsNamed('Milk')).length, 2);
      assert.equal((await item('milk').get()).get('quantity'), 1);
    });

    test('restock: one more package of the soonest batch, or a new one-item batch; Undo reverses each', async () => {
      await seedBatch('beans');
      const one = opId();
      assert.deepEqual(await surface.restock(sam, one), { status: 'restocked', itemId: 'beans', name: 'Beans', created: false, before: 3, after: 4 });
      assert.equal(await packagesOf('beans'), 4);
      assert.equal((await batch('beans').get()).get('updatedByUid'), sam.uid);
      assert.deepEqual(await surface.undoRestock(sam, one), { status: 'undone' });
      assert.equal(await packagesOf('beans'), 3);
      const fresh = opId();
      const made = await surface.restock(sam, fresh, { barcode: '96385074', name: 'Lentils' }, { when: later(3000) });
      assert.ok(made.status === 'restocked' && made.created);
      assert.equal((await batch(made.itemId).get()).get('addedByUid'), sam.uid);
      assert.deepEqual(await surface.undoRestock(sam, fresh, { when: later(4000) }), { status: 'undone' });
      assert.equal((await batch(made.itemId).get()).exists, false);
    });

    test('restock of a purchased cart item records the same scan credit (SH3-7); its Undo takes it back', async () => {
      await seedBatch('beans');
      const purchase = opId();
      await seedItem('beans-item', { name: 'Beans', nameKey: 'beans', quantity: 2, barcode: EAN, status: 'purchased', purchasedByUid: sam.uid, purchasedAt: Timestamp.fromDate(at), purchaseOpId: purchase });
      const op = opId();
      assert.deepEqual(await surface.restock(sam, op), { status: 'restocked', itemId: 'beans', name: 'Beans', created: false, before: 3, after: 4 });
      const credit = house(H).collection('scan-credits').doc(purchase);
      assert.deepEqual([(await credit.get()).get('quantity'), (await credit.get()).get('consumedByTripId'), (await credit.get()).get('itemId')], [1, null, 'beans-item']);
      assert.deepEqual(await surface.undoRestock(sam, op), { status: 'undone' });
      assert.equal((await credit.get()).exists, false);
    });

    test('Undo after the created item or batch was deleted and restored (same id, same fields) is changed_since and the restored one stays', async () => {
      const add = opId();
      const added = await surface.add(sam, add, { entries: [{ name: 'oat milk', quantity: 1 }] });
      assert.ok(added.status === 'added' && added.items[0].created);
      const itemRef = item(added.items[0].itemId);
      const itemData = (await itemRef.get()).data()!;
      await itemRef.delete();
      await itemRef.set(itemData);
      await surface.refused(surface.undoAdd(sam, add), 'changed_since');
      assert.equal((await itemRef.get()).exists, true, 'the restored item is not deleted');

      const restock = opId();
      const made = await surface.restock(sam, restock, { barcode: '96385074', name: 'Lentils' }, { when: later(3000) });
      assert.ok(made.status === 'restocked' && made.created);
      const batchRef = batch(made.itemId);
      const batchData = (await batchRef.get()).data()!;
      await batchRef.delete();
      await batchRef.set(batchData);
      await surface.refused(surface.undoRestock(sam, restock, { when: later(4000) }), 'changed_since');
      assert.equal((await batchRef.get()).exists, true, 'the restored batch is not deleted');
    });

    test('use-up: one package from the soonest batch; Undo puts it back', async () => {
      await seedBatch('beans', { packages: 1, quantity: 1 });
      const op = opId();
      const used = await surface.use(sam, op);
      assert.ok(used.status === 'used');
      assert.deepEqual([used.before, used.after, used.remaining, used.askAddToList], [1, 0, 0, true]);
      assert.equal(await packagesOf('beans'), 0);
      assert.deepEqual(await surface.undoUse(sam, op), { status: 'undone' });
      assert.equal(await packagesOf('beans'), 1);
      assert.deepEqual(await surface.use(sam, opId(), { barcode: '96385074', name: 'Pasta' }, { when: later(3000) }), { status: 'not_stocked', name: 'Pasta' });
    });

    test('library save: create-only under the normalised barcode; a second save leaves the first product', async () => {
      const saved = await surface.save(sam, opId(), { barcode: '400-6381-333931', name: '  Beans  in tomato ', allergens: ['soy'], nutriScore: 'b' });
      assert.deepEqual(saved, { status: 'saved', productId: EAN, name: 'Beans in tomato' });
      const stored = (await product(EAN).get()).data()!;
      assert.equal(stored.createdByUid, sam.uid);
      assert.deepEqual(stored.allergens, ['soy']);
      assert.equal(stored.nutriScore, 'b');
      assert.equal(stored.imageUrl, '');
      assert.equal(stored.deviceAttribution, undefined, 'a product stores no device field (its rules allow none)');
      assert.deepEqual(await surface.save(max, opId(), { barcode: EAN, name: 'Other name' }, { when: later(1000) }), { status: 'exists', productId: EAN });
      assert.equal((await product(EAN).get()).get('name'), 'Beans in tomato');
      await surface.refused(surface.save(sam, opId(), { barcode: '12ab', name: 'x' }, { when: later(2000) }), 'invalid');
      await surface.refused(surface.save(sam, opId(), { barcode: EAN, name: 'x', imageUrl: 'https://evil.example/x.png' }, { when: later(3000) }), 'invalid');
    });

    test('replay of the same opId: one write, the stored answer; another target under it is a conflict', async () => {
      const add = opId();
      const first = await surface.add(sam, add, { entries: [{ name: 'Eggs', quantity: 1 }] });
      assert.deepEqual(await surface.add(sam, add, { entries: [{ name: 'Eggs', quantity: 1 }] }, { when: later(1000) }), first);
      assert.equal((await itemsNamed('Eggs')).length, 1);
      await seedBatch('beans');
      const restock = opId();
      await surface.restock(sam, restock, {}, { when: later(2000) });
      await surface.restock(sam, restock, {}, { when: later(3000) });
      assert.equal(await packagesOf('beans'), 4, 'restocked once');
      await surface.refused(surface.restock(sam, restock, { barcode: '96385074', name: 'Lentils' }, { when: later(4000) }), 'conflict');
      const save = opId();
      const saved = await surface.save(sam, save, { barcode: EAN, name: 'Beans' }, { when: later(5000) });
      assert.deepEqual(await surface.save(sam, save, { barcode: EAN, name: 'Beans' }, { when: later(6000) }), saved);
    });

    test('Undo: by the same person inside the window only; after it, undo_expired; a second Undo answers already', async () => {
      const op = opId();
      const result = await surface.add(sam, op, { entries: [{ name: 'Butter', quantity: 1 }] });
      assert.ok(result.status === 'added');
      await surface.refused(surface.undoAdd(max, op), 'forbidden');
      assert.deepEqual(await surface.undoAdd(sam, op), { status: 'undone' });
      assert.equal((await itemsNamed('Butter')).length, 0);
      assert.deepEqual(await surface.undoAdd(sam, op, { when: later(3000) }), { status: 'already' });
      await surface.refused(surface.add(sam, op, { entries: [{ name: 'Butter', quantity: 1 }] }, { when: later(4000) }), 'already_undone');
      const late = opId();
      await surface.add(sam, late, { entries: [{ name: 'Jam', quantity: 1 }] }, { when: later(5000) });
      await surface.refused(surface.undoAdd(sam, late, { when: later(5000 + 16_000) }), 'undo_expired');
      assert.equal((await itemsNamed('Jam')).length, 1);
    });

    test('Undo after another member changed the same item is refused and their change stays', async () => {
      const op = opId();
      await surface.add(sam, op, { entries: [{ name: 'Yoghurt', quantity: 1 }] });
      const [yoghurt] = await itemsNamed('Yoghurt');
      await yoghurt.ref.update({ quantity: 3, editedByUid: max.uid });
      await surface.refused(surface.undoAdd(sam, op), 'changed_since');
      assert.equal((await yoghurt.ref.get()).get('quantity'), 3);
      await seedBatch('beans');
      const use = opId();
      await surface.use(sam, use, {}, { when: later(3000) });
      await batch('beans').update({ packages: 5, quantity: 5, updatedByUid: max.uid });
      await surface.refused(surface.undoUse(sam, use, { when: later(4000) }), 'changed_since');
      assert.equal(await packagesOf('beans'), 5);
    });

    test('the Undo arrives first: a tombstone, and the operation is refused when it comes', async () => {
      await seedBatch('beans');
      const op = opId();
      assert.deepEqual(await surface.undoRestock(sam, op, { when: at }), { status: 'not_applied' });
      await surface.refused(surface.restock(sam, op, {}, { when: later(1000) }), 'already_undone');
      assert.equal(await packagesOf('beans'), 3);
    });

    test('a member removed mid-request (after authorization, before the write) writes nothing', async () => {
      const op = opId();
      const entries = [{ name: 'Cheese', quantity: 1 }];
      let run: () => Promise<unknown>;
      if (surface.name === 'personal') {
        const member = await authorizeMember({ idToken: tokens[sam.uid], householdId: H }, 'shopping.edit');
        const ctx = personalOperationContext({ uid: member.uid, name: '', recheck: member.recheck }, at, op,
          personalLedger({ db: adminDb, householdId: H, uid: member.uid, capability: 'shopping.add', opId: op, now: at }));
        run = () => addShoppingItemsAs(adminDb, H, { listId: LIST, entries }, ctx);
      } else {
        const authority = await authorizeDeviceAction({ idToken: tablet.idToken, householdId: H, capability: 'shopping.add', actorUid: sam.uid, opId: op }, { clock: () => at });
        run = () => addShoppingItemsAs(adminDb, H, { listId: LIST, entries }, deviceOperationContext(authority));
      }
      const membership = (await house(H).collection('members').doc(sam.uid).get()).data()!;
      await house(H).collection('members').doc(sam.uid).delete();
      try {
        await surface.refused(run(), 'member_removed');
      } finally {
        await house(H).collection('members').doc(sam.uid).set(membership);
      }
      assert.equal((await itemsNamed('Cheese')).length, 0);
      assert.equal((await surface.ledger(op).get()).exists, false);
    });

    test('a tick by a member removed mid-request (after authorization, before the write) writes nothing', async () => {
      await seedItem('milk');
      const op = opId();
      let run: () => Promise<unknown>;
      if (surface.name === 'personal') {
        const member = await authorizeMember({ idToken: tokens[sam.uid], householdId: H }, 'shopping.edit');
        const ctx = personalOperationContext({ uid: member.uid, name: '', recheck: member.recheck }, at, op,
          personalLedger({ db: adminDb, householdId: H, uid: member.uid, capability: 'shopping.tick', opId: op, now: at }));
        run = () => tickShoppingItemAs(adminDb, H, { listId: LIST, itemId: 'milk' }, ctx);
      } else {
        const authority = await authorizeDeviceAction({ idToken: tablet.idToken, householdId: H, capability: 'shopping.tick', actorUid: sam.uid, opId: op }, { clock: () => at });
        run = () => tickShoppingItemAs(adminDb, H, { listId: LIST, itemId: 'milk' }, deviceOperationContext(authority));
      }
      const membership = (await house(H).collection('members').doc(sam.uid).get()).data()!;
      await house(H).collection('members').doc(sam.uid).delete();
      try {
        await surface.refused(run(), 'member_removed');
      } finally {
        await house(H).collection('members').doc(sam.uid).set(membership);
      }
      assert.equal((await item('milk').get()).get('status'), 'needed');
      assert.equal((await surface.ledger(op).get()).exists, false);
    });

    test('another household is refused and nothing is written there', async () => {
      await house(H2).collection('pantry-inventory').doc('beans').set({ name: 'Beans', nameKey: 'beans', location: 'Pantry', unit: 'items', packages: 3, quantity: 3, schemaVersion: 2, barcode: EAN });
      await surface.refused(surface.restock(sam, opId(), {}, { householdId: H2 }), 'other_household');
      assert.equal((await house(H2).collection('pantry-inventory').doc('beans').get()).get('packages'), 3);
    });

    test('the Pantry view: Used one and +1 on the chosen batch with their Undo; a replay for another batch is a conflict', async () => {
      await seedBatch('beans-soon', { packages: 1, quantity: 1, expiryDate: '2026-12-01' });
      await seedBatch('beans-later', { packages: 2, quantity: 2, expiryDate: '2027-02-01' });
      const use = opId();
      assert.deepEqual(await surface.useBatch(sam, use, 'beans-soon'), { status: 'used', itemId: 'beans-soon', name: 'Beans', before: 1, after: 0, remaining: 2, askAddToList: false });
      assert.equal((await batch('beans-soon').get()).get('updatedByUid'), sam.uid);
      assert.equal((await surface.ledger(use).get()).get('capability'), 'pantry.useUp');
      assert.deepEqual(await surface.undoUse(sam, use), { status: 'undone' });
      assert.equal(await packagesOf('beans-soon'), 1);
      const add = opId();
      assert.deepEqual(await surface.addBatch(sam, add, 'beans-later', { when: later(3000) }), { status: 'restocked', itemId: 'beans-later', name: 'Beans', created: false, before: 2, after: 3 });
      assert.equal((await surface.ledger(add).get()).get('capability'), 'pantry.restock');
      assert.deepEqual(await surface.undoRestock(sam, add, { when: later(4000) }), { status: 'undone' });
      assert.equal(await packagesOf('beans-later'), 2);
      const again = opId();
      await surface.addBatch(sam, again, 'beans-later', { when: later(5000) });
      await surface.refused(surface.addBatch(sam, again, 'beans-soon', { when: later(5500) }), 'conflict');
      assert.deepEqual(await surface.addBatch(sam, opId(), 'gone', { when: later(6000) }), { status: 'gone' });
    });

    test('the Pantry view: Out of this empties the product (asks to add, adds nothing), a discard is recorded as one, and each Undo puts every package back', async () => {
      await seedBatch('beans-a', { packages: 2, quantity: 2 });
      await seedBatch('beans-b', { packages: 1, quantity: 1, expiryDate: '2026-12-01' });
      const out = opId();
      assert.deepEqual(await surface.outOf(sam, out, ['beans-a', 'beans-b']), {
        status: 'emptied', reason: 'used', name: 'Beans', batches: [{ itemId: 'beans-a', before: 2 }, { itemId: 'beans-b', before: 1 }], askAddToList: true,
      });
      assert.equal((await list().collection('items').get()).size, 0, 'nothing goes on a list without a tap');
      assert.equal((await surface.ledger(out).get()).get('capability'), 'pantry.outOf');
      assert.deepEqual(await surface.undoOutOf(sam, out), { status: 'undone' });
      assert.deepEqual([await packagesOf('beans-a'), await packagesOf('beans-b')], [2, 1]);
      const toss = opId();
      const tossed = await surface.discard(sam, toss, ['beans-b'], { when: later(3000) });
      assert.ok(tossed.status === 'emptied' && tossed.reason === 'discarded' && !tossed.askAddToList);
      assert.equal((await surface.ledger(toss).get()).get('capability'), 'pantry.discard');
      await surface.refused(surface.undoDiscard(max, toss, { when: later(4000) }), 'forbidden');
      await batch('beans-b').update({ packages: 1, quantity: 1, updatedByUid: max.uid });
      await surface.refused(surface.undoDiscard(sam, toss, { when: later(5000) }), 'changed_since');
      assert.equal(await packagesOf('beans-b'), 1);
    });

    test('the Pantry view: correcting, moving and deleting a batch (PIN on a tablet); deleting needs shopping.delete', async () => {
      await seedBatch('beans-a');
      await seedBatch('beans-b');
      const editAnswer = await surface.editBatch(sam, opId(), { itemId: 'beans-a', name: 'Black beans', packages: 4, expiryDate: '2027-01-15' });
      const edited = (await batch('beans-a').get()).data()!;
      assert.deepEqual(editAnswer, { status: 'saved', itemId: 'beans-a', name: 'Black beans', at: edited.updatedAt.toMillis() });
      assert.deepEqual([edited.name, edited.nameKey, edited.packages, edited.quantity, edited.expiryDate, edited.updatedByUid], ['Black beans', 'black beans', 4, 4, '2027-01-15', sam.uid]);
      assert.deepEqual(await surface.moveBatches(sam, opId(), ['beans-a', 'beans-b'], 'Fridge', { when: later(1000) }), { status: 'moved', name: 'Black beans', count: 2, location: 'Fridge' });
      assert.equal((await batch('beans-b').get()).get('location'), 'Fridge');
      await surface.refused(surface.editBatch(sam, opId(), { itemId: 'beans-a', packages: 0 }, { when: later(2000) }), 'invalid');
      await surface.refused(surface.deleteBatches(sam, opId(), ['beans-a'], { when: later(3000) }), 'forbidden');
      assert.equal((await batch('beans-a').get()).exists, true);
      assert.deepEqual(await surface.deleteBatches(owner, opId(), ['beans-a', 'beans-b'], { when: later(4000) }), { status: 'deleted', name: 'Black beans', count: 2 });
      assert.equal((await pantry().get()).size, 0);
    });

    test('a tick: the person is the buyer and the opId the purchaseOpId; someone else\'s purchase stays; Undo only by the same person while unchanged', async () => {
      await seedItem('milk');
      const op = opId();
      assert.deepEqual(await surface.tick(sam, op, 'milk'), { status: 'ticked', listId: LIST, itemId: 'milk', name: 'Milk' });
      const ticked = (await item('milk').get()).data()!;
      assert.deepEqual([ticked.status, ticked.purchasedByUid, ticked.purchaseOpId], ['purchased', sam.uid, op]);
      assert.equal(Boolean(ticked.purchaseDeviceAttribution), surface.device);
      assert.equal((await surface.ledger(op).get()).get('capability'), 'shopping.tick');
      // A resend of the same tick answers the stored result and writes nothing more.
      assert.deepEqual(await surface.tick(sam, op, 'milk', { when: later(500) }), { status: 'ticked', listId: LIST, itemId: 'milk', name: 'Milk' });
      // Someone else ticking the same item meanwhile keeps the first purchase.
      const second = await surface.tick(max, opId(), 'milk', { when: later(800) });
      assert.equal(second.status, 'already');
      assert.equal((await item('milk').get()).get('purchasedByUid'), sam.uid);
      await surface.refused(surface.undoTick(max, op), 'forbidden');
      assert.deepEqual(await surface.undoTick(sam, op), { status: 'undone' });
      const undone = (await item('milk').get()).data()!;
      assert.deepEqual([undone.status, undone.purchasedByUid, undone.undoOpId, 'purchaseDeviceAttribution' in undone], ['needed', null, op, false]);
      // Ticked again by Max: Sam's old Undo never takes Max's purchase back.
      const again = opId();
      await surface.tick(sam, again, 'milk', { when: later(3000) });
      await item('milk').update({ purchasedByUid: max.uid, purchaseOpId: 'max-tick' });
      await surface.refused(surface.undoTick(sam, again, { when: later(4000) }), 'changed_since');
      assert.equal((await item('milk').get()).get('purchaseOpId'), 'max-tick');
      assert.equal((await surface.tick(sam, opId(), 'gone', { when: later(5000) })).status, 'gone');
    });

    test('the cart: Not bought puts a purchase back on the list and its Undo puts the same purchase back; only the same person, only while unchanged', async () => {
      await seedItem('milk', { status: 'purchased', purchasedByUid: owner.uid, purchasedAt: Timestamp.fromDate(new Date('2026-11-21T18:00:00Z')), purchaseOpId: 'bought-1' });
      const before = (await item('milk').get()).data();
      const op = opId();
      assert.deepEqual(await surface.untick(sam, op, 'milk'), { status: 'unticked', listId: LIST, itemId: 'milk', name: 'Milk' });
      assert.deepEqual([(await item('milk').get()).get('status'), (await item('milk').get()).get('purchasedByUid')], ['needed', null]);
      assert.equal((await surface.ledger(op).get()).get('capability'), 'shopping.untick');
      await surface.refused(surface.undoUntick(max, op), 'forbidden');
      assert.deepEqual(await surface.undoUntick(sam, op, { when: later(2500) }), { status: 'undone' });
      assert.deepEqual((await item('milk').get()).data(), before);
      const again = opId();
      await surface.untick(sam, again, 'milk', { when: later(3000) });
      await item('milk').update({ status: 'purchased', purchasedByUid: max.uid, purchaseOpId: 'bought-2' });
      await surface.refused(surface.undoUntick(sam, again, { when: later(4000) }), 'changed_since');
      assert.equal((await item('milk').get()).get('purchaseOpId'), 'bought-2');
      assert.equal((await surface.untick(sam, opId(), 'gone', { when: later(5000) })).status, 'gone');
    });

    test('the item sheet: an edit writes only the changed fields and its Undo puts them back; Remove needs shopping.delete and its Undo restores the item', async () => {
      await seedItem('milk');
      const before = (await item('milk').get()).data();
      const edit = opId();
      assert.deepEqual(await surface.editItem(sam, edit, { itemId: 'milk', quantity: 4, category: 'drinks' }), { status: 'saved', listId: LIST, itemId: 'milk', name: 'Milk' });
      const edited = (await item('milk').get()).data()!;
      assert.deepEqual([edited.name, edited.quantity, edited.category, edited.categorySource, edited.editedByUid], ['Milk', 4, 'Drinks', 'manual', sam.uid]);
      assert.equal((await surface.ledger(edit).get()).get('capability'), 'shopping.editItem');
      await surface.refused(surface.editItem(sam, opId(), { itemId: 'milk', quantity: 0 }, { when: later(1000) }), 'invalid');
      assert.deepEqual(await surface.undoEdit(sam, edit), { status: 'undone' });
      assert.deepEqual((await item('milk').get()).data(), before);
      await surface.refused(surface.remove(sam, opId(), 'milk', { when: later(3000) }), 'forbidden');
      const remove = opId();
      assert.deepEqual(await surface.remove(owner, remove, 'milk', { when: later(4000) }), { status: 'removed', listId: LIST, itemId: 'milk', name: 'Milk' });
      assert.equal((await item('milk').get()).exists, false);
      assert.equal((await surface.ledger(remove).get()).get('capability'), 'shopping.remove');
      assert.deepEqual(await surface.undoRemove(owner, remove, { when: later(5000) }), { status: 'undone' });
      assert.deepEqual((await item('milk').get()).data(), before);
    });

    test('a member removed mid-request (after authorization, before the write) empties nothing', async () => {
      await seedBatch('beans');
      const op = opId();
      let run: () => Promise<unknown>;
      if (surface.name === 'personal') {
        const member = await authorizeMember({ idToken: tokens[sam.uid], householdId: H }, 'shopping.edit');
        const ctx = personalOperationContext({ uid: member.uid, name: '', recheck: member.recheck }, at, op,
          personalLedger({ db: adminDb, householdId: H, uid: member.uid, capability: 'pantry.outOf', opId: op, now: at }));
        run = () => emptyPantryBatchesAs(adminDb, H, { itemIds: ['beans'] }, 'used', ctx);
      } else {
        const authority = await authorizeDeviceAction({ idToken: tablet.idToken, householdId: H, capability: 'pantry.outOf', actorUid: sam.uid, opId: op }, { clock: () => at });
        run = () => emptyPantryBatchesAs(adminDb, H, { itemIds: ['beans'] }, 'used', deviceOperationContext(authority));
      }
      const membership = (await house(H).collection('members').doc(sam.uid).get()).data()!;
      await house(H).collection('members').doc(sam.uid).delete();
      try {
        await surface.refused(run(), 'member_removed');
      } finally {
        await house(H).collection('members').doc(sam.uid).set(membership);
      }
      assert.equal(await packagesOf('beans'), 3);
      assert.equal((await surface.ledger(op).get()).exists, false);
    });

    test('two people on the same list at once: concurrent additions of one product all count', async () => {
      await seedItem('bananas', { name: 'Bananas', nameKey: 'bananas', category: 'Produce' });
      await Promise.all([
        surface.add(sam, opId(), { entries: [{ name: 'Bananas', quantity: 1 }] }),
        surface.add(max, opId(), { entries: [{ name: 'bananas', quantity: 2 }] }),
        personal.add(max, opId(), { entries: [{ name: 'Bananas', quantity: 1 }] }),
      ]);
      assert.equal((await item('bananas').get()).get('quantity'), 5);
      assert.equal((await itemsNamed('Bananas')).length, 1);
    });

    test('the same product scanned several times: each scan counts once, a resent scan does not', async () => {
      await seedBatch('beans', { packages: 1, quantity: 1 });
      const scans = [opId(), opId(), opId()];
      for (const [index, op] of scans.entries()) await surface.restock(sam, op, {}, { when: later(index * 1000) });
      await surface.restock(sam, scans[2], {}, { when: later(4000) });
      assert.equal(await packagesOf('beans'), 4);
      const add = [opId(), opId()];
      await Promise.all(add.map((op) => surface.add(sam, op, { entries: [{ name: 'Tea', quantity: 1 }] }, { when: later(5000) })));
      await surface.add(sam, add[0], { entries: [{ name: 'Tea', quantity: 1 }] }, { when: later(6000) });
      const tea = await itemsNamed('Tea');
      assert.equal(tea.reduce((sum, doc) => sum + (doc.get('quantity') as number), 0), 2);
    });

    test('purchases made offline: a queued replay applies once; one older than the bound is stale', async () => {
      await seedBatch('beans');
      const op = opId();
      await surface.use(sam, op, {}, { queuedAgoMs: 2 * 60 * 60 * 1000 });
      await surface.use(sam, op, {}, { queuedAgoMs: 2 * 60 * 60 * 1000, when: later(1000) });
      assert.equal(await packagesOf('beans'), 2);
      assert.equal((await surface.ledger(op).get()).get('deviceCreatedAt'), new Date(at.getTime() - 2 * 60 * 60 * 1000).toISOString());
      const staleAge = surface.name === 'personal' ? 6 * 24 * 60 * 60 * 1000 + 60_000 : 24 * 60 * 60 * 1000 + 60_000;
      await surface.refused(surface.use(sam, opId(), {}, { queuedAgoMs: staleAge, when: later(2000) }), 'stale_intent');
      assert.equal(await packagesOf('beans'), 2);
    });

    test('conflicting inventory edits: a use racing a phone edit never loses either', async () => {
      await seedBatch('beans', { packages: 10, quantity: 10 });
      await Promise.all([
        surface.use(sam, opId()),
        adminDb.runTransaction(async (tx) => {
          const current = (await tx.get(batch('beans'))).get('packages') as number;
          tx.update(batch('beans'), { packages: current + 5, quantity: current + 5, updatedByUid: max.uid });
        }),
        surface.use(max, opId(), {}, { when: later(500) }),
      ]);
      assert.equal(await packagesOf('beans'), 13);
    });
  });
}

describe('personal path only', () => {
  test('a request made for another account is never applied (wrong_account)', async () => {
    await assert.rejects(addShoppingItemsForMember({ ...personalRequest(sam, opId()), uid: max.uid, listId: LIST, entries: [{ name: 'Milk', quantity: 1 }] }, personalOptions()),
      (error: unknown) => error instanceof PersonalScanError && error.code === 'wrong_account');
    assert.equal((await itemsNamed('Milk')).length, 0);
    await seedItem('milk');
    // Remove needs shopping.delete, which the owner has.
    for (const [write, who] of [[tickShoppingItemForMember, sam], [removeShoppingItemForMember, owner]] as const) {
      await assert.rejects(write({ ...personalRequest(who, opId()), uid: max.uid, listId: LIST, itemId: 'milk' }, personalOptions()),
        (error: unknown) => error instanceof PersonalScanError && error.code === 'wrong_account');
    }
    assert.equal((await item('milk').get()).get('status'), 'needed');
  });

  test('an edit made in the cart saves on the purchased item; an edit made on the list is not applied once it was bought', async () => {
    await seedItem('milk', { status: 'purchased', purchasedByUid: sam.uid });
    const cart = await editShoppingItemForMember({ ...personalRequest(sam, opId()), listId: LIST, itemId: 'milk', quantity: 3, status: 'purchased' }, personalOptions());
    assert.equal(cart.status, 'saved');
    assert.equal((await item('milk').get()).get('quantity'), 3);
    const listEdit = await editShoppingItemForMember({ ...personalRequest(sam, opId()), listId: LIST, itemId: 'milk', quantity: 5 }, personalOptions());
    assert.equal(listEdit.status, 'gone');
    assert.equal((await item('milk').get()).get('quantity'), 3);
    await assert.rejects(editShoppingItemForMember({ ...personalRequest(sam, opId()), listId: LIST, itemId: 'milk', quantity: 5, status: 'bought' }, personalOptions()),
      (error: unknown) => error instanceof OperationError && error.code === 'invalid');
  });

  test('a member without shopping.edit is refused; a revoked sign-in is refused', async () => {
    await seedItem('milk');
    await assert.rejects(restockPantryItemForMember({ ...personalRequest(noEdit, opId()), barcode: EAN, name: 'Beans' }, personalOptions()),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'forbidden');
    // The Shopping page's own writes (EH-23) pass the same gate: a tick needs shopping.edit.
    await assert.rejects(tickShoppingItemForMember({ ...personalRequest(noEdit, opId()), listId: LIST, itemId: 'milk' }, personalOptions()),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'forbidden');
    await adminAuth.revokeRefreshTokens(noEdit.uid);
    await assert.rejects(restockPantryItemForMember({ ...personalRequest(noEdit, opId()), barcode: EAN, name: 'Beans' }, personalOptions()),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'unauthenticated');
    await assert.rejects(removeShoppingItemForMember({ ...personalRequest(noEdit, opId()), listId: LIST, itemId: 'milk' }, personalOptions()),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'unauthenticated');
    const milk = (await item('milk').get()).data()!;
    assert.deepEqual([milk.status, milk.purchaseOpId], ['needed', undefined]);
  });

  test('a scan add keeps the barcode, photo, package size and chosen category; bad extras are invalid', async () => {
    const photo = 'https://images.openfoodfacts.org/images/products/400/638/133/3931/front_en.3.400.jpg';
    const result = await addShoppingItemsForMember({
      ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Oat drink', quantity: 1, size: 1, sizeUnit: 'L' }],
      barcode: EAN, imageUrl: photo, selectedCategory: 'pantry',
    }, personalOptions());
    assert.ok(result.status === 'added');
    const stored = (await item(result.items[0].itemId).get()).data()!;
    assert.deepEqual([stored.barcode, stored.imageUrl, stored.size, stored.sizeUnit, stored.category, stored.categorySource], [EAN, photo, 1, 'L', 'Pantry', 'manual']);
    await assert.rejects(addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'x', quantity: 1 }], imageUrl: 'https://evil.example/a.png' }, personalOptions()),
      (error: unknown) => error instanceof OperationError && error.code === 'invalid');
    await assert.rejects(addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'x', quantity: 1 }], categorize: 'now' }, personalOptions()),
      (error: unknown) => error instanceof OperationError && error.code === 'invalid');
    // A category not on the list is ignored (the name's own category is used).
    const other = await addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Cheddar', quantity: 1 }], selectedCategory: 'Beverages' }, personalOptions());
    assert.ok(other.status === 'added');
    assert.equal((await item(other.items[0].itemId).get()).get('categorySource'), 'local');
    assert.equal('pendingCategory' in other.items[0], false);
  });

  test('package sizes stay apart (QA3-4 review): two sizes of one name are two items; one size raises its own item', async () => {
    const two = await addShoppingItemsForMember({
      ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Chicken', quantity: 1, size: 2, sizeUnit: 'lb' }, { name: 'Chicken', quantity: 1, size: 3, sizeUnit: 'lb' }],
    }, personalOptions());
    assert.ok(two.status === 'added');
    const sizes = async () => (await itemsNamed('Chicken')).map((doc) => [doc.get('size'), doc.get('quantity')]).sort((a, b) => Number(a[0]) - Number(b[0]));
    assert.deepEqual(await sizes(), [[2, 1], [3, 1]]);
    // A later 3 lb add raises the 3 lb item; an unsized one raises the first match, as before.
    const again = await addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Chicken', quantity: 1, size: 3, sizeUnit: 'LB' }] }, personalOptions());
    assert.ok(again.status === 'added');
    assert.deepEqual(await sizes(), [[2, 1], [3, 2]]);
    // With the 2 lb item first on the list (ids in order), a 3 lb add still finds the 3 lb item (Codex 4866094668).
    await seedItem('aa-beef-2lb', { name: 'Beef', nameKey: 'beef', size: 2, sizeUnit: 'lb' });
    await seedItem('zz-beef-3lb', { name: 'Beef', nameKey: 'beef', size: 3, sizeUnit: 'lb' });
    const beef = await addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Beef', quantity: 1, size: 3, sizeUnit: 'lb' }] }, personalOptions());
    assert.ok(beef.status === 'added');
    assert.deepEqual((await itemsNamed('Beef')).map((doc) => [doc.id, doc.get('quantity')]), [['aa-beef-2lb', 1], ['zz-beef-3lb', 2]]);
    // An unsized needed item takes one size per add; another size in the same add is new.
    await seedItem('rice', { name: 'Rice', nameKey: 'rice' });
    const rice = await addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Rice', quantity: 1, size: 1, sizeUnit: 'kg' }, { name: 'Rice', quantity: 1, size: 5, sizeUnit: 'kg' }] }, personalOptions());
    assert.ok(rice.status === 'added');
    assert.deepEqual((await itemsNamed('Rice')).map((doc) => [doc.id === 'rice', doc.get('quantity'), doc.get('size') ?? null]).sort(), [[false, 1, 5], [true, 2, null]]);
  });

  test('the share target\'s saved link (sourceUrl): on a new item only, never on a merge; anything but a normalised http(s) URL is invalid; a tablet never passes it', async () => {
    const link = 'https://example.com/oat-milk';
    const op = opId();
    const shared = await addShoppingItemsForMember({ ...personalRequest(sam, op), listId: LIST, entries: [{ name: 'Oat milk', quantity: 1, forceNew: true }], sourceUrl: link, categorize: 'later' }, personalOptions());
    assert.ok(shared.status === 'added' && shared.items[0].created);
    assert.equal((await item(shared.items[0].itemId).get()).get('sourceUrl'), link);
    // A resend of the same opId is answered from the ledger: still one item.
    assert.deepEqual(await addShoppingItemsForMember({ ...personalRequest(sam, op), listId: LIST, entries: [{ name: 'Oat milk', quantity: 1, forceNew: true }], sourceUrl: link, categorize: 'later' }, personalOptions()), shared);
    assert.equal((await itemsNamed('Oat milk')).length, 1);
    // Its Undo removes the item with its link.
    assert.deepEqual(await undoShoppingAddForMember(personalRequest(sam, op), personalOptions({ when: later(2000) })), { status: 'undone' });
    assert.equal((await itemsNamed('Oat milk')).length, 0);
    // A merge leaves the item it raises as it was (no link written onto it).
    await seedItem('milk');
    const merged = await addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Milk', quantity: 1 }], sourceUrl: link }, personalOptions());
    assert.ok(merged.status === 'added' && !merged.items[0].created);
    assert.equal((await item('milk').get()).get('sourceUrl'), undefined);
    for (const bad of ['javascript:alert(1)', 'ftp://example.com/a', 'example.com/a', 'https://example.com/a b', `https://example.com/${'a'.repeat(2048)}`, 42, '']) {
      await assert.rejects(addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Rye', quantity: 1 }], sourceUrl: bad }, personalOptions()),
        (error: unknown) => error instanceof OperationError && error.code === 'invalid', String(bad).slice(0, 40));
    }
    assert.equal((await itemsNamed('Rye')).length, 0);
    // The tablet's add has no saved link: a field sent anyway is not stored.
    const fromTablet = (await addShoppingItemsFromTablet({ ...deviceRequest(sam, opId()), listId: LIST, entries: [{ name: 'Rye', quantity: 1 }], sourceUrl: link } as Parameters<typeof addShoppingItemsFromTablet>[0], deviceOptions())).result;
    assert.ok(fromTablet.status === 'added');
    assert.equal((await item(fromTablet.items[0].itemId).get()).get('sourceUrl'), undefined);
  });

  test('categorize later: an unknown name is pending; once a late category lands, its Undo is refused (changed_since)', async () => {
    const op = opId();
    const result = await addShoppingItemsForMember({ ...personalRequest(sam, op), listId: LIST, entries: [{ name: 'Gochujang', quantity: 1 }], categorize: 'later' }, personalOptions());
    assert.ok(result.status === 'added');
    const ref = item(result.items[0].itemId);
    assert.equal((await ref.get()).get('categorySource'), 'pending');
    assert.equal(result.items[0].created && result.items[0].pendingCategory, true);
    await ref.update({ category: 'Condiments', categorySource: 'ai' });
    await assert.rejects(undoShoppingAddForMember(personalRequest(sam, op), personalOptions({ when: later(2000) })),
      (error: unknown) => error instanceof OperationError && error.code === 'changed_since');
    assert.equal((await ref.get()).exists, true);
  });

  test('categorize later on a queued replay: nobody waits to sort it, so an unknown name is fallback, not pending', async () => {
    const result = await addShoppingItemsForMember({ ...personalRequest(sam, opId()), listId: LIST, entries: [{ name: 'Doenjang', quantity: 1 }], categorize: 'later', queued: { createdAt: at.toISOString() } }, personalOptions());
    assert.ok(result.status === 'added' && result.items[0].created);
    assert.equal('pendingCategory' in result.items[0], false);
    assert.equal((await item(result.items[0].itemId).get()).get('categorySource'), 'fallback');
  });

  test('personal and tablet ledgers never answer for each other: the same opId on both applies on each', async () => {
    await seedBatch('beans');
    const op = opId();
    await restockPantryItemAs(adminDb, H, { barcode: EAN, name: 'Beans' }, personalOperationContext({ uid: sam.uid, name: '', recheck: async () => undefined }, at, op,
      personalLedger({ db: adminDb, householdId: H, uid: sam.uid, capability: 'pantry.restock', opId: op, now: at })));
    await device.restock(sam, op, {}, { when: later(1000) });
    assert.equal(await packagesOf('beans'), 5);
    assert.equal((await personalOpRef(adminDb, H, op).get()).get('actorUid'), sam.uid);
  });
});

describe('put away (SH3-7): the tablet runs the phone\'s own trip', () => {
  test('the same cart put away from a phone and from a tablet credits the same pantry and clears the same items; only the trip records the tablet', async () => {
    const outcomes: Array<{ pantry: unknown[]; items: number; trip: Record<string, unknown> }> = [];
    for (const surface of ['personal', 'device'] as const) {
      await adminDb.recursiveDelete(list().collection('items'));
      await adminDb.recursiveDelete(pantry());
      await adminDb.recursiveDelete(house(H).collection('trips'));
      at = later(61_000);
      await seedItem('milk', { quantity: 2, status: 'purchased', purchasedByUid: sam.uid, purchasedAt: Timestamp.fromDate(at), purchaseOpId: `p-${surface}` });
      await seedItem('soap', { name: 'Soap', nameKey: 'soap', category: 'Household', status: 'purchased', purchasedByUid: sam.uid, purchasedAt: Timestamp.fromDate(at), purchaseOpId: `s-${surface}` });
      const items = [
        { itemId: 'milk', seen: { name: 'Milk', quantity: 2, purchaseOpId: `p-${surface}` }, location: 'Fridge', expiryDate: '2026-12-01' },
        { itemId: 'soap', seen: { name: 'Soap', quantity: 1, purchaseOpId: `s-${surface}` }, location: null, expiryDate: null },
      ];
      const tripId = opId();
      const summary = surface === 'personal'
        ? await applyTrip(adminDb, { householdId: H, uid: owner.uid, nowMs: at.getTime(), input: { tripId, listId: LIST, mode: 'putAwayAndClear', items: items as never } })
        : (await putAwayFromTablet({ ...deviceRequest(owner, tripId), listId: LIST, mode: 'putAwayAndClear', items }, deviceOptions())).result;
      const trip = (await house(H).collection('trips').doc(tripId).get()).data()!;
      assert.equal(surface === 'device' ? Boolean(trip.deviceAttribution) : 'deviceAttribution' in trip, surface === 'device', surface);
      assert.ok(summary);
      outcomes.push({
        pantry: (await pantry().get()).docs.map((doc) => [doc.get('name'), doc.get('location'), doc.get('packages'), doc.get('expiryDate'), doc.get('addedByUid')]),
        items: (await list().collection('items').get()).size,
        trip: { mode: trip.mode, appliedByUid: trip.appliedByUid, credited: (trip.items as Array<{ credited: boolean }>).filter((entry) => entry.credited).length },
      });
    }
    assert.deepEqual(outcomes[1], outcomes[0]);
    assert.deepEqual(outcomes[0].pantry, [['Milk', 'Fridge', 2, '2026-12-01', owner.uid]]);
    assert.equal(outcomes[0].items, 0);
  });
});
