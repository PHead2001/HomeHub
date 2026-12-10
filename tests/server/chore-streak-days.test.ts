import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { runHouseholdReminders } from '../../functions/src/reminders';
import { STREAK_DAYS_DOC_ID, completedBefore, lastDoneBefore, readStreakDaysDoc } from '../../functions/src/shared/streak-days';
import { computeChoreStats } from '../../src/lib/chores/stats';
import type { ChoreRecord } from '../../src/lib/chores/dates';

// PF-5: upkeep maintains stats/streak-days, the closed days the dashboard's streaks, golden
// roof and "last done" read instead of every retained completion.
const HOUSE = 'streak-days-house';
const ZONE = 'America/Chicago';
const ts = (d: Date) => Timestamp.fromDate(d) as never;
const run = (iso: string) => runHouseholdReminders(adminDb as never, HOUSE, new Date(iso), ts);
const house = () => adminDb.collection('households').doc(HOUSE);
const summary = () => house().collection('stats').doc(STREAK_DAYS_DOC_ID);
const done = (id: string, uid: string, day: string, extra: Record<string, unknown> = {}) => house().collection('chores').doc(id).set({
  task: id, assignedToUid: uid, dueDate: day, originalDueDate: day, isCompleted: true,
  completedAt: `${day}T18:00:00.000Z`, completedByUid: uid, completedByName: uid === 'kid' ? 'Kid' : 'Mom', templateId: 'lib', sourceType: 'template', ...extra,
});
const members = [{ email: 'mom@example.test', uid: 'mom', name: 'Mom', role: 'owner' }, { email: 'kid@example.test', uid: 'kid', name: 'Kid', role: 'child' }];

beforeEach(async () => {
  await adminDb.recursiveDelete(house());
  await house().set({ name: 'Streaks', ownerUid: 'mom', timeZone: ZONE, memberEmails: [] });
  await house().collection('members').doc('mom').set({ uid: 'mom', role: 'owner', status: 'active', displayName: 'Mom' });
  await house().collection('members').doc('kid').set({ uid: 'kid', role: 'child', status: 'active', displayName: 'Kid' });
  for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) await done(`k-${day}`, 'kid', day);
  await done('m-2026-11-03', 'mom', '2026-11-03', { templateId: 'bins' });
});

after(async () => {
  await adminDb.recursiveDelete(house());
});

describe('stats/streak-days', () => {
  test('holds the closed days, the completion total and each chore\'s last completion, and gives the full read\'s streaks', async () => {
    await run('2026-11-05T15:00:00Z');
    const doc = readStreakDaysDoc((await summary().get()).data());
    assert.ok(doc);
    assert.equal(doc.through, '2026-11-04');
    assert.equal(completedBefore(doc, '2026-11-05'), 5);
    assert.deepEqual(doc.household.get('2026-11-03'), { total: 2, done: 2 });
    assert.equal(lastDoneBefore(doc, '2026-11-05').get('lib')?.completedByUid, 'kid');
    assert.equal(lastDoneBefore(doc, '2026-11-05').get('lib')?.at, Date.parse('2026-11-04T18:00:00.000Z'));
    assert.equal(lastDoneBefore(doc, '2026-11-04').get('lib')?.at, Date.parse('2026-11-03T18:00:00.000Z'));
    assert.doesNotMatch(JSON.stringify((await summary().get()).data()), /@/, 'no email');
    const chores = (await house().collection('chores').get()).docs.map((d) => ({ id: d.id, ...d.data() }) as unknown as ChoreRecord);
    const now = new Date('2026-11-05T15:00:00Z');
    const options = { today: '2026-11-05', timeZone: ZONE, missed: [] };
    const full = computeChoreStats(chores, members, now, options);
    // Every chore here is inside the live window, so the window's own chores count them.
    const bounded = computeChoreStats(chores, members, now, { ...options, closed: doc });
    assert.deepEqual(bounded.members.map((m) => [m.uid, m.streak]), full.members.map((m) => [m.uid, m.streak]));
    assert.equal(full.members.find((m) => m.uid === 'kid')!.streak, 4);
    // Nine days on, those days are before the window: the document alone carries them.
    await run('2026-11-14T15:00:00Z');
    const later = readStreakDaysDoc((await summary().get()).data())!;
    const laterNow = new Date('2026-11-14T15:00:00Z');
    const laterOptions = { today: '2026-11-14', timeZone: ZONE, missed: [] };
    const laterFull = computeChoreStats(chores, members, laterNow, laterOptions);
    const laterBounded = computeChoreStats([], members, laterNow, { ...laterOptions, closed: later });
    assert.deepEqual(laterBounded.members.map((m) => [m.uid, m.streak]), laterFull.members.map((m) => [m.uid, m.streak]));
    assert.equal(laterBounded.members.find((m) => m.uid === 'kid')!.streak, 4);
  });

  test('is rewritten only when something changed, and never for a household being deleted', async () => {
    await run('2026-11-05T15:00:00Z');
    const first = (await summary().get()).data()!;
    await run('2026-11-05T16:00:00Z');
    assert.deepEqual((await summary().get()).data()!.updatedAt, first.updatedAt, 'unchanged: kept');
    await house().collection('chores').doc('k-2026-11-02').update({ isCompleted: false, completedAt: null, completedByUid: null });
    await run('2026-11-05T17:00:00Z');
    const reopened = readStreakDaysDoc((await summary().get()).data())!;
    assert.deepEqual(reopened.members.get('kid')?.get('2026-11-02'), { total: 1, done: 0 });
    assert.equal(completedBefore(reopened, '2026-11-05'), 4);
    await summary().delete();
    await house().update({ deletingAt: Timestamp.now() });
    await run('2026-11-05T18:00:00Z');
    assert.equal((await summary().get()).exists, false);
  });
});
