import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, increment, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { capturedProduct, newProductData, productEdit, restoredProductData } from '../../src/lib/barcode/library-writes';
import { pantryBatchFields, planBatchEdit } from '../../src/lib/shopping/pantry-batches';

// Documents the scan card's server actions write (SH3-22, SH3-23) stay editable by phones under
// the rules: the Admin SDK bypasses the rules, so each field the card stores on a library
// product, a pantry batch and a shopping item is replayed here through the pages' own client
// writes (the Library page's edit, delete and Undo restore, and its scan count; the Pantry
// page's edit and "used one"; the Shopping list's edit and tick), and the card fields are still
// there afterwards. The rules accept the card's library fields within their bounds and nothing
// looser.
const projectId = 'demo-homehub-e2e';
const HOUSE = 'scanner-card-rules-house';
const LIST = 'groceries';
const EAN = '4006381333931';
let environment: RulesTestEnvironment;

type Identity = { uid: string; email: string };
const users = {
  member: { uid: 'scr-member', email: 'scr.member@example.test' },
  carder: { uid: 'scr-carder', email: 'scr.carder@example.test' },
} satisfies Record<string, Identity>;

const dbFor = (user: Identity) => environment.authenticatedContext(user.uid, { email: user.email }).firestore();
const productRef = (user: Identity, id = EAN) => doc(dbFor(user), 'households', HOUSE, 'barcode-library', id);
const batchRef = (user: Identity, id: string) => doc(dbFor(user), 'households', HOUSE, 'pantry-inventory', id);
const itemRef = (user: Identity, id: string) => doc(dbFor(user), 'households', HOUSE, 'shopping-lists', LIST, 'items', id);

const CARD = { brand: 'Horizon Organic', variant: 'Whole', packageText: '1 gal', category: 'Dairy', location: 'Fridge' as const };
const PHOTO = 'https://images.openfoodfacts.org/images/products/400/638/133/3931/front_en.3.400.jpg';

/** A product as the card's "Remember" creates it on the server (library-operations.ts `createData`). */
const cardProduct = () => ({
  ...newProductData({ name: 'Whole Milk', photo: { imageUrl: PHOTO }, uid: users.carder.uid, now: new Date('2026-12-01T10:00:00Z') }),
  allergens: ['milk'], nutriScore: 'b', ...CARD,
});

/** A batch as the card's Put in pantry creates it (`pantryBatchFields` plus attribution). */
const cardBatch = () => ({
  ...pantryBatchFields({ name: 'Whole Milk', location: 'Fridge', unit: 'fl oz', packages: 1, packageSize: 128, expiryDate: '2026-12-08', barcode: EAN }),
  addedByUid: users.carder.uid, updatedByUid: users.carder.uid, updatedAt: new Date('2026-12-01T10:00:00Z'),
});

/** An item as the card's Add to list creates it on a tablet (`buildShoppingListItem` fields plus the device's). */
const cardItem = () => ({
  name: 'Whole milk', nameKey: 'whole milk', quantity: 2, category: 'Dairy', categorySource: 'manual', status: 'needed', barcode: EAN, imageUrl: PHOTO,
  size: 1, sizeUnit: 'gal', createdAt: new Date('2026-12-01T10:00:00Z'), addedByUid: users.carder.uid,
  deviceAttribution: { deviceId: 'tablet-1', deviceName: 'Kitchen tablet', generation: 1, actorUid: users.carder.uid, level: 'face' },
});

const seed = (path: string[], data: Record<string, unknown>) => environment.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'households', HOUSE, ...path), data);
});

const read = async (path: string[]) => {
  let data: Record<string, unknown> | undefined;
  await environment.withSecurityRulesDisabled(async (context) => {
    data = (await getDoc(doc(context.firestore(), 'households', HOUSE, ...path))).data();
  });
  return data;
};

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync(process.env.HOMEHUB_FIRESTORE_RULES ?? 'firestore.rules', 'utf8') },
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'households', HOUSE), { name: 'Scan card', ownerUid: 'nobody', memberEmails: [] });
    for (const user of [users.member, users.carder]) {
      await setDoc(doc(db, 'households', HOUSE, 'members', user.uid), {
        uid: user.uid, role: 'member', status: 'active', displayName: user.uid, permissions: { 'shopping.delete': true },
      });
    }
    await setDoc(doc(db, 'households', HOUSE, 'shopping-lists', LIST), { name: 'Groceries', type: 'Grocery' });
  });
});

after(async () => {
  await environment?.cleanup();
});

