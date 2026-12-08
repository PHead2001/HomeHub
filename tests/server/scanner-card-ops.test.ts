import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { AuthorizationError } from '../../src/lib/server/auth';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import { OperationError, type OperationErrorCode } from '../../src/lib/server/operation-errors';
import { personalOpRef } from '../../src/lib/server/personal-ops';
import type { AddResult, ShoppingUndoResult } from '../../src/lib/server/shopping-item-operations';
import type { PantryRestockResult, PantryUndoResult } from '../../src/lib/server/pantry-operations';
import type { LibraryUpdateResult } from '../../src/lib/server/library-operations';
import { pantryBatchFields } from '../../src/lib/shopping/pantry-batches';
import { lookupBarcodeForHousehold } from '../../src/lib/server/barcode-lookup';
import {
  addShoppingItemsForMember,
  putInPantryForMember,
  undoPantryRestockForMember,
  undoShoppingAddForMember,
  updateLibraryProductForMember,
  type PersonalScanRequest,
} from '../../src/lib/server/personal-scanner';
import {
  addShoppingItemsFromTablet,
  undoShoppingAddFromTablet,
  updateLibraryProductFromTablet,
  type DeviceShoppingRequest,
} from '../../src/lib/server/device-shopping';
import { putInPantryFromTablet, undoPantryRestockFromTablet } from '../../src/lib/server/device-pantry';
import { setMyPin, verifyDevicePin } from '../../src/lib/server/pins';
import { deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, type Tablet } from './device-actor-helpers';

// SH3-22 / SH3-23: the scan card's actions on the server, through a person's path and a wall
// tablet's, which must behave the same. Put in pantry (shelf, expiry on the Fridge or Freezer,
// package count and ONE package's size, merged as the Pantry page merges) and Add to list (aisle,
// quantity, barcode), each with "Remember this barcode" in the SAME transaction under the SAME
// opId: on, the product is created in the household library (create-only; never overwriting one
// saved already, so a household's correction survives later scans); off, nothing is saved. Undo
// takes back the stock and the product it created while that product is untouched; a product
// used or corrected meanwhile is kept, and a later change to the stock refuses the Undo. Plus a
// replay of the same opId, a removed member, another household, the owner's scenarios (the same
// product scanned several times, Undo after another member changed the same item, conflicting
// inventory edits), and corrections to a saved product (`library.update`: shopping.edit on a
// phone, PIN level on a tablet).

const H = 'scanner-card-house';
const H2 = 'scanner-card-other';
const owner: Person = { uid: 'sc-owner', email: 'sc.owner@example.test', displayName: 'Olive Stone', role: 'owner' };
const sam: Person = { uid: 'sc-sam', email: 'sc.sam@example.test', displayName: 'Sam', role: 'member' };
const max: Person = { uid: 'sc-max', email: 'sc.max@example.test', displayName: 'Max', role: 'member' };
const otherOwner: Person = { uid: 'sc-other-owner', email: 'sc.other@example.test', displayName: 'Ola', role: 'owner' };
const LIST = 'groceries';
const EAN = '4006381333931';
const UPC = '036000291452';
/** The library id of the UPC-A code (normalised to 13 digits, BL-12). */
const UPC_ID = '0036000291452';
const PINS: Record<string, string> = { [sam.uid]: '2580', [max.uid]: '1470' };
const OFF_PHOTO = 'https://images.openfoodfacts.org/images/products/400/638/133/3931/front_en.3.400.jpg';
const created = new Set<string>();
const time = clock(Date.parse('2026-11-29T15:00:00Z'));
const tokens: Record<string, string> = {};
let tablet: Tablet;

let at: Date;
const later = (ms: number) => new Date(at.getTime() + ms);

const list = () => house(H).collection('shopping-lists').doc(LIST);
const item = (id: string) => list().collection('items').doc(id);
const itemsNamed = async (name: string) => (await list().collection('items').where('name', '==', name).get()).docs;
const pantry = () => house(H).collection('pantry-inventory');
const batch = (id: string) => pantry().doc(id);
const batches = async () => (await pantry().get()).docs;
const product = (id: string) => house(H).collection('barcode-library').doc(id);

