import { after, before, describe, test } from 'node:test';
import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteField, doc, setDoc, updateDoc } from 'firebase/firestore';
import { choreRulesEnvironment, choreUsers as users, firestoreAs } from './chore-rules-env';

// CH3-7: `noReward` (a chore added at face level on a wall tablet earns nothing) is written only
// by the server: no client sets it on create, adds it, changes it or removes it, so nobody can
// give a tablet-added chore points (or take them away) except through the server's "Give it points".
const HOUSE = 'chores-no-reward-house';
let environment: RulesTestEnvironment;
before(async () => { environment = await choreRulesEnvironment(HOUSE); });
after(async () => { await environment?.cleanup(); });

const chore = (user: typeof users.owner, id: string) => doc(firestoreAs(environment, user), 'households', HOUSE, 'chores', id);
const oneTime = (createdByUid: string) => ({
  task: 'Wipe counters', assignedToUid: '', assignedToDisplayName: 'Anyone', dueDate: '2026-08-05T17:00:00.000Z', originalDueDate: '2026-08-05',
  isCompleted: false, completedSubTasks: [], roomIds: [], sourceType: 'temporary', createdByUid,
});
const seedTabletChore = (id: string) => environment.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'households', HOUSE, 'chores', id), { ...oneTime(users.member.uid), noReward: true });
});

describe('chores: the tablet-added marker (CH3-7)', () => {
  test('no client creates a chore with it, true or not', async () => {
    await assertFails(setDoc(chore(users.member, 'set-true'), { ...oneTime(users.member.uid), noReward: true }));
    await assertFails(setDoc(chore(users.owner, 'set-false'), { ...oneTime(users.owner.uid), noReward: false }));
    await assertSucceeds(setDoc(chore(users.member, 'plain'), oneTime(users.member.uid)));
  });

  test('no client removes, changes or adds it, not even the owner', async () => {
    await seedTabletChore('tablet');
    await assertFails(updateDoc(chore(users.owner, 'tablet'), { noReward: deleteField() }));
    await assertFails(updateDoc(chore(users.member, 'tablet'), { noReward: deleteField() }));
    await assertFails(updateDoc(chore(users.owner, 'tablet'), { noReward: false }));
    await assertFails(updateDoc(chore(users.owner, 'plain'), { noReward: true }));
    // A whole-document write that leaves it out removes it, so it is refused too.
    await assertFails(setDoc(chore(users.owner, 'tablet'), oneTime(users.member.uid)));
  });

  test('the chore is otherwise edited and completed as before, the marker kept', async () => {
    await seedTabletChore('edited');
    await assertSucceeds(updateDoc(chore(users.owner, 'edited'), { task: 'Wipe the counters', notes: 'Blue cloth' }));
    await assertSucceeds(updateDoc(chore(users.member, 'edited'), { completedSubTasks: [] }));
  });
});
