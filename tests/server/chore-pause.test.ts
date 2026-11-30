import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { pauseChoresAs } from '../../src/lib/server/chore-pause';
import { runHouseholdReminders } from '../../functions/src/reminders';
import { Timestamp } from 'firebase-admin/firestore';

// Away / sick pause (CH-32) through the Admin SDK, against the Firestore emulator.
const HOUSE = 'server-chore-pause-house';
const house = () => adminDb.collection('households').doc(HOUSE);
const chores = () => house().collection('chores');
const templates = () => house().collection('chore-templates');
const ts = (d: Date) => Timestamp.fromDate(d) as never;
// Noon on Fri Nov 27, 2026 in Chicago.
const NOW = new Date('2026-11-27T18:00:00Z');

beforeEach(async () => {
  await adminDb.recursiveDelete(house());
  await house().set({ name: 'Pause', ownerUid: 'owner', timeZone: 'America/Chicago', memberEmails: [] });
  for (const [uid, role, displayName] of [['owner', 'owner', 'Olive'], ['sam', 'member', 'Sam'], ['kid', 'child', 'Kid']] as const) {
    await house().collection('members').doc(uid).set({ uid, role, status: 'active', displayName });
  }
  await templates().doc('dishes').set({ task: 'Dishes', roomIds: [], subTasks: [], assignedToUid: 'sam', recurrence: { frequency: 'daily', interval: 1 } });
  await templates().doc('mow').set({ task: 'Mow', roomIds: [], subTasks: [], assignedToUid: 'owner', recurrence: { frequency: 'daily', interval: 1 } });
  await runHouseholdReminders(adminDb as never, HOUSE, NOW, ts);
});

after(async () => {
  await adminDb.recursiveDelete(house());
});

const openDays = async (templateId: string) => (await chores().where('templateId', '==', templateId).get()).docs
  .filter(doc => doc.get('isCompleted') !== true).map(doc => doc.get('originalDueDate') as string).sort();