type Put = Record<string, unknown>;
type Add = Record<string, unknown>;
type Options = { when?: Date; householdId?: string };

type Surface = {
  name: 'personal' | 'device';
  put(who: Person, op: string, input: Put, options?: Options): Promise<PantryRestockResult>;
  undoPut(who: Person, op: string, options?: Options): Promise<PantryUndoResult>;
  add(who: Person, op: string, input: Add, options?: Options): Promise<AddResult>;
  undoAdd(who: Person, op: string, options?: Options): Promise<ShoppingUndoResult>;
  correct(who: Person, op: string, input: Record<string, unknown>, options?: Options): Promise<LibraryUpdateResult>;
  refused(promise: Promise<unknown>, code: OperationErrorCode | 'member_removed' | 'other_household'): Promise<void>;
  ledger(op: string): FirebaseFirestore.DocumentReference;
};

const personalRequest = (who: Person, op: string, options: Options = {}): PersonalScanRequest => ({
  idToken: tokens[who.uid], householdId: options.householdId ?? H, uid: who.uid, opId: op,
});
const serverClock = (options: Options = {}) => ({ clock: () => options.when ?? at });

const personal: Surface = {
  name: 'personal',
  put: (who, op, input, options) => putInPantryForMember({ ...personalRequest(who, op, options), ...input }, serverClock(options)),
  undoPut: (who, op, options = { when: later(2000) }) => undoPantryRestockForMember(personalRequest(who, op, options), serverClock(options)),
  add: (who, op, input, options) => addShoppingItemsForMember({ ...personalRequest(who, op, options), listId: LIST, entries: [], ...input }, serverClock(options)),
  undoAdd: (who, op, options = { when: later(2000) }) => undoShoppingAddForMember(personalRequest(who, op, options), serverClock(options)),
  correct: (who, op, input, options) => updateLibraryProductForMember({ ...personalRequest(who, op, options), ...input }, serverClock(options)),
  refused: async (promise, code) => {
    await assert.rejects(promise, (error: unknown) => {
      if (code === 'member_removed' || code === 'other_household') {
        assert.ok(error instanceof AuthorizationError, `expected AuthorizationError, got ${String(error)}`);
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
});
const DEVICE_CODES: Record<string, string> = { invalid: 'invalid_input', member_removed: 'actor_not_member', other_household: 'wrong_household' };

const device: Surface = {
  name: 'device',
  put: async (who, op, input, options) => (await putInPantryFromTablet({ ...deviceRequest(who, op, options), ...input } as never, serverClock(options))).result,
  undoPut: (who, op, options = { when: later(2000) }) => undoPantryRestockFromTablet(deviceRequest(who, op, options), serverClock(options)),
  add: async (who, op, input, options) => (await addShoppingItemsFromTablet({ ...deviceRequest(who, op, options), listId: LIST, entries: [], ...input }, serverClock(options))).result,
  undoAdd: (who, op, options = { when: later(2000) }) => undoShoppingAddFromTablet(deviceRequest(who, op, options), serverClock(options)),
  // Correcting a saved product is PIN level on a tablet: the person enters their PIN first.
  correct: async (who, op, input, options) => {
    const { pinSessionId } = await verifyDevicePin({ idToken: tablet.idToken, householdId: H, actorUid: who.uid, pin: PINS[who.uid] });
    return (await updateLibraryProductFromTablet({ ...deviceRequest(who, op, options), pinSessionId, ...input }, serverClock(options))).result;
  },
  refused: async (promise, code) => {
    await assert.rejects(promise, (error: unknown) => {
      assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
      assert.equal(error.code, DEVICE_CODES[code] ?? code);
      return true;
    });
  },
  ledger: (op) => house(H).collection('devices').doc(tablet.deviceId).collection('ops').doc(op),
};

/** What the card remembers about milk (the product fields besides its barcode and name). */
const MILK_CARD = { brand: 'Horizon Organic', variant: 'Whole', packageText: '1 gal', category: 'Dairy', location: 'Fridge', imageUrl: OFF_PHOTO, allergens: ['milk'], nutriScore: 'b' };
/** A gallon of milk into the fridge, expiring in a week: one package of 128 fl oz. */
const milkPut = (extra: Put = {}): Put => ({
  barcode: EAN, name: 'Whole Milk', location: 'Fridge', expiryDate: '2026-12-06', packages: 1, packageSize: { amount: 128, unit: 'fl oz' }, ...extra,
});

before(async () => {
  await seedHousehold(H, [owner, sam, max], { timeZone: 'America/Chicago' });
  await seedHousehold(H2, [otherOwner], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  for (const person of [sam, max]) tokens[person.uid] = await personToken(person);
  await setMyPin(sam, { householdId: H, pin: PINS[sam.uid] });
  await setMyPin(max, { householdId: H, pin: PINS[max.uid] });
});

beforeEach(async () => {
  at = time.advance(61_000);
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
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
  for (const person of [sam, max]) await adminAuth.deleteUser(person.uid).catch(() => undefined);
});

for (const surface of [personal, device]) {
  describe(`${surface.name} path: the scan card`, () => {
    test('Put in pantry: shelf, expiry and ONE package size, built as the Pantry page builds a batch; the same card again merges', async () => {
      const op = opId();
      const made = await surface.put(sam, op, milkPut());
      assert.ok(made.status === 'restocked' && made.created);
      assert.equal('library' in made, false, 'remember off: nothing saved');
      const stored = (await batch(made.itemId).get()).data()!;
      const expected = pantryBatchFields({ name: 'Whole Milk', location: 'Fridge', unit: 'fl oz', packages: 1, packageSize: 128, expiryDate: '2026-12-06', barcode: EAN });
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(stored[key], value, key);
      assert.equal(stored.addedByUid, sam.uid);
      assert.equal(stored.updatedByUid, sam.uid);
      assert.equal((await product(EAN).get()).exists, false);
      const ledger = (await surface.ledger(op).get()).data()!;
      assert.equal(ledger.capability, 'pantry.restock');
      assert.equal(ledger.targetPath, batch(made.itemId).path);
      // The same product, shelf, size and expiry again: the same batch, one more package.
      const again = await surface.put(sam, opId(), milkPut(), { when: later(1000) });
      assert.deepEqual(again, { status: 'restocked', itemId: made.itemId, name: 'Whole Milk', created: false, before: 1, after: 2 });
      // Another expiry is other stock: a batch of its own.
      const other = await surface.put(sam, opId(), milkPut({ expiryDate: '2026-12-09' }), { when: later(2000) });
      assert.ok(other.status === 'restocked' && other.created);
      assert.equal((await batches()).length, 2);
    });

    test('package size is never the count: two six-packs of 330 ml are 12 packages of 330 ml; six cans without a size are 6 cans', async () => {
      const cola = await surface.put(sam, opId(), { barcode: UPC, name: 'Cola', packages: 12, packageSize: { amount: 330, unit: 'ml' } });
      assert.ok(cola.status === 'restocked');
      const stored = (await batch(cola.itemId).get()).data()!;
      assert.deepEqual([stored.location, stored.packages, stored.packageSize, stored.unit, stored.expiryDate, stored.quantity], ['Pantry', 12, 330, 'ml', null, 330]);
      const cans = await surface.put(sam, opId(), { barcode: EAN, name: 'Tomatoes', packages: 6, unit: 'cans' }, { when: later(1000) });
      assert.ok(cans.status === 'restocked');
      const tins = (await batch(cans.itemId).get()).data()!;
      assert.deepEqual([tins.packages, tins.packageSize, tins.unit, tins.quantity], [6, null, 'cans', 6]);
    });

    test('out of shape is refused and writes nothing: expiry on the Pantry shelf, a size in a counted unit, a size with a different unit, a bad shelf or count', async () => {
      for (const input of [
        milkPut({ location: 'Pantry' }),
        milkPut({ expiryDate: '2026-02-30' }),
        milkPut({ packageSize: { amount: 6, unit: 'cans' } }),
        milkPut({ unit: 'ml' }),
        milkPut({ location: 'Garage' }),
        milkPut({ packages: 0 }),
        milkPut({ packages: 1.5 }),
        milkPut({ packageSize: { amount: 0, unit: 'ml' } }),
        milkPut({ remember: { ...MILK_CARD, imageUrl: 'https://evil.example/a.png' } }),
        milkPut({ remember: { ...MILK_CARD, location: 'Garage' } }),
        milkPut({ remember: { name: 'Another name' } }),
      ]) {
        await surface.refused(surface.put(sam, opId(), input), 'invalid');
      }
      assert.equal((await batches()).length, 0);
      assert.equal((await product(EAN).get()).exists, false);
    });

    test('Put in pantry with Remember: the product is saved with the card fields in the same transaction; Undo takes back both', async () => {
      const op = opId();
      const made = await surface.put(sam, op, milkPut({ remember: MILK_CARD }));
      assert.ok(made.status === 'restocked' && made.created);
      assert.deepEqual(made.library, { status: 'saved', productId: EAN });
      const saved = (await product(EAN).get());
      assert.deepEqual(
        [saved.get('name'), saved.get('brand'), saved.get('variant'), saved.get('packageText'), saved.get('category'), saved.get('location'), saved.get('imageUrl'), saved.get('allergens'), saved.get('nutriScore'), saved.get('createdByUid')],
        ['Whole Milk', 'Horizon Organic', 'Whole', '1 gal', 'Dairy', 'Fridge', OFF_PHOTO, ['milk'], 'b', sam.uid],
      );
      assert.equal(saved.get('deviceAttribution'), undefined, 'a product stores no device field');
      // One commit: the product and the ledger entry were created together.
      const ledger = await surface.ledger(op).get();
      assert.ok(saved.createTime!.isEqual(ledger.createTime!));
      assert.deepEqual(ledger.get('summary.result.library'), { status: 'saved', productId: EAN });
      assert.deepEqual(await surface.undoPut(sam, op), { status: 'undone', library: 'removed' });
      assert.equal((await batch(made.itemId).get()).exists, false);
      assert.equal((await product(EAN).get()).exists, false);
    });

    test('an unknown product needs only a name: Put in pantry with Remember and nothing else saves it', async () => {
      const made = await surface.put(sam, opId(), { barcode: EAN, name: 'Corner Shop Crackers', remember: {} });
      assert.ok(made.status === 'restocked' && made.created);
      assert.deepEqual(made.library, { status: 'saved', productId: EAN });
      const saved = await product(EAN).get();
      assert.equal(saved.get('name'), 'Corner Shop Crackers');
      assert.equal(saved.get('imageUrl'), '');
      for (const field of ['brand', 'variant', 'packageText', 'category', 'location', 'allergens', 'nutriScore']) assert.equal(saved.get(field), undefined, field);
      const stock = await batch(made.itemId).get();
      assert.deepEqual([stock.get('location'), stock.get('packages'), stock.get('expiryDate') ?? null], ['Pantry', 1, null]);
    });

    test('Add to list with an aisle and Remember; Remember off saves nothing; Undo takes back both', async () => {
      const off = await surface.add(sam, opId(), { entries: [{ name: 'Oat drink', quantity: 1 }], barcode: UPC, selectedCategory: 'Beverages' });
      assert.ok(off.status === 'added');
      assert.equal('library' in off, false);
      assert.equal((await product(UPC_ID).get()).exists, false);
      const op = opId();
      const result = await surface.add(sam, op, {
        entries: [{ name: 'Whole milk', quantity: 2, size: 1, sizeUnit: 'gal' }], barcode: EAN, imageUrl: OFF_PHOTO, selectedCategory: 'dairy', remember: MILK_CARD,
      }, { when: later(1000) });
      assert.ok(result.status === 'added');
      assert.deepEqual(result.library, { status: 'saved', productId: EAN });
      const stored = (await item(result.items[0].itemId).get()).data()!;
      assert.deepEqual([stored.name, stored.quantity, stored.size, stored.sizeUnit, stored.barcode, stored.imageUrl, stored.category, stored.categorySource, stored.addedByUid],
        ['Whole milk', 2, 1, 'gal', EAN, OFF_PHOTO, 'Dairy', 'manual', sam.uid]);
      assert.equal((await product(EAN).get()).get('name'), 'Whole milk');
      assert.deepEqual(await surface.undoAdd(sam, op, { when: later(3000) }), { status: 'undone', library: 'removed' });
      assert.equal((await itemsNamed('Whole milk')).length, 0);
      assert.equal((await product(EAN).get()).exists, false);
      // Remember needs the scanned barcode and exactly one product.
      await surface.refused(surface.add(sam, opId(), { entries: [{ name: 'Milk', quantity: 1 }], remember: MILK_CARD }, { when: later(4000) }), 'invalid');
      await surface.refused(surface.add(sam, opId(), { entries: [{ name: 'Milk', quantity: 1 }, { name: 'Bread', quantity: 1 }], barcode: EAN, remember: MILK_CARD }, { when: later(5000) }), 'invalid');
    });

    test('a multipack keeps its containers on the list item: 3 x 150 g is 3 of 150 g, never 450 g or a quantity of 3 (SH3-22)', async () => {
      const result = await surface.add(sam, opId(), { entries: [{ name: 'Yogurt cups', quantity: 1, size: 150, sizeUnit: 'g', packCount: 3 }], barcode: UPC }, { when: later(500) });
      assert.ok(result.status === 'added');
      const stored = (await item(result.items[0].itemId).get()).data()!;
      assert.deepEqual([stored.quantity, stored.size, stored.sizeUnit, stored.packCount], [1, 150, 'g', 3]);
      await surface.refused(surface.add(sam, opId(), { entries: [{ name: 'Yogurt cups', quantity: 1, packCount: 3 }] }, { when: later(600) }), 'invalid');
      for (const doc of await itemsNamed('Yogurt cups')) await doc.ref.delete();
    });

    test('a bulk pack keeps its package: 100 containers as packCount, a package no size can hold as written and marked unresolved, never the quantity (SH3-22)', async () => {
      const bulk = await surface.add(sam, opId(), { entries: [{ name: 'Party cups', quantity: 2, size: 8, sizeUnit: 'fl oz', packCount: 100 }], barcode: UPC }, { when: later(500) });
      assert.ok(bulk.status === 'added');
      const sized = (await item(bulk.items[0].itemId).get()).data()!;
      assert.deepEqual([sized.quantity, sized.size, sized.sizeUnit, sized.packCount, sized.packageText, sized.packageUnresolved], [2, 8, 'fl oz', 100, undefined, undefined]);
      const cups = await surface.add(sam, opId(), { entries: [{ name: 'Paper cups', quantity: 2, packageText: '100 cups', packageUnresolved: true, forceNew: true }], barcode: EAN }, { when: later(600) });
      assert.ok(cups.status === 'added');
      const kept = (await item(cups.items[0].itemId).get()).data()!;
      assert.deepEqual([kept.quantity, kept.size, kept.packCount, kept.packageText, kept.packageUnresolved], [2, undefined, undefined, '100 cups', true]);
      for (const entry of [
        { name: 'x', quantity: 1, size: 8, sizeUnit: 'fl oz', packCount: 1001 },
        { name: 'x', quantity: 1, packageText: '100 cups' },
        { name: 'x', quantity: 1, packageText: '100 cups', packageUnresolved: false },
        { name: 'x', quantity: 1, packageText: 'x'.repeat(81), packageUnresolved: true },
        { name: 'x', quantity: 1, size: 8, sizeUnit: 'oz', packageText: '100 cups', packageUnresolved: true },
      ]) await surface.refused(surface.add(sam, opId(), { entries: [entry] }, { when: later(700) }), 'invalid');
      assert.equal((await itemsNamed('x')).length, 0);
      for (const name of ['Party cups', 'Paper cups']) for (const doc of await itemsNamed(name)) await doc.ref.delete();
    });

    test('Put in pantry keeps a package not understood as written on the batch, marked unresolved; the count stays the purchases (SH3-22)', async () => {
      const put = await surface.put(sam, opId(), { barcode: UPC, name: 'Paper cups', packages: 2, packageText: '100 cups', packageUnresolved: true });
      assert.ok(put.status === 'restocked' && put.created);
      const stored = (await batch(put.itemId).get()).data()!;
      assert.deepEqual([stored.packages, stored.unit, stored.packageSize, stored.packageText, stored.packageUnresolved], [2, 'items', null, '100 cups', true]);
      // The same package again merges; plain items of the same name are other stock.
      const again = await surface.put(sam, opId(), { barcode: UPC, name: 'Paper cups', packages: 1, packageText: '100 cups', packageUnresolved: true }, { when: later(1000) });
      assert.deepEqual(again, { status: 'restocked', itemId: put.itemId, name: 'Paper cups', created: false, before: 2, after: 3 });
      const plain = await surface.put(sam, opId(), { barcode: UPC, name: 'Paper cups', packages: 1 }, { when: later(2000) });
      assert.ok(plain.status === 'restocked' && plain.created);
      for (const input of [
        { barcode: UPC, name: 'Paper cups', packageText: '100 cups' },
        { barcode: UPC, name: 'Paper cups', packageUnresolved: true },
        { barcode: UPC, name: 'Paper cups', packageText: '', packageUnresolved: true },
        { barcode: UPC, name: 'Paper cups', packageText: 'x'.repeat(81), packageUnresolved: true },
        { barcode: UPC, name: 'Paper cups', packageSize: { amount: 8, unit: 'fl oz' }, packageText: '100 cups', packageUnresolved: true },
      ]) await surface.refused(surface.put(sam, opId(), input as Put, { when: later(3000) }), 'invalid');
      assert.equal((await batches()).length, 2);
    });

    test('a product already saved is never overwritten (a household correction survives later scans), and its Undo leaves it', async () => {
      await product(EAN).set({ name: 'Our milk', imageUrl: '', createdAt: '2026-11-01T00:00:00.000Z', createdByUid: max.uid, brand: 'Store brand' });
      const op = opId();
      const made = await surface.put(sam, op, milkPut({ remember: MILK_CARD }));
      assert.ok(made.status === 'restocked');
      assert.deepEqual(made.library, { status: 'exists', productId: EAN });
      // The next lookup (phone or tablet) answers the household's own product, correction included.
      const looked = await lookupBarcodeForHousehold(H, EAN);
      assert.equal(looked.source, 'household');
      assert.deepEqual([looked.libraryItem?.name, looked.libraryItem?.brand], ['Our milk', 'Store brand']);
      const kept = (await product(EAN).get()).data()!;
      assert.deepEqual([kept.name, kept.brand, kept.createdByUid, kept.category], ['Our milk', 'Store brand', max.uid, undefined]);
      assert.deepEqual(await surface.undoPut(sam, op), { status: 'undone' });
      assert.equal((await product(EAN).get()).get('name'), 'Our milk');
      const add = await surface.add(sam, opId(), { entries: [{ name: 'Whole milk', quantity: 1 }], barcode: EAN, remember: MILK_CARD }, { when: later(3000) });
      assert.ok(add.status === 'added');
      assert.deepEqual(add.library, { status: 'exists', productId: EAN });
      assert.equal((await product(EAN).get()).get('name'), 'Our milk');
    });

    test('Undo keeps a product someone used or corrected meanwhile, and is refused (both kept) once the stock changed', async () => {
      const op = opId();
      const made = await surface.put(sam, op, milkPut({ remember: MILK_CARD }));
      assert.ok(made.status === 'restocked' && made.created);
      // The next scan found it (the scan count, as a phone's lookup writes it).
      await product(EAN).update({ scanCount: FieldValue.increment(1), lastScannedAt: FieldValue.serverTimestamp() });
      assert.deepEqual(await surface.undoPut(sam, op), { status: 'undone', library: 'kept' });
      assert.equal((await batch(made.itemId).get()).exists, false);
      assert.equal((await product(EAN).get()).exists, true);
      await product(EAN).delete();
      // Another member changes the stock: the Undo is refused and writes nothing.
      const second = opId();
      const again = await surface.put(sam, second, milkPut({ remember: MILK_CARD }), { when: later(3000) });
      assert.ok(again.status === 'restocked');
      await batch(again.itemId).update({ packages: 4, quantity: 128, updatedByUid: max.uid });
      await surface.refused(surface.undoPut(sam, second, { when: later(4000) }), 'changed_since');
      assert.equal((await batch(again.itemId).get()).get('packages'), 4);
      assert.equal((await product(EAN).get()).exists, true);
      // Undo after another member changed the same list item: refused, their change stays.
      const add = opId();
      const added = await surface.add(sam, add, { entries: [{ name: 'Yoghurt', quantity: 1 }], barcode: UPC, remember: { category: 'Dairy' } }, { when: later(5000) });
      assert.ok(added.status === 'added');
      await item(added.items[0].itemId).update({ quantity: 3, editedByUid: max.uid });
      await surface.refused(surface.undoAdd(sam, add, { when: later(6000) }), 'changed_since');
      assert.equal((await item(added.items[0].itemId).get()).get('quantity'), 3);
      assert.equal((await product(UPC_ID).get()).exists, true);
    });

    test('a replay of the same opId answers the same and writes nothing more; the Undo window and person still apply', async () => {
      const op = opId();
      const first = await surface.put(sam, op, milkPut({ remember: MILK_CARD }));
      const replay = await surface.put(sam, op, milkPut({ remember: MILK_CARD }), { when: later(1000) });
      assert.deepEqual(replay, first);
      assert.equal((await batches()).length, 1);
      assert.equal((await batch((first as { itemId: string }).itemId).get()).get('packages'), 1);
      await surface.refused(surface.put(sam, op, milkPut({ barcode: UPC }), { when: later(1500) }), 'conflict');
      await surface.refused(surface.undoPut(max, op), 'forbidden');
      await surface.refused(surface.undoPut(sam, op, { when: later(16_000) }), 'undo_expired');
      assert.equal((await product(EAN).get()).exists, true);
    });

    test('the same product scanned several times: one product saved, every package counted once', async () => {
      const ops = [opId(), opId(), opId()];
      const answers = [];
      for (const [index, op] of ops.entries()) answers.push(await surface.put(sam, op, milkPut({ remember: MILK_CARD }), { when: later(index * 1000) }));
      assert.deepEqual(answers.map((answer) => (answer as { library?: { status: string } }).library?.status), ['saved', 'exists', 'exists']);
      const [only] = await batches();
      assert.equal(only.get('packages'), 3);
      // Two members at once on another code: one product, both packages.
      await Promise.all([
        surface.put(sam, opId(), milkPut({ barcode: UPC, name: 'Cola', remember: { brand: 'A' } }), { when: later(4000) }),
        surface.put(max, opId(), milkPut({ barcode: UPC, name: 'Cola', remember: { brand: 'B' } }), { when: later(4000) }),
      ]);
      assert.equal((await batches()).find((doc) => doc.get('name') === 'Cola')?.get('packages'), 2);
      assert.ok(['A', 'B'].includes((await product(UPC_ID).get()).get('brand')));
    });

    test('conflicting inventory edits: a Put racing a phone edit of the same batch never loses either', async () => {
      const first = await surface.put(sam, opId(), milkPut());
      assert.ok(first.status === 'restocked');
      await Promise.all([
        surface.put(sam, opId(), milkPut(), { when: later(500) }),
        adminDb.runTransaction(async (tx) => {
          const current = (await tx.get(batch(first.itemId))).get('packages') as number;
          tx.update(batch(first.itemId), { packages: current + 5, updatedByUid: max.uid });
        }),
        surface.put(max, opId(), milkPut(), { when: later(1000) }),
      ]);
      assert.equal((await batch(first.itemId).get()).get('packages'), 8);
    });

    test('a removed member writes nothing (no stock, no product); another household is refused', async () => {
      const membership = (await house(H).collection('members').doc(max.uid).get()).data()!;
      await house(H).collection('members').doc(max.uid).delete();
      try {
        await surface.refused(surface.put(max, opId(), milkPut({ remember: MILK_CARD })), 'member_removed');
      } finally {
        await house(H).collection('members').doc(max.uid).set(membership);
      }
      assert.equal((await batches()).length, 0);
      assert.equal((await product(EAN).get()).exists, false);
      await surface.refused(surface.put(sam, opId(), milkPut({ remember: MILK_CARD }), { householdId: H2 }), 'other_household');
      assert.equal((await house(H2).collection('barcode-library').doc(EAN).get()).exists, false);
      assert.equal((await house(H2).collection('pantry-inventory').get()).size, 0);
    });

    test('a correction to a saved product: only the fields given, null clears one; a deleted product is never re-created', async () => {
      await product(EAN).set({ name: 'Milk', imageUrl: '', createdAt: '2026-11-01T00:00:00.000Z', createdByUid: max.uid, brand: 'Old', packageText: '1 gal' });
      const result = await surface.correct(sam, opId(), { barcode: EAN, name: 'Whole Milk', brand: 'Horizon Organic', packageText: null, location: 'Fridge' });
      assert.deepEqual(result, { status: 'updated', productId: EAN, name: 'Whole Milk', fields: ['brand', 'location', 'name', 'packageText'] });
      const saved = (await product(EAN).get()).data()!;
      assert.deepEqual([saved.name, saved.brand, saved.packageText, saved.location, saved.createdByUid, saved.createdAt], ['Whole Milk', 'Horizon Organic', undefined, 'Fridge', max.uid, '2026-11-01T00:00:00.000Z']);
      assert.deepEqual(await surface.correct(sam, opId(), { barcode: EAN, brand: 'Horizon Organic' }, { when: later(1000) }), { status: 'unchanged', productId: EAN });
      // A later card with Remember on never undoes the correction.
      const put = await surface.put(sam, opId(), milkPut({ remember: { ...MILK_CARD, brand: 'Open Food Facts brand' } }), { when: later(2000) });
      assert.deepEqual((put as { library?: unknown }).library, { status: 'exists', productId: EAN });
      assert.equal((await product(EAN).get()).get('brand'), 'Horizon Organic');
      await product(EAN).delete();
      assert.deepEqual(await surface.correct(sam, opId(), { barcode: EAN, name: 'Milk' }, { when: later(3000) }), { status: 'gone', productId: EAN });
      assert.equal((await product(EAN).get()).exists, false);
      await surface.refused(surface.correct(sam, opId(), { barcode: EAN, brand: 'x'.repeat(81) }, { when: later(4000) }), 'invalid');
      await surface.refused(surface.correct(sam, opId(), { barcode: EAN }, { when: later(5000) }), 'invalid');
    });
  });
}

describe('tablet levels', () => {
  test('the card actions and their Remember are face level; a correction without a PIN is refused', async () => {
    const put = await putInPantryFromTablet({ ...deviceRequest(sam, opId()), ...milkPut({ remember: MILK_CARD }) } as never, serverClock());
    assert.equal(put.level, 'face');
    const add = await addShoppingItemsFromTablet({ ...deviceRequest(sam, opId()), listId: LIST, entries: [{ name: 'Cola', quantity: 1 }], barcode: UPC, remember: {} }, serverClock({ when: later(1000) }));
    assert.equal(add.level, 'face');
    assert.equal((await product(UPC_ID).get()).get('createdByUid'), sam.uid);
    await assert.rejects(updateLibraryProductFromTablet({ ...deviceRequest(sam, opId()), barcode: EAN, name: 'Milk' }, serverClock({ when: later(2000) })),
      (error: unknown) => error instanceof DeviceActionError && error.code === 'pin_required');
    assert.equal((await product(EAN).get()).get('name'), 'Whole Milk');
  });
});

