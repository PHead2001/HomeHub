import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
  type TokenOptions,
} from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs, increment, runTransaction, serverTimestamp, setDoc, updateDoc, type Firestore } from 'firebase/firestore';

// The personal op ledger (audit 3 EH-23; docs/modules/shopping/README.md, "Server
// operations"): `households/{h}/personal-ops/{opId}` is the server's alone. No person (the
// entry's own actor, an owner), no wall tablet and no signed-out client may read, list, create,
// change or delete an entry. And the direct client writes the scanner used before the server
// operations stay open to a member with shopping.edit (older clients and writes still waiting
// in a phone's offline queue rely on them): a shopping item, a pantry package count, a library
// product's create and its scan count.
const projectId = 'demo-homehub-e2e';
const HOUSE = 'personal-ops-rules-house';
let environment: RulesTestEnvironment;

const people = {
  owner: { uid: 'por-owner', email: 'por.owner@example.test' },
  member: { uid: 'por-member', email: 'por.member@example.test' },
};

const personDb = (person: { uid: string; email: string }) =>
  environment.authenticatedContext(person.uid, { email: person.email }).firestore() as unknown as Firestore;
const tabletDb = () => environment.authenticatedContext('device_PorTablet000000000', {
  hh_kind: 'device', hh_household: HOUSE, hh_device: 'PorTablet000000000', hh_gen: 1,
  firebase: { sign_in_provider: 'custom', identities: {} },
} as unknown as TokenOptions).firestore() as unknown as Firestore;
const anonDb = () => environment.unauthenticatedContext().firestore() as unknown as Firestore;

const OP = '6f1c2a40-5b7e-4c1d-9a3e-2f8b7c6d5e4f';
const entry = {
  capability: 'shopping.add', actorUid: people.member.uid, generation: 0, targetPath: `households/${HOUSE}/shopping-lists/groceries`,
  state: 'applied', appliedAt: new Date('2026-12-01T10:00:00Z'), undoneAt: null, tombstone: false, summary: { result: { status: 'added' } },
  deviceCreatedAt: null, expireAt: new Date('2026-12-08T10:00:00Z'),
};

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync(process.env.HOMEHUB_FIRESTORE_RULES ?? 'firestore.rules', 'utf8') },
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'households', HOUSE), { name: 'Personal ops', ownerUid: people.owner.uid, memberEmails: [] });
    await setDoc(doc(db, 'households', HOUSE, 'members', people.owner.uid), { uid: people.owner.uid, role: 'owner', status: 'active', displayName: 'Olive' });
    await setDoc(doc(db, 'households', HOUSE, 'members', people.member.uid), { uid: people.member.uid, role: 'member', status: 'active', displayName: 'Max' });
    await setDoc(doc(db, 'households', HOUSE, 'personal-ops', OP), entry);
    await setDoc(doc(db, 'households', HOUSE, 'shopping-lists', 'groceries'), { name: 'Groceries', type: 'Grocery' });
    await setDoc(doc(db, 'households', HOUSE, 'pantry-inventory', 'milk'), {
      name: 'Milk', nameKey: 'milk', location: 'Fridge', unit: 'Count', packages: 2, packageSize: null, expiryDate: null, quantity: 2,
      schemaVersion: 2, addedByUid: people.member.uid,
    });
    await setDoc(doc(db, 'households', HOUSE, 'barcode-library', '0000000000017'), {
      name: 'Saved product', imageUrl: '', createdAt: '2026-11-01T00:00:00.000Z', createdByUid: people.owner.uid,
    });
  });
});

after(async () => {
  await environment?.cleanup();
});

describe('the personal op ledger is the server\'s alone', () => {
  const ledger = (db: Firestore) => doc(db, 'households', HOUSE, 'personal-ops', OP);

  test('nobody reads or lists it: the entry\'s own actor, an owner, a tablet, a signed-out client', async () => {
    for (const db of [personDb(people.member), personDb(people.owner), tabletDb(), anonDb()]) {
      await assertFails(getDoc(ledger(db)));
      await assertFails(getDocs(collection(db, 'households', HOUSE, 'personal-ops')));
    }
  });

  test('nobody creates, changes or deletes an entry (a forged replay or Undo is impossible)', async () => {
    for (const db of [personDb(people.member), personDb(people.owner), tabletDb(), anonDb()]) {
      await assertFails(setDoc(doc(db, 'households', HOUSE, 'personal-ops', 'a1b2c3d4-0000-4000-8000-000000000000'), entry));
      await assertFails(updateDoc(ledger(db), { state: 'undone' }));
      await assertFails(setDoc(ledger(db), { ...entry, summary: { result: { status: 'gone' } } }));
      await assertFails(deleteDoc(ledger(db)));
    }
  });
});

describe('the direct client writes the scanner used stay open (nothing loosened or removed)', () => {
  test('a member adds a shopping item and raises its quantity with the client SDK', async () => {
    const db = personDb(people.member);
    const item = doc(db, 'households', HOUSE, 'shopping-lists', 'groceries', 'items', 'oat-milk-ab12');
    await assertSucceeds(setDoc(item, {
      name: 'Oat milk', nameKey: 'oat milk', quantity: 1, category: 'Dairy', categorySource: 'local', status: 'needed',
      createdAt: new Date(), addedByUid: people.member.uid, barcode: '5000000000017', size: 1, sizeUnit: 'L',
    }));
    await assertSucceeds(updateDoc(item, { quantity: 2, mergedAt: serverTimestamp() }));
  });

  test('a member uses up and restocks a pantry package with the client SDK', async () => {
    const db = personDb(people.member);
    const batch = doc(db, 'households', HOUSE, 'pantry-inventory', 'milk');
    await assertSucceeds(updateDoc(batch, { packages: 1, quantity: 1, updatedByUid: people.member.uid, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(batch, { packages: 2, quantity: 2, updatedByUid: people.member.uid, updatedAt: serverTimestamp() }));
  });

  test('a member saves a product to the library in a transaction and counts a scan of a saved one', async () => {
    const db = personDb(people.member);
    const ref = doc(db, 'households', HOUSE, 'barcode-library', '5000000000017');
    await assertSucceeds(runTransaction(db, async (tx) => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists()) tx.set(ref, { name: 'Oat milk', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: people.member.uid });
    }));
    await assertSucceeds(updateDoc(doc(db, 'households', HOUSE, 'barcode-library', '0000000000017'), { scanCount: increment(1), lastScannedAt: serverTimestamp() }));
  });
});
