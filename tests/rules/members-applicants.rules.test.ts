import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
  type TokenOptions,
} from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, setDoc, where, type Firestore } from 'firebase/firestore';

// Audit 3 HH-07: pending applicants (role newuser) are visible only to membership managers
// (household.manageMembers with household.view) and to the applicant. Everyone else, tablets
// included, lists the roster with where('role', 'in', approved roles).

const projectId = 'demo-homehub-e2e';
const H = 'hh07-rules-house';
const LISTED = ['owner', 'admin', 'member', 'child', 'guest'];
let environment: RulesTestEnvironment;

const people = {
  owner: { uid: 'hh07-owner', email: 'hh07.owner@example.test', role: 'owner', permissions: {} },
  admin: { uid: 'hh07-admin', email: 'hh07.admin@example.test', role: 'admin', permissions: {} },
  member: { uid: 'hh07-member', email: 'hh07.member@example.test', role: 'member', permissions: {} },
  manager: { uid: 'hh07-manager', email: 'hh07.manager@example.test', role: 'member', permissions: { 'household.manageMembers': true } },
  noView: { uid: 'hh07-noview', email: 'hh07.noview@example.test', role: 'admin', permissions: { 'household.view': false } },
  child: { uid: 'hh07-child', email: 'hh07.child@example.test', role: 'child', permissions: {} },
  applicant: { uid: 'hh07-applicant', email: 'hh07.applicant@example.test', role: 'newuser', permissions: {} },
  other: { uid: 'hh07-applicant2', email: 'hh07.applicant2@example.test', role: 'newuser', permissions: {} },
};
const DEVICE = 'hh07tablet01';
const personDb = (p: { uid: string; email: string }): Firestore =>
  environment.authenticatedContext(p.uid, { email: p.email }).firestore() as unknown as Firestore;
const deviceDb = (): Firestore => environment.authenticatedContext(`device_${DEVICE}`, {
  hh_kind: 'device', hh_device: DEVICE, hh_household: H, hh_gen: 1, firebase: { sign_in_provider: 'custom' },
} as unknown as TokenOptions).firestore() as unknown as Firestore;
const members = (db: Firestore) => collection(db, 'households', H, 'members');
const listed = (db: Firestore) => query(members(db), where('role', 'in', LISTED));

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync(process.env.HOMEHUB_FIRESTORE_RULES ?? 'firestore.rules', 'utf8') },
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore() as unknown as Firestore;
    await setDoc(doc(db, 'households', H), { name: 'HH07', ownerUid: people.owner.uid, timeZone: 'America/Chicago' });
    for (const p of Object.values(people)) {
      await setDoc(doc(db, 'households', H, 'members', p.uid), {
        uid: p.uid, role: p.role, status: p.role === 'newuser' ? 'pending' : 'active', displayName: p.uid, permissions: p.permissions,
      });
    }
    await setDoc(doc(db, 'households', H, 'devices', DEVICE), { status: 'active', generation: 1, sections: { chores: true } });
  });
});

after(async () => {
  await environment?.cleanup();
});

describe('HH-07: applicants are visible to membership managers and themselves only', () => {
  test('owners, admins and manageMembers holders list everyone, applicants included', async () => {
    for (const p of [people.owner, people.admin, people.manager]) {
      const snap = await assertSucceeds(getDocs(members(personDb(p))));
      assert.ok(snap.docs.some((d) => d.id === people.applicant.uid), p.uid);
      await assertSucceeds(getDoc(doc(personDb(p), 'households', H, 'members', people.applicant.uid)));
    }
  });

  test('other members list the roster without applicants, and cannot read one', async () => {
    for (const p of [people.member, people.child, people.noView]) {
      await assertFails(getDocs(members(personDb(p))));
      const snap = await assertSucceeds(getDocs(listed(personDb(p))));
      assert.ok(snap.docs.every((d) => d.get('role') !== 'newuser'), p.uid);
      assert.ok(snap.docs.some((d) => d.id === people.owner.uid), p.uid);
      await assertFails(getDoc(doc(personDb(p), 'households', H, 'members', people.applicant.uid)));
      await assertSucceeds(getDoc(doc(personDb(p), 'households', H, 'members', people.owner.uid)));
    }
  });

  test('an applicant reads their own record only', async () => {
    await assertSucceeds(getDoc(doc(personDb(people.applicant), 'households', H, 'members', people.applicant.uid)));
    await assertFails(getDoc(doc(personDb(people.applicant), 'households', H, 'members', people.other.uid)));
    await assertFails(getDoc(doc(personDb(people.applicant), 'households', H, 'members', people.owner.uid)));
    await assertFails(getDocs(listed(personDb(people.applicant))));
  });

  test('a wall tablet lists the roster without applicants and cannot read one', async () => {
    const db = deviceDb();
    await assertFails(getDocs(members(db)));
    const snap = await assertSucceeds(getDocs(listed(db)));
    assert.ok(snap.docs.every((d) => d.get('role') !== 'newuser'));
    await assertFails(getDoc(doc(db, 'households', H, 'members', people.applicant.uid)));
    await assertSucceeds(getDoc(doc(db, 'households', H, 'members', people.owner.uid)));
  });
});
