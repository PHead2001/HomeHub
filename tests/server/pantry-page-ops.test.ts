import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import {
  addPantryStockForMember,
  clearPurchasedItemsForMember,
  editPantryBatchForMember,
  type PersonalScanRequest,
} from '../../src/lib/server/personal-scanner';
import { personalOpRef } from '../../src/lib/server/personal-ops';
import { personToken, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, opId } from './device-actor-helpers';

// EH-23: the Pantry page's own server operations (no tablet path): the Add Item form's
// `pantry.add`, the edit form's full `pantry.edit` and the Shopping page's `shopping.clear`,
// through the personal path (authorizeMember, the in-transaction re-check, the personal ledger).

const H = 'pantry-page-ops-house';
const owner: Person = { uid: 'ppo-owner', email: 'ppo.owner@example.test', displayName: 'Olive Stone', role: 'owner' };
const sam: Person = { uid: 'ppo-sam', email: 'ppo.sam@example.test', displayName: 'Sam', role: 'member' };
const noEdit: Person = { uid: 'ppo-noedit', email: 'ppo.noedit@example.test', displayName: 'Nell', role: 'member', permissions: { 'shopping.edit': false } };
const noDelete: Person = { uid: 'ppo-nodelete', email: 'ppo.nodelete@example.test', displayName: 'Nico', role: 'member', permissions: { 'shopping.delete': false } };
const time = clock(Date.parse('2026-12-08T15:00:00Z'));
const tokens: Record<string, string> = {};
let at: Date;

/** Refused with this neutral code (an OperationError or an AuthorizationError). */
const refusedWith = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
  assert.equal((error as { code?: unknown }).code, code, String(error));
  return true;
});

const pantry = () => house(H).collection('pantry-inventory');
const list = () => house(H).collection('shopping-lists').doc('groceries');
const request = (who: Person, op: string): PersonalScanRequest => ({ idToken: tokens[who.uid], householdId: H, uid: who.uid, opId: op });
const options = () => ({ clock: () => at });
const batchesNamed = async (name: string) => (await pantry().where('name', '==', name).get()).docs;
const form = (extra: Record<string, unknown> = {}) => ({ name: 'Beans', location: 'Pantry', unit: 'cans', packages: 2, packageSize: null, expiryDate: null, ...extra });
const seedBatch = (id: string, fields: Record<string, unknown> = {}) => pantry().doc(id).set({
  name: 'Beans', nameKey: 'beans', location: 'Pantry', unit: 'cans', packages: 3, packageSize: null, expiryDate: null, quantity: 3,
  schemaVersion: 2, addedByUid: owner.uid, ...fields,
});

before(async () => {
  await seedHousehold(H, [owner, sam, noEdit, noDelete], { timeZone: 'America/Chicago' });
  for (const person of [owner, sam, noEdit, noDelete]) tokens[person.uid] = await personToken(person);
});

beforeEach(async () => {
  at = time.advance(61_000);
  await adminDb.recursiveDelete(pantry());
  await adminDb.recursiveDelete(list());
  await list().set({ name: 'Groceries', type: 'Grocery' });
});

after(async () => {
  await adminDb.recursiveDelete(house(H));
  for (const person of [sam, noEdit, noDelete]) await adminAuth.deleteUser(person.uid).catch(() => undefined);
});

