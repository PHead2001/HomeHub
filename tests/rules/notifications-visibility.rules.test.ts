import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { Timestamp, collection, doc, getDoc, getDocs, orderBy, query, setDoc, updateDoc, where, type Firestore } from 'firebase/firestore';

// Audit 3 HH-05: a notice is readable only with its module's view permission (information
// inherits the permissions of its source). system and general notices need none. List queries of a member who cannot see every
// category must constrain `category` (notificationWindowQuery does).

const projectId = 'demo-homehub-e2e';
const H = 'hh05-rules-house';
let environment: RulesTestEnvironment;

const people = {
  owner: { uid: 'hh05-owner', email: 'hh05.owner@example.test' },
  // A member whose automation.view is switched off.
  member: { uid: 'hh05-member', email: 'hh05.member@example.test' },
  guest: { uid: 'hh05-guest', email: 'hh05.guest@example.test' },
  child: { uid: 'hh05-child', email: 'hh05.child@example.test' },
};
const personDb = (person: { uid: string; email: string }): Firestore =>
  environment.authenticatedContext(person.uid, { email: person.email }).firestore() as unknown as Firestore;

const later = () => Timestamp.fromMillis(Date.now() + 86_400_000);
const since = () => new Date(Date.now() - 86_400_000);
const notice = (fields: Record<string, unknown> = {}) => ({
  householdId: H, category: 'general', title: 'Hello', message: 'Hi', createdAt: Timestamp.now(), expiresAt: later(),
  readBy: {}, dismissedBy: {}, audience: ['*'], ...fields,
});
const CATEGORIES = ['chores', 'pets', 'shopping', 'maintenance', 'automation', 'system', 'general'] as const;
const notices = (db: Firestore) => collection(db, 'households', H, 'notifications');
const windowQuery = (db: Firestore, uid: string, categories: readonly string[] | null) => query(
  notices(db),
  where('audience', 'array-contains-any', [uid, '*']),
  ...(categories ? [where('category', 'in', [...categories])] : []),
  where('createdAt', '>=', since()),
  orderBy('createdAt', 'desc'),
);

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync(process.env.HOMEHUB_FIRESTORE_RULES ?? 'firestore.rules', 'utf8') },
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore() as unknown as Firestore;
    await setDoc(doc(db, 'households', H), { name: 'HH05', ownerUid: people.owner.uid, timeZone: 'America/Chicago' });
    for (const [person, role, permissions] of [
      [people.owner, 'owner', {}],
      [people.member, 'member', { 'automation.view': false }],
      [people.guest, 'guest', {}],
      [people.child, 'child', {}],
    ] as const) {
      await setDoc(doc(db, 'households', H, 'members', person.uid), { uid: person.uid, role, status: 'active', displayName: person.uid, permissions });
    }
    for (const category of CATEGORIES) {
      await setDoc(doc(db, 'households', H, 'notifications', `wide-${category}`), notice({ category }));
      await setDoc(doc(db, 'households', H, 'notifications', `member-${category}`), notice({ category, audience: [people.member.uid] }));
    }
    const legacy: Record<string, unknown> = notice();
    delete legacy.category;
    await setDoc(doc(db, 'households', H, 'notifications', 'no-category'), legacy);
    await setDoc(doc(db, 'households', H, 'notifications', 'unknown-category'), notice({ category: 'secrets' }));
  });
});

after(async () => {
  await environment?.cleanup();
});

describe('HH-05: single reads follow the module view permission', () => {
  test('a member without automation.view cannot read an automation notice addressed to them', async () => {
    const db = personDb(people.member);
    await assertFails(getDoc(doc(db, 'households', H, 'notifications', 'member-automation')));
    await assertFails(getDoc(doc(db, 'households', H, 'notifications', 'wide-automation')));
    for (const category of CATEGORIES.filter((c) => c !== 'automation')) {
      await assertSucceeds(getDoc(doc(db, 'households', H, 'notifications', `member-${category}`)));
    }
  });

  test('a child reads chores, pets, system and general notices only', async () => {
    const db = personDb(people.child);
    for (const category of ['chores', 'pets', 'system', 'general']) {
      await assertSucceeds(getDoc(doc(db, 'households', H, 'notifications', `wide-${category}`)));
    }
    for (const category of ['shopping', 'maintenance', 'automation']) {
      await assertFails(getDoc(doc(db, 'households', H, 'notifications', `wide-${category}`)));
    }
  });

  test('a notice without a category, or with an unknown one, is readable only by someone who sees every module', async () => {
    // Every writer sets a category; the server never writes an unknown one.
    await assertFails(getDoc(doc(personDb(people.child), 'households', H, 'notifications', 'no-category')));
    await assertSucceeds(getDoc(doc(personDb(people.owner), 'households', H, 'notifications', 'no-category')));
    await assertFails(getDoc(doc(personDb(people.child), 'households', H, 'notifications', 'unknown-category')));
    // The owner holds every view permission; the server never writes an unknown category.
    await assertSucceeds(getDoc(doc(personDb(people.owner), 'households', H, 'notifications', 'unknown-category')));
  });

  test('marking a notice read needs it to be visible too', async () => {
    const db = personDb(people.member);
    const action = { at: Timestamp.now(), uid: people.member.uid, displayName: 'm' };
    await assertFails(updateDoc(doc(db, 'households', H, 'notifications', 'member-automation'), { [`readBy.${people.member.uid}`]: action }));
    await assertSucceeds(updateDoc(doc(db, 'households', H, 'notifications', 'member-chores'), { [`readBy.${people.member.uid}`]: action }));
  });
});

describe('HH-05: list queries must stay within visible categories', () => {
  test('the owner (every view permission) queries without a category filter', async () => {
    const snap = await assertSucceeds(getDocs(windowQuery(personDb(people.owner), people.owner.uid, null)));
    assert.ok(snap.docs.some((d) => d.id === 'wide-automation'));
  });

  test('a restricted member is refused an unfiltered query and served a filtered one', async () => {
    const db = personDb(people.member);
    await assertFails(getDocs(windowQuery(db, people.member.uid, null)));
    await assertFails(getDocs(windowQuery(db, people.member.uid, ['automation'])));
    const visible = CATEGORIES.filter((c) => c !== 'automation');
    const snap = await assertSucceeds(getDocs(windowQuery(db, people.member.uid, visible)));
    assert.ok(snap.docs.every((d) => d.get('category') !== 'automation'));
    assert.ok(snap.docs.some((d) => d.id === 'member-chores'));
  });

  test('a guest and a child are served their filtered windows', async () => {
    await assertFails(getDocs(windowQuery(personDb(people.guest), people.guest.uid, null)));
    await assertSucceeds(getDocs(windowQuery(personDb(people.guest), people.guest.uid, CATEGORIES.filter((c) => c !== 'automation'))));
    await assertFails(getDocs(windowQuery(personDb(people.child), people.child.uid, CATEGORIES.filter((c) => c !== 'automation'))));
    await assertSucceeds(getDocs(windowQuery(personDb(people.child), people.child.uid, ['chores', 'pets', 'system', 'general'])));
  });
});
