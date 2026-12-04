import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { MEMBER_NOTICE_BUDGETS, createNoticeAs, memberNoticeBudgets } from '../../src/lib/server/notices';
import { notifyChoreAssignmentAs, parseAssignmentSource } from '../../src/lib/server/chore-assignment-notice';
import { undoQuickAddChoreOnServer } from '../../src/lib/server/quick-add-undo';
import { assignmentNotificationId, getDeterministicNotificationId } from '../../src/lib/notifications';

// Audit 3 HH-06: notices are created by the server, deduplicated by id, and what members
// cause is charged to durable budgets. EH-25: one shared operation (createNoticeAs).
const HOUSE = 'notices-test-house';
const house = adminDb.collection('households').doc(HOUSE);
const notices = () => house.collection('notifications');
const owner = { uid: 'nt-owner', permissions: { 'chores.assign': true, 'chores.create': true } };
const kidCreator = { uid: 'nt-kid', permissions: { 'chores.create': true } };

const clearBudgets = async () => {
  const docs = await adminDb.collection('rateBudgets').listDocuments();
  await Promise.all(docs.filter((ref) => ref.id.includes(HOUSE)).map((ref) => ref.delete()));
};

beforeEach(async () => {
  await adminDb.recursiveDelete(house);
  await clearBudgets();
  await house.set({ name: 'Notices', timeZone: 'UTC' });
  const member = (uid: string, role: string, permissions: Record<string, boolean> = {}) =>
    house.collection('members').doc(uid).set({ uid, role, status: 'active', permissions, displayName: uid });
  await member('nt-owner', 'owner');
  await member('nt-member', 'member');
  await member('nt-kid', 'child', { 'chores.create': true });
  await member('nt-blind', 'member', { 'chores.view': false });
  await house.collection('members').doc('nt-gone').set({ uid: 'nt-gone', role: 'member', status: 'inactive', displayName: 'gone' });
});

after(async () => {
  await adminDb.recursiveDelete(house);
  await clearBudgets();
});

const chore = (id: string, fields: Record<string, unknown>) => house.collection('chores').doc(id).set({
  task: 'Change the filter', isCompleted: false, sourceType: 'temporary', originalDueDate: '2026-08-04',
  dueDate: '2026-08-04T12:00:00.000Z', createdByUid: owner.uid, assignedToUid: 'nt-member', ...fields,
});

describe('createNoticeAs', () => {
  const fields = { category: 'chores' as const, title: 'T', message: 'M', targetUser: { uid: 'nt-member' } };

  test('creates once; a repeat is a duplicate that spends nothing', async () => {
    const input = { householdId: HOUSE, id: 'n-1', sender: { kind: 'member' as const, uid: owner.uid }, notice: fields };
    assert.equal(await createNoticeAs(adminDb, input), 'created');
    assert.equal(await createNoticeAs(adminDb, input), 'duplicate');
    const stored = (await notices().doc('n-1').get()).data()!;
    assert.equal(stored.createdByUid, owner.uid);
    assert.deepEqual(stored.audience, ['nt-member']);
    const [household] = memberNoticeBudgets(HOUSE, owner.uid, 'nt-member');
    assert.equal(((await adminDb.collection('rateBudgets').doc(household.key).get()).get('hits') as number[]).length, 1);
  });

  test('members are limited per sender, and nothing is written past the budget', async () => {
    const now = Date.now();
    const send = (i: number, recipient = 'nt-member') => createNoticeAs(adminDb, {
      householdId: HOUSE, id: `burst-${recipient}-${i}`, sender: { kind: 'member', uid: owner.uid }, notice: { ...fields, targetUser: { uid: recipient } },
    }, now + i);
    const outcomes = [];
    for (let i = 0; i < MEMBER_NOTICE_BUDGETS.perSender + 2; i += 1) outcomes.push(await send(i, i % 2 ? 'nt-member' : 'nt-kid'));
    assert.equal(outcomes.filter((o) => o === 'created').length, MEMBER_NOTICE_BUDGETS.perSender);
    assert.deepEqual(outcomes.slice(-2), ['rate_limited', 'rate_limited']);
    assert.equal((await notices().get()).size, MEMBER_NOTICE_BUDGETS.perSender);
  });

  test('a sender who lost access meanwhile writes nothing (HH-03)', async () => {
    const refused = new Error('forbidden');
    await assert.rejects(createNoticeAs(adminDb, {
      householdId: HOUSE, id: 'n-2', sender: { kind: 'member', uid: owner.uid }, notice: fields, authorize: async () => { throw refused; },
    }), refused);
    assert.equal((await notices().doc('n-2').get()).exists, false);
  });
});