describe('pantry.add (the Add Item form)', () => {
  test('a new batch: the person is the adder, recorded once by opId; a replay applies nothing again', async () => {
    const op = opId();
    const result = await addPantryStockForMember({ ...request(sam, op), ...form() }, options());
    assert.equal(result.status, 'added');
    assert.equal(result.merged, false);
    const [stored] = await batchesNamed('Beans');
    assert.equal(stored.id, result.itemIds[0]);
    assert.equal(stored.get('packages'), 2);
    assert.equal(stored.get('quantity'), 2, 'counted units dual-write quantity');
    assert.equal(stored.get('addedByUid'), sam.uid);
    assert.equal(stored.get('updatedByUid'), sam.uid);
    assert.equal(stored.get('schemaVersion'), 2);
    assert.equal(result.at, stored.get('updatedAt').toMillis(), 'the answer carries the write\'s own stamp (the overlay recognises it by it)');
    const ledger = (await personalOpRef(adminDb, H, op).get()).data()!;
    assert.equal(ledger.capability, 'pantry.add');
    assert.equal(ledger.actorUid, sam.uid);
    assert.deepEqual(await addPantryStockForMember({ ...request(sam, op), ...form() }, options()), result);
    assert.equal((await batchesNamed('Beans')).length, 1, 'a resend never adds twice');
    await refusedWith(addPantryStockForMember({ ...request(sam, op), ...form({ name: 'Rice' }) }, options()), 'conflict');
  });

  test('merges into the batch with the same key, overflow above 10,000 goes to a new batch', async () => {
    await seedBatch('beans', { packages: 9_999, quantity: 9_999 });
    const result = await addPantryStockForMember({ ...request(sam, opId()), ...form({ packages: 3 }) }, options());
    assert.equal(result.merged, true);
    assert.equal(result.itemIds[0], 'beans');
    assert.equal(result.itemIds.length, 2);
    const stored = await batchesNamed('Beans');
    assert.deepEqual(stored.map((doc) => doc.get('packages')).sort((a, b) => a - b), [2, 10_000]);
    // Another shelf, or another expiry, is never merged into.
    const fridge = await addPantryStockForMember({ ...request(sam, opId()), ...form({ location: 'Fridge' }) }, options());
    assert.equal(fridge.merged, false);
  });

  test('a matching batch in the older shape is never written: a new batch beside it', async () => {
    await pantry().doc('old').set({ name: 'Beans', quantity: 4, unit: 'cans', location: 'Pantry' });
    const result = await addPantryStockForMember({ ...request(sam, opId()), ...form() }, options());
    assert.equal(result.merged, false);
    assert.deepEqual((await pantry().doc('old').get()).data(), { name: 'Beans', quantity: 4, unit: 'cans', location: 'Pantry' });
  });

  test('an unresolved package (One more\'s overflow) stays the same stock: kept, merged only into the same text (Codex review of #364)', async () => {
    await seedBatch('plain', { name: 'Cups', nameKey: 'cups', unit: 'items', packages: 2, quantity: 2 });
    await seedBatch('full', { name: 'Cups', nameKey: 'cups', unit: 'items', packages: 10_000, quantity: 10_000, packageText: '100 cups', packageUnresolved: true });
    const result = await addPantryStockForMember({ ...request(sam, opId()), ...form({ name: 'Cups', unit: 'items', packages: 1, packageText: '100 cups' }) }, options());
    assert.equal(result.merged, false, 'never into the plain batch, and the one with that text is full');
    const created = (await pantry().doc(result.itemIds[0]).get()).data()!;
    assert.equal(created.packageText, '100 cups');
    assert.equal(created.packageUnresolved, true);
    assert.equal((await pantry().doc('plain').get()).get('packages'), 2);
    const again = await addPantryStockForMember({ ...request(sam, opId()), ...form({ name: 'Cups', unit: 'items', packages: 1, packageText: '100 cups' }) }, options());
    assert.deepEqual([again.merged, again.itemIds], [true, [result.itemIds[0]]]);
    await refusedWith(addPantryStockForMember({ ...request(sam, opId()), ...form({ unit: 'g', packageSize: 100, packageText: '100 cups' }) }, options()), 'invalid');
    await refusedWith(addPantryStockForMember({ ...request(sam, opId()), ...form({ packageText: 'x'.repeat(81) }) }, options()), 'invalid');
    await refusedWith(addPantryStockForMember({ ...request(sam, opId()), ...form({ packageText: '   ' }) }, options()), 'invalid');
  });

  test('refused out of shape, and without shopping.edit', async () => {
    await refusedWith(addPantryStockForMember({ ...request(sam, opId()), ...form({ packages: 0 }) }, options()), 'invalid');
    await refusedWith(addPantryStockForMember({ ...request(sam, opId()), ...form({ packages: 10_001 }) }, options()), 'invalid');
    await refusedWith(addPantryStockForMember({ ...request(sam, opId()), ...form({ unit: 'g', packageSize: 100_001 }) }, options()), 'invalid');
    await refusedWith(addPantryStockForMember({ ...request(sam, opId()), ...form({ expiryDate: '2026-02-30' }) }, options()), 'invalid');
    await refusedWith(addPantryStockForMember({ ...request(noEdit, opId()), ...form() }, options()), 'forbidden');
    assert.equal((await pantry().get()).size, 0);
  });
});