describe('pausing chores (CH-32)', () => {
  test('a member pauses their own days: the open days go, the skips stay, upkeep does not bring them back', async () => {
    // A day completed inside the range is history and stays.
    const completed = (await chores().where('templateId', '==', 'dishes').where('originalDueDate', '==', '2026-11-28').get()).docs[0];
    await completed.ref.update({ isCompleted: true, completedAt: NOW.toISOString() });
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-30' }, NOW);
    assert.deepEqual(outcome, { status: 'paused', templates: 1, removed: 2, days: 3 });
    const days = await openDays('dishes');
    assert.equal(days.includes('2026-11-29') || days.includes('2026-11-30'), false);
    assert.ok(days.includes('2026-11-27') && days.includes('2026-12-01'));
    assert.equal((await completed.ref.get()).get('isCompleted'), true);
    await runHouseholdReminders(adminDb as never, HOUSE, NOW, ts);
    assert.equal((await openDays('dishes')).includes('2026-11-29'), false, 'upkeep honours the skip');
    // Someone else's series is untouched.
    assert.ok((await openDays('mow')).includes('2026-11-29'));
  });

  test('resume removes the skips and upkeep makes the days again', async () => {
    await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-30' }, NOW);
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-30', resume: true }, NOW);
    assert.equal(outcome.status, 'resumed');
    assert.deepEqual((await templates().doc('dishes').get()).get('skippedOccurrences'), []);
    await runHouseholdReminders(adminDb as never, HOUSE, NOW, ts);
    assert.ok((await openDays('dishes')).includes('2026-11-29'));
  });

  test('someone else\'s chores need chores.delete; a kid cannot pause at all', async () => {
    assert.deepEqual(await pauseChoresAs(adminDb, HOUSE, { uid: 'kid' }, { memberUid: 'kid', from: '2026-11-28', to: '2026-11-29' }, NOW), { status: 'refused', reason: 'forbidden' });
    // A member (chores.edit and chores.assign, no chores.delete) pauses only their own chores.
    assert.deepEqual(await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'owner', from: '2026-11-28', to: '2026-11-29' }, NOW), { status: 'refused', reason: 'forbidden' });
    assert.ok((await openDays('mow')).includes('2026-11-28'), 'nothing was written');
    assert.equal((await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-29' }, NOW)).status, 'paused');
    // Given chores.delete, they may pause someone else's.
    await house().collection('members').doc('sam').update({ permissions: { 'chores.delete': true } });
    assert.equal((await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'owner', from: '2026-11-28', to: '2026-11-29' }, NOW)).status, 'paused');
    const byOwner = await pauseChoresAs(adminDb, HOUSE, { uid: 'owner' }, { memberUid: 'sam', from: '2026-11-30', to: '2026-11-30' }, NOW);
    assert.equal(byOwner.status, 'paused');
  });

  test('a day already swapped or reassigned to someone else is neither deleted nor skipped', async () => {
    const swapped = (await chores().where('templateId', '==', 'dishes').where('originalDueDate', '==', '2026-11-29').get()).docs[0];
    await swapped.ref.update({ assignedToUid: 'owner', assignedToDisplayName: 'Olive' });
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-30' }, NOW);
    assert.deepEqual(outcome, { status: 'paused', templates: 1, removed: 2, days: 2 });
    const kept = await swapped.ref.get();
    assert.equal(kept.exists, true, 'the swapped day stays');
    assert.equal(kept.get('assignedToUid'), 'owner');
    const skipped = (await templates().doc('dishes').get()).get('skippedOccurrences') as string[];
    assert.equal(skipped.some(key => key.endsWith('2026-11-29')), false);
    assert.ok(skipped.some(key => key.endsWith('2026-11-28')) && skipped.some(key => key.endsWith('2026-11-30')));
  });

  test('days are judged by the day they are due now: a day moved out stays, a day moved in goes', async () => {
    const day = async (scheduled: string) => (await chores().where('templateId', '==', 'dishes').get()).docs
      .find(doc => String(doc.get('occurrenceKey')).endsWith(scheduled))!;
    const movedOut = await day('2026-11-28');
    const movedIn = await day('2026-11-30');
    // As the calendar moves a day (rescheduleFields): new due day, same occurrence key.
    await movedOut.ref.update({ dueDate: '2026-12-05T18:00:00.000Z', originalDueDate: '2026-12-05' });
    await movedIn.ref.update({ dueDate: '2026-11-29T18:00:00.000Z', originalDueDate: '2026-11-29' });
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-29' }, NOW);
    assert.deepEqual(outcome, { status: 'paused', templates: 1, removed: 2, days: 1 });
    assert.equal((await movedOut.ref.get()).exists, true, 'a day moved out of the range stays');
    assert.equal((await movedIn.ref.get()).exists, false, 'a day moved into the range goes');
    const skipped = (await templates().doc('dishes').get()).get('skippedOccurrences') as string[];
    assert.deepEqual(skipped.map(key => key.slice(-10)).sort(), ['2026-11-29', '2026-11-30']);
    await runHouseholdReminders(adminDb as never, HOUSE, NOW, ts);
    assert.deepEqual((await openDays('dishes')).filter(d => d >= '2026-11-28' && d <= '2026-11-30'), [], 'nothing comes back in the range');
  });

  test('every open chore sharing an occurrence key is judged on its own (legacy duplicates)', async () => {
    const first = (await chores().where('templateId', '==', 'dishes').where('originalDueDate', '==', '2026-11-29').get()).docs[0];
    // A collision kept under a numbered id with the same occurrence key (scripts/ops/chore-id-move.mjs).
    const duplicate = chores().doc(`${first.id}-2`);
    await duplicate.set({ ...first.data() });
    await first.ref.update({ assignedToUid: 'owner', assignedToDisplayName: 'Olive' });
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-29', to: '2026-11-29' }, NOW);
    assert.equal(outcome.status, 'paused');
    assert.equal((await duplicate.get()).exists, false, 'the member\'s copy goes');
    assert.equal((await first.ref.get()).exists, true, 'someone else\'s copy stays');
  });

  test('a day of someone else\'s repeating chore reassigned to the member is paused too', async () => {
    const lent = (await chores().where('templateId', '==', 'mow').where('originalDueDate', '==', '2026-11-29').get()).docs[0];
    await lent.ref.update({ assignedToUid: 'sam', assignedToDisplayName: 'Sam' });
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-30' }, NOW);
    assert.deepEqual(outcome, { status: 'paused', templates: 2, removed: 4, days: 3 });
    assert.equal((await lent.ref.get()).exists, false);
    assert.deepEqual(((await templates().doc('mow').get()).get('skippedOccurrences') as string[]).map(key => key.slice(-10)), ['2026-11-29']);
    await runHouseholdReminders(adminDb as never, HOUSE, NOW, ts);
    const mow = await openDays('mow');
    assert.equal(mow.includes('2026-11-29'), false, 'upkeep does not bring it back');
    assert.ok(mow.includes('2026-11-28') && mow.includes('2026-11-30'), 'the owner\'s other days stay');
  });

  test('an older record carrying someone else\'s email is not the member\'s, whatever its uid', async () => {
    for (const [uid, email] of [['sam', 'sam@example.com'], ['owner', 'olive@example.com']] as const) {
      await house().collection('members').doc(uid).collection('private').doc('contact').set({ email, updatedAt: 'x' });
    }
    // Reassigned by email only by an older build: the uid is stale.
    await templates().doc('legacy').set({ task: 'Legacy', roomIds: [], subTasks: [], assignedToUid: 'sam', assignedToEmail: 'olive@example.com', recurrence: { frequency: 'daily', interval: 1 } });
    await runHouseholdReminders(adminDb as never, HOUSE, NOW, ts);
    const legacyDay = (await chores().where('templateId', '==', 'legacy').where('originalDueDate', '==', '2026-11-28').get()).docs[0];
    await legacyDay.ref.update({ assignedToUid: 'sam', assignedToEmail: 'olive@example.com' });
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-29' }, NOW);
    assert.deepEqual(outcome, { status: 'paused', templates: 1, removed: 2, days: 2 });
    assert.equal((await templates().doc('legacy').get()).get('skippedOccurrences'), undefined, 'no skips on the owner\'s template');
    assert.equal((await legacyDay.ref.get()).exists, true, 'the owner\'s day stays');
  });

  test('a range that is too long, over or inverted changes nothing', async () => {
    for (const [from, to, reason] of [['2026-11-28', '2026-12-29', 'too-long'], ['2026-11-01', '2026-11-02', 'past'], ['2026-11-29', '2026-11-28', 'invalid']] as const) {
      assert.deepEqual(await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from, to }, NOW), { status: 'refused', reason });
    }
    assert.equal((await templates().doc('dishes').get()).get('skippedOccurrences'), undefined);
  });

  test('an active guest in a rotation keeps their turns, as upkeep gives them (CH-28)', async () => {
    await house().collection('members').doc('gus').set({ uid: 'gus', role: 'guest', status: 'active', displayName: 'Gus' });
    await templates().doc('bins').set({ task: 'Bins', roomIds: [], subTasks: [], recurrence: { frequency: 'daily', interval: 1 }, rotation: ['sam', 'gus'], rotationStart: '2026-11-28' });
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-12-01' }, NOW);
    assert.equal(outcome.status, 'paused');
    // Sam's turns only (Nov 28 and 30); the guest's (Nov 29 and Dec 1) are not skipped.
    const skipped = (await templates().doc('bins').get()).get('skippedOccurrences') as string[];
    assert.deepEqual(skipped.map(key => key.slice(-10)).sort(), ['2026-11-28', '2026-11-30']);
  });

  test('a guest whose pass has ended takes no turn: the member\'s pause covers the days that pass to them (HO-14)', async () => {
    await house().collection('members').doc('gus').set({ uid: 'gus', role: 'guest', status: 'active', displayName: 'Gus', accessUntil: Timestamp.fromDate(new Date('2026-11-27T12:00:00Z')) });
    await templates().doc('bins').set({ task: 'Bins', roomIds: [], subTasks: [], recurrence: { frequency: 'daily', interval: 1 }, rotation: ['sam', 'gus'], rotationStart: '2026-11-28' });
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-11-29' }, NOW);
    assert.equal(outcome.status, 'paused');
    const skipped = (await templates().doc('bins').get()).get('skippedOccurrences') as string[];
    assert.deepEqual(skipped.map(key => key.slice(-10)).sort(), ['2026-11-28', '2026-11-29']);
    // The ended pass cannot be paused either.
    assert.deepEqual(await pauseChoresAs(adminDb, HOUSE, { uid: 'owner' }, { memberUid: 'gus', from: '2026-11-28', to: '2026-11-29' }, NOW), { status: 'refused', reason: 'not-member' });
  });

  test('a rotating chore: only the paused member\'s turns are skipped and removed (CH-28)', async () => {
    await templates().doc('bins').set({ task: 'Bins', roomIds: [], subTasks: [], recurrence: { frequency: 'daily', interval: 1 }, rotation: ['sam', 'owner'], rotationStart: '2026-11-28' });
    await runHouseholdReminders(adminDb as never, HOUSE, NOW, ts);
    const outcome = await pauseChoresAs(adminDb, HOUSE, { uid: 'sam' }, { memberUid: 'sam', from: '2026-11-28', to: '2026-12-01' }, NOW);
    assert.equal(outcome.status, 'paused');
    const days = await openDays('bins');
    // Sam's turns (Nov 28 and 30) are gone; the owner's (Nov 29 and Dec 1) stay.
    assert.equal(days.includes('2026-11-28') || days.includes('2026-11-30'), false);
    assert.ok(days.includes('2026-11-29') && days.includes('2026-12-01'));
    const skipped = (await templates().doc('bins').get()).get('skippedOccurrences') as string[];
    assert.deepEqual(skipped.map(key => key.slice(-10)).sort(), ['2026-11-28', '2026-11-30']);
  });
});