describe('notifyChoreAssignmentAs (the server composes and checks every notice)', () => {
  test('a one-time chore for someone else: the stored task and day, the id older builds used', async () => {
    await chore('c1', {});
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c1' }), { status: 'created' });
    const id = getDeterministicNotificationId({ sourceType: 'chore-assignment', sourceId: 'c1', stateKey: 'assigned|2026-08-04|nt-member' });
    const stored = (await notices().doc(id).get()).data()!;
    assert.equal(stored.message, 'You have a new chore: Change the filter. Due Aug 4, 2026.');
    assert.equal(stored.targetUserUid, 'nt-member');
    assert.equal(stored.createdByUid, owner.uid);
    // A retry, or an older build's own copy, is never a second notice.
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c1' }), { status: 'duplicate' });
  });

  test('only the chore\'s creator, about an open, assigned chore of someone else who may see chores', async () => {
    await chore('c2', { createdByUid: 'nt-member' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c2' }), { status: 'refused', reason: 'not-yours' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'none' }), { status: 'refused', reason: 'missing' });
    await chore('c3', { assignedToUid: owner.uid });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c3' }), { status: 'skipped', reason: 'self' });
    await chore('c4', { assignedToUid: '' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c4' }), { status: 'skipped', reason: 'unassigned' });
    await chore('c5', { isCompleted: true });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c5' }), { status: 'skipped', reason: 'done' });
    // HH-05: never told about chores they cannot see, nor after leaving.
    await chore('c6', { assignedToUid: 'nt-blind' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c6' }), { status: 'skipped', reason: 'recipient-cannot-see' });
    await chore('c7', { assignedToUid: 'nt-gone' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c7' }), { status: 'skipped', reason: 'recipient-cannot-see' });
    // A record that still carries an assignee email (an older build) never notifies by its uid.
    await chore('c8', { assignedToEmail: 'someone@example.test' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'c8' }), { status: 'skipped', reason: 'unassigned' });
    assert.equal((await notices().get()).size, 0);
  });

  test('a repeating chore: its creator tells its assignee', async () => {
    await house.collection('chore-templates').doc('t1').set({ task: 'Water plants', createdByUid: kidCreator.uid, assignedToUid: 'nt-member', recurrence: { type: 'weekly' } });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, kidCreator, { kind: 'template', templateId: 't1' }), { status: 'created' });
    const stored = (await notices().doc(assignmentNotificationId('t1', 'nt-member')).get()).data()!;
    assert.equal(stored.message, 'You have a new repeating chore: Water plants.');
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'template', templateId: 't1' }), { status: 'refused', reason: 'not-yours' });
  });

  test('a library assignment needs chores.assign and must really be the recipient\'s now', async () => {
    const templates = house.collection('chore-templates');
    await templates.doc('lib-a').set({ task: 'Vacuum', assignedToUid: 'nt-member', recurrence: { type: 'weekly' } });
    await templates.doc('lib-b').set({ task: 'Dust', assignedToUid: '' });
    const source = { kind: 'assignment' as const, templateIds: ['lib-a', 'lib-b'], targetUid: 'nt-member', assignmentId: 'as1', choreIds: ['one-time-b'] };
    // lib-b is neither assigned to them nor has an open one-time chore the caller added for them.
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, source), { status: 'refused', reason: 'not-assigned' });
    await chore('one-time-b', { templateId: 'lib-b', sourceType: 'template' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, kidCreator, source), { status: 'refused', reason: 'not-yours' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, source), { status: 'created' });
    const stored = (await notices().doc(assignmentNotificationId('lib-a,lib-b', 'nt-member', 'as1')).get()).data()!;
    assert.equal(stored.message, 'You have been assigned 2 new chores.');
    assert.equal(stored.stateKey, 'as1');
  });

  test('the client\'s source is validated', () => {
    assert.equal(parseAssignmentSource(null), null);
    assert.equal(parseAssignmentSource({ kind: 'chore', choreId: 'a/b' }), null);
    assert.equal(parseAssignmentSource({ kind: 'assignment', templateIds: ['a,b'], targetUid: 'u', assignmentId: 'x' }), null);
    assert.equal(parseAssignmentSource({ kind: 'assignment', templateIds: ['a', 'a'], targetUid: 'u', assignmentId: 'x' }), null);
    assert.equal(parseAssignmentSource({ kind: 'assignment', templateIds: Array.from({ length: 51 }, (_, i) => `t${i}`), targetUid: 'u', assignmentId: 'x' }), null);
    assert.equal(parseAssignmentSource({ kind: 'broadcast', message: 'hi' }), null);
    assert.deepEqual(parseAssignmentSource({ kind: 'template', templateId: 't1', extra: 1 }), { kind: 'template', templateId: 't1' });
  });

  test('a notice is never written for a chore undone, completed or reassigned meanwhile', async () => {
    const ref = house.collection('chores').doc('gone');
    await chore('gone', {});
    const input = { householdId: HOUSE, id: 'race-1', sender: { kind: 'member' as const, uid: owner.uid }, notice: { category: 'chores' as const, message: 'M', targetUser: { uid: 'nt-member' } } };
    await ref.delete();
    assert.equal(await createNoticeAs(adminDb, { ...input, source: { refs: [ref], stillValid: (snaps) => snaps.every((s) => s.exists) } }), 'source_changed');
    assert.equal((await notices().doc('race-1').get()).exists, false);
  });

  test('quick-add Undo takes back the server-written notice with the chore, in one transaction', async () => {
    await chore('qa1', {});
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'qa1' }), { status: 'created' });
    const id = getDeterministicNotificationId({ sourceType: 'chore-assignment', sourceId: 'qa1', stateKey: 'assigned|2026-08-04|nt-member' });
    assert.equal((await notices().doc(id).get()).exists, true);
    assert.equal(await undoQuickAddChoreOnServer(adminDb, { householdId: HOUSE, uid: owner.uid, choreId: 'qa1' }), true);
    assert.equal((await notices().doc(id).get()).exists, false);
    assert.equal((await house.collection('chores').doc('qa1').get()).exists, false);
    // A request that arrives after the Undo finds nothing to announce.
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'qa1' }), { status: 'refused', reason: 'missing' });
  });

  test('concurrent notice and Undo: never a notice without its chore', async () => {
    for (let i = 0; i < 5; i += 1) {
      const choreId = `race-${i}`;
      await chore(choreId, {});
      await Promise.all([
        notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId }).catch(() => null),
        undoQuickAddChoreOnServer(adminDb, { householdId: HOUSE, uid: owner.uid, choreId }),
      ]);
      const choreExists = (await house.collection('chores').doc(choreId).get()).exists;
      const id = getDeterministicNotificationId({ sourceType: 'chore-assignment', sourceId: choreId, stateKey: 'assigned|2026-08-04|nt-member' });
      const noticeExists = (await notices().doc(id).get()).exists;
      assert.ok(choreExists || !noticeExists, `notice left for undone chore ${choreId}`);
    }
  });

  test('a chore added to several rooms: one notice while any room\'s chore is still open', async () => {
    await chore('room-a', { isCompleted: true });
    await chore('room-b', {});
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'room-a', otherChoreIds: ['room-b'] }), { status: 'created' });
    const id = getDeterministicNotificationId({ sourceType: 'chore-assignment', sourceId: 'room-a', stateKey: 'assigned|2026-08-04|nt-member' });
    assert.equal((await notices().doc(id).get()).exists, true);
    await chore('done-a', { isCompleted: true });
    await chore('done-b', { isCompleted: true });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'done-a', otherChoreIds: ['done-b'] }), { status: 'skipped', reason: 'done' });
    // Another person's chore never keeps a notice due.
    await chore('mine-done', { isCompleted: true });
    await chore('not-mine', { createdByUid: 'nt-member' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'chore', choreId: 'mine-done', otherChoreIds: ['not-mine'] }), { status: 'skipped', reason: 'done' });
    assert.equal(parseAssignmentSource({ kind: 'chore', choreId: 'a', otherChoreIds: ['a'] }), null);
    assert.equal(parseAssignmentSource({ kind: 'chore', choreId: 'a', otherChoreIds: Array.from({ length: 31 }, (_, i) => `r${i}`) }), null);
    assert.deepEqual(parseAssignmentSource({ kind: 'chore', choreId: 'a', otherChoreIds: ['b'] }), { kind: 'chore', choreId: 'a', otherChoreIds: ['b'] });
  });

  test('a library assignment still notifies after one of its chores was already completed', async () => {
    const templates = house.collection('chore-templates');
    await templates.doc('lib-x').set({ task: 'Mop', assignedToUid: '' });
    await templates.doc('lib-y').set({ task: 'Sweep', assignedToUid: '' });
    await chore('x-1', { templateId: 'lib-x', sourceType: 'template', isCompleted: true });
    await chore('y-1', { templateId: 'lib-y', sourceType: 'template' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'assignment', templateIds: ['lib-x', 'lib-y'], targetUid: 'nt-member', assignmentId: 'as9', choreIds: ['x-1', 'y-1'] }), { status: 'created' });
    // Evidence older than the outbox keeps a request does not count.
    assert.deepEqual(
      await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'assignment', templateIds: ['lib-x', 'lib-y'], targetUid: 'nt-member', assignmentId: 'as10', choreIds: ['x-1', 'y-1'] }, Date.now() + 9 * 24 * 60 * 60 * 1000),
      { status: 'refused', reason: 'not-assigned' },
    );
  });

  test('a library assignment is checked against the chores it names, however many older ones exist', async () => {
    const templates = house.collection('chore-templates');
    await templates.doc('lib-many').set({ task: 'Dust', assignedToUid: '' });
    for (let i = 0; i < 25; i += 1) await chore(`old-${i}`, { templateId: 'lib-many', sourceType: 'template', isCompleted: true });
    await chore('new-one', { templateId: 'lib-many', sourceType: 'template' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'assignment', templateIds: ['lib-many'], targetUid: 'nt-member', assignmentId: 'as11', choreIds: ['new-one'] }), { status: 'created' });
    // Naming a chore of another library chore, or someone else's, proves nothing.
    await templates.doc('lib-other').set({ task: 'Wipe', assignedToUid: '' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'assignment', templateIds: ['lib-other'], targetUid: 'nt-member', assignmentId: 'as12', choreIds: ['new-one'] }), { status: 'refused', reason: 'not-assigned' });
    await chore('by-member', { templateId: 'lib-other', sourceType: 'template', createdByUid: 'nt-member' });
    assert.deepEqual(await notifyChoreAssignmentAs(adminDb, HOUSE, owner, { kind: 'assignment', templateIds: ['lib-other'], targetUid: 'nt-member', assignmentId: 'as13', choreIds: ['by-member'] }), { status: 'refused', reason: 'not-assigned' });
    assert.equal(parseAssignmentSource({ kind: 'assignment', templateIds: ['a'], targetUid: 'u', assignmentId: 'x', choreIds: ['c', 'c'] }), null);
  });
});