describe('pantry.edit (the edit form\'s full edit)', () => {
  test('rewrites shelf, unit and size; zero packages allowed; a resolved size removes the scanned text', async () => {
    await seedBatch('beans', { packageText: '100 cups', packageUnresolved: true, barcode: '4006381333931' });
    const result = await editPantryBatchForMember({
      ...request(sam, opId()), itemId: 'beans', name: 'Black beans', location: 'Fridge', unit: 'g', packages: 0, packageSize: 400, expiryDate: '2026-12-20',
    }, options());
    const stored = (await pantry().doc('beans').get()).data()!;
    assert.deepEqual(result, { status: 'saved', itemId: 'beans', name: 'Black beans', at: stored.updatedAt.toMillis() }, 'the answer carries the write\'s own stamp (the overlay recognises the edit by it)');
    assert.equal(stored.location, 'Fridge');
    assert.equal(stored.unit, 'g');
    assert.equal(stored.packages, 0);
    assert.equal(stored.packageSize, 400);
    assert.equal(stored.expiryDate, '2026-12-20');
    assert.equal(stored.barcode, '4006381333931', 'kept when the form sends none');
    assert.equal(stored.packageText, undefined);
    assert.equal(stored.packageUnresolved, undefined);
    assert.equal(stored.updatedByUid, sam.uid);
  });

  test('an older count above 10,000 is upgraded and split, never cut; above it is refused', async () => {
    await pantry().doc('old').set({ name: 'Beans', quantity: 25_000, unit: 'cans', location: 'Pantry', updatedAt: Timestamp.fromDate(at) });
    await refusedWith(editPantryBatchForMember({ ...request(sam, opId()), itemId: 'old', ...form({ packages: 25_001 }) }, options()), 'invalid');
    const result = await editPantryBatchForMember({ ...request(sam, opId()), itemId: 'old', ...form({ packages: 25_000 }) }, options());
    assert.equal(result.status, 'saved');
    const total = (await batchesNamed('Beans')).reduce((sum, doc) => sum + Number(doc.get('packages')), 0);
    assert.equal(total, 25_000);
    assert.equal((await pantry().doc('old').get()).get('schemaVersion'), 2);
  });

  test('a correction (no unit) keeps its bounds; shelf or size alone is refused; a removed batch is gone', async () => {
    await seedBatch('beans');
    await refusedWith(editPantryBatchForMember({ ...request(sam, opId()), itemId: 'beans', location: 'Fridge' }, options()), 'invalid');
    await refusedWith(editPantryBatchForMember({ ...request(sam, opId()), itemId: 'beans', packages: 0 }, options()), 'invalid');
    assert.deepEqual(await editPantryBatchForMember({ ...request(sam, opId()), itemId: 'gone', ...form() }, options()), { status: 'gone' });
  });
});

describe('shopping.clear (Clear purchased)', () => {
  const seedItem = (id: string, status: 'needed' | 'purchased') => list().collection('items').doc(id).set({
    name: id, nameKey: id, quantity: 1, category: 'Other', status, createdAt: Timestamp.fromDate(at), addedByUid: owner.uid,
  });

  test('deletes only the confirmed ids still purchased', async () => {
    await seedItem('milk', 'purchased');
    await seedItem('bread', 'needed');
    await seedItem('eggs', 'purchased');
    const result = await clearPurchasedItemsForMember({ ...request(owner, opId()), listId: 'groceries', itemIds: ['milk', 'bread', 'gone'] }, options());
    assert.deepEqual(result, { status: 'cleared', listId: 'groceries', deleted: ['milk'] });
    const left = (await list().collection('items').get()).docs.map((doc) => doc.id).sort();
    assert.deepEqual(left, ['bread', 'eggs'], 'un-ticked meanwhile and not confirmed: kept');
  });

  test('needs shopping.delete (a member has it only when granted); a removed list is gone', async () => {
    await seedItem('milk', 'purchased');
    await refusedWith(clearPurchasedItemsForMember({ ...request(noDelete, opId()), listId: 'groceries', itemIds: ['milk'] }, options()), 'forbidden');
    await refusedWith(clearPurchasedItemsForMember({ ...request(sam, opId()), listId: 'groceries', itemIds: ['milk'] }, options()), 'forbidden');
    assert.ok((await list().collection('items').doc('milk').get()).exists);
    assert.deepEqual(await clearPurchasedItemsForMember({ ...request(owner, opId()), listId: 'nope', itemIds: ['milk'] }, options()), { status: 'gone', listId: 'nope', deleted: [] });
    await refusedWith(clearPurchasedItemsForMember({ ...request(owner, opId()), listId: 'groceries', itemIds: ['milk', 'milk'] }, options()), 'invalid');
  });
});