describe('a library product the scan card saved', () => {
  test('the Library page edits it (only what changed) and the card fields stay', async () => {
    await seed(['barcode-library', EAN], cardProduct());
    const current = { ...cardProduct() };
    const edit = productEdit(current, { name: 'Organic Whole Milk', photo: { kind: 'keep' } });
    await assertSucceeds(updateDoc(productRef(users.member), edit.set));
    const after = await read(['barcode-library', EAN]);
    assert.equal(after?.name, 'Organic Whole Milk');
    for (const [key, value] of Object.entries(CARD)) assert.equal(after?.[key], value, key);
    // A scan that finds it counts (BL-23).
    await assertSucceeds(updateDoc(productRef(users.member), { scanCount: increment(1), lastScannedAt: serverTimestamp() }));
  });

  test('deleted on the Library page and restored by its Undo with the card fields (a create)', async () => {
    await seed(['barcode-library', EAN], cardProduct());
    const captured = capturedProduct(EAN, await read(['barcode-library', EAN]))!;
    await assertSucceeds(deleteDoc(productRef(users.member)));
    const restored = restoredProductData(captured, { householdId: HOUSE, uid: users.member.uid, now: new Date() });
    await assertSucceeds(setDoc(productRef(users.member), restored.data));
    const after = await read(['barcode-library', EAN]);
    for (const [key, value] of Object.entries(CARD)) assert.equal(after?.[key], value, key);
  });

  test('a phone may write the card fields within their bounds only', async () => {
    await seed(['barcode-library', EAN], cardProduct());
    await assertSucceeds(updateDoc(productRef(users.member), { brand: 'Store brand', location: 'Freezer', category: 'Frozen' }));
    await assertFails(updateDoc(productRef(users.member), { brand: 'x'.repeat(81) }));
    await assertFails(updateDoc(productRef(users.member), { variant: '' }));
    await assertFails(updateDoc(productRef(users.member), { packageText: 7 }));
    await assertFails(updateDoc(productRef(users.member), { category: 'x'.repeat(101) }));
    await assertFails(updateDoc(productRef(users.member), { location: 'Garage' }));
    await assertFails(updateDoc(productRef(users.member), { expiryDate: '2026-12-08' }));
    await assertFails(setDoc(productRef(users.member, '96385074'), { ...newProductData({ name: 'Cola', photo: null, uid: users.member.uid, now: new Date() }), location: 'Shed' }));
    await assertSucceeds(setDoc(productRef(users.member, '96385074'), { ...newProductData({ name: 'Cola', photo: null, uid: users.member.uid, now: new Date() }), ...CARD }));
  });
});

describe('a pantry batch the scan card put in', () => {
  test('the Pantry page edits it and takes one package; the shelf, expiry and package size stay', async () => {
    await seed(['pantry-inventory', 'whole-milk-card'], cardBatch());
    const plan = planBatchEdit({ name: 'Whole Milk', location: 'Fridge', unit: 'fl oz', packages: 3, packageSize: 128, expiryDate: '2026-12-08', barcode: EAN });
    await assertSucceeds(updateDoc(batchRef(users.member, 'whole-milk-card'), { ...plan.fields, updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
    // "Used one" (packageChange for a measured unit).
    await assertSucceeds(updateDoc(batchRef(users.member, 'whole-milk-card'), { packages: increment(-1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
    const after = await read(['pantry-inventory', 'whole-milk-card']);
    assert.deepEqual([after?.packages, after?.packageSize, after?.unit, after?.location, after?.expiryDate, after?.barcode, after?.addedByUid],
      [2, 128, 'fl oz', 'Fridge', '2026-12-08', EAN, users.carder.uid]);
  });
});

describe('a shopping item the scan card added', () => {
  test('a phone edits and ticks it; the barcode, photo, package size and aisle stay', async () => {
    await seed(['shopping-lists', LIST, 'items', 'whole-milk-card'], cardItem());
    const ref = itemRef(users.member, 'whole-milk-card');
    await assertSucceeds(updateDoc(ref, { quantity: 3, category: 'Drinks', categorySource: 'manual', editedByUid: users.member.uid, editedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(ref, { status: 'purchased', purchasedByUid: users.member.uid, purchasedAt: serverTimestamp(), purchaseOpId: 'phone-1' }));
    const after = await read(['shopping-lists', LIST, 'items', 'whole-milk-card']);
    assert.deepEqual([after?.barcode, after?.imageUrl, after?.size, after?.sizeUnit, after?.status], [EAN, PHOTO, 1, 'gal', 'purchased']);
  });
});
