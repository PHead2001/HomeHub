import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { AuthorizationError, authorizeMember, type AuthorizedMember } from '../../src/lib/server/auth';
import { authorizeHouseholdAction } from '../../src/ai/action-auth';
import { HomeHubAiError } from '../../src/ai/errors';
import { personalOperationContext } from '../../src/lib/server/operation-context';
import { completeChoresAs } from '../../src/lib/server/chore-completion';
import { deleteListTree } from '../../src/lib/server/shopping-list-delete';
import { undoQuickAddItemsOnServer } from '../../src/lib/server/quick-add-undo';
import { deletePetCascade } from '../../src/lib/server/pet-delete';
import { deleteMaintenanceRecordCascade } from '../../src/lib/server/maintenance-delete';
import type { HouseholdPermission } from '../../src/lib/types';

// Audit 3 HH-03: a personal server action re-checks the caller's authority inside the
// transaction that commits its write, so a removal, an ended guest pass or a lost permission
// that commits after the action authorized the caller (but before its write) is honored and
// nothing is written. Deterministic revoke-versus-write: authorize, change the membership,
// then run the operation with the authorization's `recheck`.
const HOUSE = 'tx-authority-house';
const house = adminDb.collection('households').doc(HOUSE);
const member = (uid: string) => house.collection('members').doc(uid);

const OWNER = { uid: 'txa-owner', email: 'txa.owner@example.test' };
const SAM = { uid: 'txa-sam', email: 'txa.sam@example.test' };
let samToken = '';

// 23:30 on Thu Nov 5 in Chicago, then the household day of the chore below.
const AFTER_MIDNIGHT = new Date('2026-11-06T06:30:00Z');

async function signIn({ uid, email }: { uid: string; email: string }) {
  await adminAuth.deleteUser(uid).catch(() => undefined);
  await adminAuth.createUser({ uid, email });
  const customToken = await adminAuth.createCustomToken(uid);
  const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  assert.ok(response.ok, `emulator sign-in for ${uid}`);
  return ((await response.json()) as { idToken: string }).idToken;
}

const samContext = () => ({ idToken: samToken, householdId: HOUSE });

/** Authorizes Sam, then applies `change` to Sam's membership before anything is written. */
async function authorizedThen(permission: HouseholdPermission, change: () => Promise<unknown>): Promise<AuthorizedMember> {
  const user = await authorizeMember(samContext(), permission);
  await change();
  return user;
}

const removeSam = () => member(SAM.uid).delete();
const refused = async (promise: Promise<unknown>) => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AuthorizationError, String(error));
    assert.equal((error as AuthorizationError).code, 'forbidden');
    return true;
  });
};

before(async () => {
  samToken = await signIn(SAM);
});

beforeEach(async () => {
  await adminDb.recursiveDelete(house);
  await house.set({ name: 'Tx Authority', ownerUid: OWNER.uid, timeZone: 'America/Chicago', memberEmails: [] });
  await member(OWNER.uid).set({ uid: OWNER.uid, role: 'owner', status: 'active', displayName: 'Olive' });
  await member(SAM.uid).set({
    uid: SAM.uid, role: 'member', status: 'active', displayName: 'Sam',
    permissions: { 'shopping.delete': true, 'shopping.edit': true, 'pets.editProfiles': true },
  });
  await house.collection('chores').doc('dishes').set({
    task: 'Dishes', assignedToEmail: SAM.email, assignedToDisplayName: 'Sam', assignedToUid: SAM.uid,
    dueDate: '2026-11-05T06:00:00.000Z', originalDueDate: '2026-11-05', isCompleted: false,
    subTasks: [], completedSubTasks: [], roomIds: [],
  });
});

after(async () => {
  await adminDb.recursiveDelete(house);
  await adminAuth.deleteUser(SAM.uid).catch(() => undefined);
});

const choreDone = async () => (await house.collection('chores').doc('dishes').get()).get('isCompleted') === true;
const complete = (user: AuthorizedMember) => completeChoresAs(adminDb, HOUSE, { choreIds: ['dishes'] },
  personalOperationContext({ uid: user.uid, name: 'Sam', recheck: user.recheck }, AFTER_MIDNIGHT));

describe('authority is re-checked inside the committing transaction (HH-03)', () => {
  test('control: with nothing changed, the write commits', async () => {
    const user = await authorizeMember(samContext(), 'chores.complete');
    const [outcome] = await complete(user);
    assert.equal(outcome.status, 'completed');
    assert.equal(await choreDone(), true);
  });

  test('a member removed after authorization completes nothing', async () => {
    const user = await authorizedThen('chores.complete', removeSam);
    await refused(complete(user));
    assert.equal(await choreDone(), false);
  });

  test('a permission taken away after authorization is honored', async () => {
    const user = await authorizedThen('chores.complete', () => member(SAM.uid).set({ permissions: { 'chores.complete': false } }, { merge: true }));
    await refused(complete(user));
    assert.equal(await choreDone(), false);
  });

  test('a member deactivated or whose guest pass ended after authorization writes nothing', async () => {
    const paused = await authorizedThen('chores.complete', () => member(SAM.uid).update({ status: 'removed' }));
    await refused(complete(paused));
    await member(SAM.uid).update({ status: 'active' });
    const guest = await authorizedThen('chores.complete', () => member(SAM.uid).update({ role: 'guest', accessUntil: new Date(Date.now() - 60_000).toISOString() }));
    await refused(complete(guest));
    assert.equal(await choreDone(), false);
  });

  test('deleting a shopping list: the barrier delete is refused and the list stays', async () => {
    const list = house.collection('shopping-lists').doc('weekly');
    await list.set({ name: 'Weekly' });
    await list.collection('items').doc('milk').set({ name: 'Milk', status: 'needed' });
    const user = await authorizedThen('shopping.delete', removeSam);
    await refused(deleteListTree(adminDb, list, { authorize: user.recheck }));
    assert.equal((await list.get()).exists, true);
    assert.equal((await list.collection('items').doc('milk').get()).exists, true);
  });

  test('quick-add undo: a removed member takes nothing back', async () => {
    const items = house.collection('shopping-lists').doc('weekly').collection('items');
    await items.doc('eggs').set({ name: 'Eggs', status: 'needed', quantity: 1, addedByUid: SAM.uid });
    const user = await authorizedThen('shopping.edit', removeSam);
    await refused(undoQuickAddItemsOnServer(adminDb, {
      householdId: HOUSE, uid: SAM.uid, listId: 'weekly', items: [{ itemId: 'eggs', merged: false, quantity: 1 }], authorize: user.recheck,
    }));
    assert.equal((await items.doc('eggs').get()).exists, true);
  });

  test('pet delete: the barrier is refused and the pet stays', async () => {
    const pet = house.collection('pets').doc('maple');
    await pet.set({ name: 'Maple', species: 'dog' });
    const user = await authorizedThen('pets.editProfiles', removeSam);
    await refused(deletePetCascade(adminDb, null, { householdId: HOUSE, petId: 'maple', actor: { uid: SAM.uid, email: null, name: 'Sam' } }, { authorize: user.recheck as never }));
    assert.equal((await pet.get()).exists, true);
    assert.equal((await house.collection('pet-deletions').doc('maple').get()).exists, false);
  });

  test('maintenance record delete: the barrier is refused and the record stays (Codex review)', async () => {
    await member(SAM.uid).set({ permissions: { 'maintenance.delete': true } }, { merge: true });
    const log = house.collection('maintenance').doc('filter');
    await log.set({ title: 'Replaced the filter', date: '2026-11-01' });
    const user = await authorizedThen('maintenance.delete', removeSam);
    await refused(deleteMaintenanceRecordCascade(adminDb, null, {
      householdId: HOUSE, targetType: 'maintenance_log', targetId: 'filter', actor: { uid: SAM.uid, name: 'Sam' }, now: new Date(),
    }, { authorize: user.recheck as never }));
    assert.equal((await log.get()).exists, true);
    assert.equal((await house.collection('maintenance-deletions').get()).size, 0);
  });

  test('a re-check can require more than the authorizing permission (all of them, Codex review)', async () => {
    await member(SAM.uid).set({ permissions: { 'maintenance.edit': true, 'maintenance.createLogs': true } }, { merge: true });
    const user = await authorizedThen('maintenance.edit', () => member(SAM.uid).set({ permissions: { 'maintenance.createLogs': false } }, { merge: true }));
    // The first permission is still held, so the plain re-check passes...
    await adminDb.runTransaction(async tx => { await user.recheck(tx); });
    // ...but an action that needs both refuses.
    await refused(adminDb.runTransaction(async tx => { await user.recheck(tx, ['maintenance.edit', 'maintenance.createLogs']); }));
  });

  test('the AI-module wrapper refuses with HomeHubAiError(forbidden)', async () => {
    const user = await authorizeHouseholdAction(samContext(), 'chores.complete');
    await removeSam();
    await assert.rejects(complete(user as never), (error: unknown) => error instanceof HomeHubAiError && error.code === 'forbidden');
    assert.equal(await choreDone(), false);
  });
});
