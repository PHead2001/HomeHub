import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { MemberContactsUnavailable, readMemberContacts, runHouseholdReminders } from '../../functions/src/reminders';
import { contactEmailOf } from '../../functions/src/shared/member-contact';
import { parseNotificationDoc } from '../../src/lib/notifications';
import { activeBellNotifications } from '../../src/lib/dashboard/notification-display';
import { choreStatsAssigneeKey, choreStatsMemberKey, deterministicNotificationId, occurrenceChoreId, recurringChoreId } from '../../functions/src/shared/ids';
import { readHouseholdPeople, scrubChoreCollection, settleHouseholdFormerPeople } from '../../scripts/ops/member-privacy-household.mjs';

// The hourly Cloud Function's per-household step, against the Firestore emulator.
const HOUSE = 'upkeep-house';
const ts = (d: Date) => Timestamp.fromDate(d) as never;
const run = (now: Date) => runHouseholdReminders(adminDb as never, HOUSE, now, ts);
const house = () => adminDb.collection('households').doc(HOUSE);

// The real database, except that listing one of this household's subcollections
// returns a stale result: the view of a run that read before someone else committed.
const bind = <T extends object>(target: T, override: (key: PropertyKey) => unknown) =>
  new Proxy(target, {
    get(obj, key) {
      const replaced = override(key);
      if (replaced !== undefined) return replaced;
      const value = Reflect.get(obj, key, obj);
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
const staleListingDb = (staleSub: string, listing: unknown) => bind(adminDb, key => key === 'collection'
  ? (name: string) => bind(adminDb.collection(name), k => k === 'doc'
    ? (id: string) => bind(adminDb.collection(name).doc(id), d => d === 'collection'
      ? (sub: string) => sub === staleSub
        ? bind(adminDb.collection(name).doc(id).collection(sub), c => c === 'get' ? async () => listing : undefined)
        : adminDb.collection(name).doc(id).collection(sub)
      : undefined)
    : undefined)
  : undefined);
const staleChoresDb = () => staleListingDb('chores', { docs: [] });
// The real database, except that the household reference's Firestore fails getAll,
// the call only the members' contact read makes.
const failingContactsDb = bind(adminDb, key => key === 'collection'
  ? (name: string) => bind(adminDb.collection(name), k => k === 'doc'
    ? (id: string) => bind(adminDb.collection(name).doc(id), d => d === 'firestore'
      ? bind(adminDb, f => f === 'getAll' ? async () => { throw new Error('unavailable'); } : undefined)
      : undefined)
    : undefined)
  : undefined);

beforeEach(async () => {
  await adminDb.recursiveDelete(house());
  await house().set({ name: 'Upkeep', ownerUid: 'o1', timeZone: 'America/Chicago', memberEmails: [] });
  // As the server writes members: no email on the record, the email in the contact document.
  await house().collection('members').doc('o1').set({ uid: 'o1', role: 'owner', status: 'active', displayName: 'Owner' });
  await house().collection('members').doc('o1').collection('private').doc('contact').set({ email: 'owner@example.test', updatedAt: 'x' });
  await house().collection('members').doc('p1').set({ uid: 'p1', role: 'newuser', status: 'pending' });
  await house().collection('members').doc('p1').collection('private').doc('contact').set({ email: 'pending@example.test', updatedAt: 'x' });
  await adminDb.collection('users').doc('owner@example.test').set({ email: 'owner@example.test', choreSettings: { reminderEnabled: true, reminderTime: '17:00' } });
  await house().collection('chore-templates').doc('trash').set({
    task: 'Trash', assignedToEmail: 'owner@example.test', roomIds: [],
    recurrence: { frequency: 'weekly', weeklyOptions: { daysOfWeek: [4] }, assignedToEmail: 'owner@example.test' },
  });
  await house().collection('chore-templates').doc('ghost').set({
    task: 'Ghost', assignedToEmail: 'pending@example.test',
    recurrence: { frequency: 'daily', assignedToEmail: 'pending@example.test' },
  });
  await house().collection('home-assets').doc('hvac').set({ name: 'Main HVAC', schedules: [{ id: 's1', scheduleName: 'Replace filter', nextDueDate: '2026-10-01' }] });
});

after(async () => {
  await adminDb.recursiveDelete(house());
  await adminDb.collection('users').doc('owner@example.test').delete();
});

describe('household upkeep', () => {
  test('generates recurring chores for approved members only, idempotently', async () => {
    const now = new Date('2026-11-05T15:00:00Z'); // Thursday 9am Chicago
    const first = await run(now);
    assert.equal(first.generatedChores, 30);
    const chores = await house().collection('chores').get();
    assert.equal(chores.size, 30);
    assert.ok(chores.docs.every(d => d.data().task === 'Trash'), 'nothing generated for a pending member');
    const firstDue = chores.docs.map(d => d.data().originalDueDate).sort()[0];
    assert.equal(firstDue, '2026-11-05');
    assert.equal(chores.docs.find(d => d.data().originalDueDate === '2026-11-05')?.data().dueDate, '2026-11-05T06:00:00.000Z');

    const second = await run(now);
    assert.equal(second.generatedChores, 0);
    assert.equal((await house().collection('chores').get()).size, 30);
  });

  test('generated chores carry the assignee uid only, under ids that name no one', async () => {
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const chore = (await house().collection('chores').doc(occurrenceChoreId('trash', 'general', '2026-11-05')).get()).data();
    assert.equal(chore?.assignedToUid, 'o1');
    assert.equal(chore?.assignedToEmail, undefined, 'member privacy release C: no email on generated chores');
    assert.equal(chore?.assignedToDisplayName, 'Owner');
    assert.equal(chore?.occurrenceKey, 'trash|general|2026-11-05');
    const ids = (await house().collection('chores').get()).docs.map(d => d.id);
    assert.ok(ids.every(id => !id.includes('owner') && !id.includes('example')), 'member privacy release E: no id carries the email');
  });

  test('switching to email-free ids never generates a second copy of a day that already has its chore', async () => {
    // Chores generated before release E, under ids with the assignee's email or uid:
    // open with a stored key, open from before keys existed, completed and moved to
    // another day, and one keyed by uid.
    const legacy = (day: string, key: string) => recurringChoreId('trash', 'general', day, key);
    const base = { task: 'Trash', templateId: 'trash', roomIds: [], assignedToUid: 'o1', isCompleted: false };
    await house().collection('chores').doc(legacy('2026-11-05', 'owner@example.test')).set({ ...base, originalDueDate: '2026-11-05', occurrenceKey: 'trash|general|2026-11-05' });
    await house().collection('chores').doc(legacy('2026-11-12', 'owner@example.test')).set({ ...base, originalDueDate: '2026-11-12' });
    await house().collection('chores').doc(legacy('2026-11-19', 'owner@example.test')).set({
      ...base, originalDueDate: '2026-11-21', occurrenceKey: 'trash|general|2026-11-19', isCompleted: true, completedAt: '2026-11-04T12:00:00.000Z',
    });
    await house().collection('chores').doc(legacy('2026-11-26', 'o1')).set({ ...base, originalDueDate: '2026-11-26', occurrenceKey: 'trash|general|2026-11-26' });

    const result = await run(new Date('2026-11-05T15:00:00Z'));
    assert.equal(result.generatedChores, 26, 'the four days that have a chore are skipped');
    const chores = (await house().collection('chores').get()).docs;
    const keys = chores.map(d => d.data().occurrenceKey ?? 'trash|general|2026-11-12');
    assert.equal(new Set(keys).size, keys.length, 'no day twice, open or completed');
    for (const day of ['2026-11-05', '2026-11-12', '2026-11-19', '2026-11-26']) {
      assert.equal((await house().collection('chores').doc(occurrenceChoreId('trash', 'general', day)).get()).exists, false, day);
    }
    assert.equal((await house().collection('chores').doc(occurrenceChoreId('trash', 'general', '2026-12-03')).get()).exists, true);
    assert.equal((await run(new Date('2026-11-05T16:00:00Z'))).generatedChores, 0, 'idempotent');
  });

  test("reassigning a template keeps each day's id: a completed day stays done, open days come back for the new assignee", async () => {
    await house().collection('members').doc('m2').set({ uid: 'm2', role: 'member', status: 'active', displayName: 'Mo' });
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const today = house().collection('chores').doc(occurrenceChoreId('trash', 'general', '2026-11-05'));
    await today.update({ isCompleted: true, completedAt: '2026-11-05T15:30:00.000Z', completedByUid: 'o1' });
    // Reassign the way the app does: the template changes and its open chores go.
    const open = await house().collection('chores').where('templateId', '==', 'trash').where('isCompleted', '==', false).get();
    await Promise.all(open.docs.map(d => d.ref.delete()));
    await house().collection('chore-templates').doc('trash').set({
      task: 'Trash', assignedToUid: 'm2', roomIds: [], recurrence: { frequency: 'weekly', weeklyOptions: { daysOfWeek: [4] } },
    });
    assert.equal((await run(now)).generatedChores, 29);
    const chores = (await house().collection('chores').get()).docs;
    assert.equal(chores.length, 30);
    assert.equal((await today.get()).data()?.assignedToUid, 'o1', 'the completed day is not regenerated');
    const next = (await house().collection('chores').doc(occurrenceChoreId('trash', 'general', '2026-11-12')).get()).data();
    assert.equal(next?.assignedToUid, 'm2');
    assert.equal(next?.assignedToDisplayName, 'Mo');
  });

  test('a schedule edit after the switch adds new days only, beside chores generated under older ids', async () => {
    await house().collection('chores').doc(recurringChoreId('trash', 'general', '2026-11-05', 'owner@example.test')).set({
      task: 'Trash', templateId: 'trash', roomIds: [], assignedToUid: 'o1', isCompleted: true, completedAt: '2026-11-05T14:00:00.000Z',
      originalDueDate: '2026-11-05', occurrenceKey: 'trash|general|2026-11-05',
    });
    await house().collection('chore-templates').doc('trash').set({
      task: 'Trash', assignedToUid: 'o1', roomIds: [], recurrence: { frequency: 'daily' },
    });
    assert.equal((await run(new Date('2026-11-05T15:00:00Z'))).generatedChores, 29);
    const days = (await house().collection('chores').get()).docs.map(d => d.data().originalDueDate);
    assert.equal(new Set(days).size, 30, 'thirty days, each once');
  });

  test('a skipped day is never generated again; other days still are (CH-3)', async () => {
    const now = new Date('2026-11-05T15:00:00Z'); // Thursday 9am Chicago
    await run(now);
    const trash = (day: string) => house().collection('chores').doc(occurrenceChoreId('trash', 'general', day));
    assert.ok((await trash('2026-11-12').get()).exists);
    // As the Chores page deletes one day: the chore goes, its key is recorded.
    await trash('2026-11-12').delete();
    await house().collection('chore-templates').doc('trash').update({ skippedOccurrences: ['trash|general|2026-11-12'] });
    await trash('2026-11-19').delete(); // deleted without a skip (an older client): it comes back
    await run(now);
    assert.equal((await trash('2026-11-12').get()).exists, false);
    assert.ok((await trash('2026-11-19').get()).exists);
  });

  test('a missed day of a repeat leaves To Do after a week and is recorded as missed; one-time chores stay (CH-7)', async () => {
    const base = { task: 'Trash', templateId: 'trash', roomIds: [], assignedToUid: 'o1', assignedToDisplayName: 'Owner', isCompleted: false };
    const day = (d: string) => occurrenceChoreId('trash', 'general', d);
    await house().collection('chores').doc(day('2026-10-22')).set({ ...base, originalDueDate: '2026-10-22', occurrenceKey: 'trash|general|2026-10-22' });
    await house().collection('chores').doc(day('2026-10-29')).set({ ...base, originalDueDate: '2026-10-29', occurrenceKey: 'trash|general|2026-10-29' });
    await house().collection('chores').doc('one-time').set({ ...base, sourceType: 'temporary', originalDueDate: '2026-10-01' });
    // Next Thursday's trash, moved early to Oct 20 and never done: it expires, and its own
    // day (Nov 12) must not come back.
    await house().collection('chores').doc(day('2026-11-12')).set({ ...base, originalDueDate: '2026-10-20', occurrenceKey: 'trash|general|2026-11-12' });
    // Moved from Oct 15 to Nov 3: it keeps its key, but it is due Nov 3.
    await house().collection('chores').doc(day('2026-10-15')).set({ ...base, originalDueDate: '2026-11-03', occurrenceKey: 'trash|general|2026-10-15' });
    const now = new Date('2026-11-05T15:00:00Z'); // Thursday Nov 5 in Chicago
    const result = await run(now);
    assert.equal(result.expiredChores, 2, 'Oct 22 and the chore moved to Oct 20 are more than a week old; Oct 29 is exactly a week');
    assert.equal((await house().collection('chores').doc(day('2026-11-12')).get()).exists, false, 'the moved chore is not regenerated on its own day');
    assert.deepEqual((await house().collection('chore-templates').doc('trash').get()).data()?.skippedOccurrences, ['trash|general|2026-11-12']);
    assert.equal((await house().collection('chores').doc(day('2026-10-22')).get()).exists, false);
    assert.ok((await house().collection('chores').doc(day('2026-10-29')).get()).exists);
    assert.ok((await house().collection('chores').doc('one-time').get()).exists, 'one-time chores never expire');
    assert.ok((await house().collection('chores').doc(day('2026-10-15')).get()).exists, 'a moved chore expires from its new day');
    const missed = (await house().collection('stats').doc('missed-recent').get()).data();
    assert.deepEqual(missed?.entries, [
      { key: 'trash|general|2026-10-22', day: '2026-10-22', task: 'Trash', assignedToUid: 'o1', assignedToDisplayName: 'Owner' },
      { key: 'trash|general|2026-11-12', day: '2026-10-20', task: 'Trash', assignedToUid: 'o1', assignedToDisplayName: 'Owner' },
    ]);
    assert.equal((await run(now)).expiredChores, 0, 'idempotent');
    assert.equal((await house().collection('chores').doc(day('2026-10-22')).get()).exists, false, 'a past day is never regenerated');
  });

  test('a template assigned by uid only (email no longer known to its writer) still generates', async () => {
    await house().collection('chore-templates').doc('trash').delete();
    await house().collection('chore-templates').doc('mop').set({
      task: 'Mop', assignedToUid: 'o1', assignedToEmail: '', roomIds: ['kitchen'],
      recurrence: { frequency: 'daily', assignedToEmail: '' },
    });
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const chore = (await house().collection('chores').doc(occurrenceChoreId('mop', 'kitchen', '2026-11-05')).get()).data();
    assert.equal(chore?.assignedToUid, 'o1');
    assert.equal(chore?.assignedToEmail, undefined);
    // A uid that is not an approved member gets nothing.
    await house().collection('chore-templates').doc('mop').update({ assignedToUid: 'p1' });
    await adminDb.recursiveDelete(house().collection('chores'));
    await run(now);
    assert.equal((await house().collection('chores').where('task', '==', 'Mop').get()).size, 0);
  });

  test('maintenance reminders are created once and refreshed while still overdue', async () => {
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const notes = await house().collection('notifications').where('category', '==', 'maintenance').get();
    assert.equal(notes.size, 1);
    assert.equal(notes.docs[0].data().message, 'Replace filter for Main HVAC is overdue.');
    assert.deepEqual(notes.docs[0].data().audience, ['*'], 'household-wide');
    assert.equal((await run(now)).createdNotifications, 0);

    const eightDaysLater = new Date(now.getTime() + 8 * 86400000);
    const later = await run(eightDaysLater);
    assert.equal(later.refreshedNotifications, 1, 'an expired but still-overdue reminder stays visible');
    const refreshed = await house().collection('notifications').where('category', '==', 'maintenance').get();
    assert.equal(refreshed.size, 1);
    // Clients list the last 7 days by createdAt, so the refresh must move it.
    assert.equal(refreshed.docs[0].data().createdAt.toDate().toISOString(), eightDaysLater.toISOString());
    assert.deepEqual(refreshed.docs[0].data().audience, ['*'], 'a refresh keeps the audience');
  });

  test('refreshing or reopening a reminder written before audience existed adds it', async () => {
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const ref = (await house().collection('notifications').where('category', '==', 'maintenance').get()).docs[0].ref;
    const legacy = { ...(await ref.get()).data()! };
    delete legacy.audience;
    await ref.set(legacy);
    assert.equal((await ref.get()).data()!.audience, undefined);
    assert.equal((await run(new Date(now.getTime() + 5.5 * 86400000))).refreshedNotifications, 1);
    assert.deepEqual((await ref.get()).data()!.audience, ['*'], 'added on refresh');

    await ref.set({ ...legacy, resolvedAt: new Date('2026-11-05T15:30:00Z'), resolvedBy: { uid: 'o1' } });
    assert.equal((await run(new Date('2026-11-05T16:00:00Z'))).reopenedNotifications, 1);
    assert.deepEqual((await ref.get()).data()!.audience, ['*'], 'added on reopen');
  });

  test('chore reminders are addressed to their member', async () => {
    await run(new Date('2026-11-05T23:30:00Z')); // 5:30pm Chicago, after the 5pm reminder
    const reminders = await house().collection('notifications').where('sourceType', '==', 'chore-reminder').get();
    assert.ok(reminders.size > 0);
    for (const reminder of reminders.docs) {
      assert.equal(reminder.data().targetUserUid, 'o1');
      assert.deepEqual(reminder.data().audience, ['o1']);
    }
  });

  test('chore reminders follow the household time zone, not the profile zone a device left (PR-5, D-6)', async () => {
    // A travelling phone once wrote Tokyo; at 5:30pm Chicago it is 8:30am in Tokyo.
    await adminDb.collection('users').doc('owner@example.test').set({ timeZone: 'Asia/Tokyo' }, { merge: true });
    await run(new Date('2026-11-05T23:30:00Z'));
    const reminders = await house().collection('notifications').where('sourceType', '==', 'chore-reminder').get();
    assert.deepEqual(reminders.docs.map(d => d.id), ['o1-reminder-2026-11-05']);
  });

  test('a maintenance reminder resolved while its schedule is still actionable is reopened', async () => {
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const ref = (await house().collection('notifications').where('category', '==', 'maintenance').get()).docs[0].ref;
    // The app resolved it, but the schedule never advanced (for example the write failed).
    await ref.update({ resolvedAt: new Date('2026-11-05T15:30:00Z'), resolvedBy: { uid: 'o1' } });
    const later = await run(new Date('2026-11-05T16:00:00Z'));
    assert.equal(later.reopenedNotifications, 1);
    assert.equal(later.createdNotifications, 0);
    assert.equal((await ref.get()).data()!.resolvedAt, null);
  });

  test('a maintenance reminder that is no longer actionable is resolved (M1: the durable cleanup retry)', async () => {
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const overdue = (await house().collection('notifications').where('category', '==', 'maintenance').get()).docs[0].ref;
    // A completion the app could not clean up after: the schedule moved on.
    await house().collection('home-assets').doc('hvac').update({ schedules: [{ id: 's1', scheduleName: 'Replace filter', nextDueDate: '2027-02-01' }] });
    // A reminder of a record deleted meanwhile, and one with no stateKey (left alone).
    const orphan = house().collection('notifications').doc('orphan');
    await orphan.set({ householdId: HOUSE, category: 'maintenance', title: 'x', message: 'x', sourceType: 'maintenance_vehicle_service', sourceId: 'gone:oil', stateKey: 'overdue|2026-10-01', audience: ['*'], readBy: {}, dismissedBy: {} });
    const noState = house().collection('notifications').doc('no-state');
    await noState.set({ householdId: HOUSE, category: 'maintenance', title: 'x', message: 'x', sourceType: 'maintenance_asset_schedule', sourceId: 'hvac:s1', audience: ['*'], readBy: {}, dismissedBy: {} });
    const later = await run(new Date('2026-11-05T16:00:00Z'));
    assert.equal(later.resolvedNotifications >= 2, true);
    assert.ok((await overdue.get()).get('resolvedAt'), 'the completed cycle is resolved');
    assert.ok((await orphan.get()).get('resolvedAt'), 'the deleted record is resolved');
    assert.equal((await noState.get()).get('resolvedAt'), undefined);
    // Idempotent, and a still-actionable reminder is never resolved.
    await house().collection('home-assets').doc('hvac').update({ schedules: [{ id: 's1', scheduleName: 'Replace filter', nextDueDate: '2026-11-01' }] });
    await run(new Date('2026-11-05T17:00:00Z'));
    const open = (await house().collection('notifications').where('sourceId', '==', 'hvac:s1').get()).docs
      .filter(doc => doc.get('stateKey') === 'overdue|2026-11-01');
    assert.equal(open.length, 1);
    assert.equal(open[0].get('resolvedAt'), undefined);
  });

  test('a still-overdue reminder is refreshed before TTL could delete it, keeping its state', async () => {
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const ref = (await house().collection('notifications').where('category', '==', 'maintenance').get()).docs[0].ref;
    await ref.update({ 'dismissedBy.o1': true, 'readBy.o1': true });
    // Five days in: not expired yet (expiry is day 7) but within the 2-day margin.
    assert.equal((await run(new Date(now.getTime() + 4 * 86400000))).refreshedNotifications, 0, 'not refreshed early');
    const fiveDays = new Date(now.getTime() + 5.5 * 86400000);
    assert.equal((await run(fiveDays)).refreshedNotifications, 1, 'refreshed before expiry');
    const data = (await ref.get()).data()!;
    assert.ok(data.expiresAt.toDate() > new Date(fiveDays.getTime() + 6 * 86400000), 'expiry pushed out');
    assert.equal(data.dismissedBy.o1, true, 'dismissal kept');
    assert.equal(data.readBy.o1, true, 'read state kept');
  });

  test('the reminder email comes from the contact document; a legacy record email is ignored', async () => {
    await house().collection('members').doc('o1').update({ email: 'stale@example.test' });
    await run(new Date('2026-11-05T23:30:00Z'));
    const reminders = await house().collection('notifications').where('sourceType', '==', 'chore-reminder').get();
    assert.deepEqual(reminders.docs.map(d => d.id), ['o1-reminder-2026-11-05']);
  });

  test('without a contact document there is no email, even if the record still has one', async () => {
    await house().collection('members').doc('o1').update({ email: 'owner@example.test' });
    await house().collection('members').doc('o1').collection('private').doc('contact').delete();
    await run(new Date('2026-11-05T23:30:00Z'));
    const reminders = await house().collection('notifications').where('sourceType', '==', 'chore-reminder').get();
    assert.equal(reminders.size, 0);
  });

  test('chore reminders respect the member’s reminder time and never duplicate', async () => {
    await run(new Date('2026-11-05T15:00:00Z')); // 9am: before the 5pm reminder
    const morning = await house().collection('notifications').where('sourceType', '==', 'chore-reminder').get();
    assert.equal(morning.size, 0);
    await run(new Date('2026-11-05T23:30:00Z')); // 5:30pm
    await run(new Date('2026-11-05T23:45:00Z'));
    const evening = await house().collection('notifications').where('sourceType', '==', 'chore-reminder').get();
    assert.deepEqual(evening.docs.map(d => d.id), ['o1-reminder-2026-11-05']);
    assert.equal(evening.docs[0].data().targetUserUid, 'o1');
  });

  test('a run after the reminder time includes the chores it just generated', async () => {
    // First run ever, at 5:30pm Thursday: the Thursday trash chore does not exist yet.
    await run(new Date('2026-11-05T23:30:00Z'));
    const reminder = await house().collection('notifications').doc('o1-reminder-2026-11-05').get();
    assert.equal(reminder.exists, true, 'reminder sent in the same run that generated the chore');
    assert.equal(reminder.data()?.message, '1 chore due today.');
  });

  test('a run with a stale view never resets a chore completed in the meantime', async () => {
    const now = new Date('2026-11-05T15:00:00Z');
    await run(now);
    const thursday = (await house().collection('chores').where('originalDueDate', '==', '2026-11-05').get()).docs[0];
    await thursday.ref.update({ isCompleted: true, completedAt: '2026-11-05T15:05:00.000Z' });
    // A second, overlapping run that read the chores before the first one committed.
    const result = await runHouseholdReminders(staleChoresDb() as never, HOUSE, now, ts);
    assert.equal(result.generatedChores, 0, 'nothing re-created');
    const after = (await thursday.ref.get()).data();
    assert.equal(after?.isCompleted, true);
    assert.equal(after?.completedAt, '2026-11-05T15:05:00.000Z');
  });

  test('a run with a stale template never recreates a cancelled or edited recurrence', async () => {
    const now = new Date('2026-11-05T15:00:00Z');
    const trash = () => house().collection('chores').where('templateId', '==', 'trash').get();
    // Cancelled after the run read the templates.
    let stale = await house().collection('chore-templates').get();
    await house().collection('chore-templates').doc('trash').delete();
    let result = await runHouseholdReminders(staleListingDb('chore-templates', stale) as never, HOUSE, now, ts);
    assert.equal(result.generatedChores, 0);
    assert.equal((await trash()).size, 0, 'a cancelled recurrence is not repopulated');
    // Edited (reassigned) after the run read the templates.
    await house().collection('chore-templates').doc('trash').set({
      task: 'Trash', assignedToEmail: 'owner@example.test', roomIds: [],
      recurrence: { frequency: 'weekly', weeklyOptions: { daysOfWeek: [4] }, assignedToEmail: 'owner@example.test' },
    });
    stale = await house().collection('chore-templates').get();
    await house().collection('chore-templates').doc('trash').update({ task: 'Trash and recycling' });
    result = await runHouseholdReminders(staleListingDb('chore-templates', stale) as never, HOUSE, now, ts);
    assert.equal((await trash()).size, 0, 'nothing generated from the pre-edit template');
    // The next run sees the current template and generates from it.
    await run(now);
    const fresh = await trash();
    assert.equal(fresh.size, 30);
    assert.ok(fresh.docs.every(d => d.data().task === 'Trash and recycling'));
  });

  test('a household being deleted gets no upkeep writes', async () => {
    await house().update({ deletingAt: new Date() });
    const result = await run(new Date('2026-11-05T23:30:00Z'));
    assert.equal(result.generatedChores, 0);
    assert.equal((await house().collection('chores').get()).size, 0);
    assert.equal((await house().collection('notifications').get()).size, 0);
  });

  test('completed chores older than 90 days are removed; recent ones are kept', async () => {
    await house().collection('chores').doc('old').set({ task: 'Old', isCompleted: true, completedAt: '2026-07-01T12:00:00.000Z' });
    await house().collection('chores').doc('recent').set({ task: 'Recent', isCompleted: true, completedAt: '2026-10-30T12:00:00.000Z' });
    const result = await run(new Date('2026-11-05T15:00:00Z'));
    assert.equal(result.purgedChores, 1);
    assert.equal((await house().collection('chores').doc('old').get()).exists, false);
    assert.equal((await house().collection('chores').doc('recent').get()).exists, true);
  });

  test('a failed contact read defers purging chores credited by email; the next run credits them once', async () => {
    const chores = house().collection('chores');
    // Credited only through the owner's email (no uid, no recorded completer).
    await chores.doc('old-email').set({ task: 'Old', isCompleted: true, completedAt: '2026-07-01T12:00:00.000Z', assignedToEmail: 'owner@example.test' });
    // Credited by uid: purged even without emails.
    await chores.doc('old-uid').set({ task: 'Old uid', isCompleted: true, completedAt: '2026-07-02T12:00:00.000Z', assignedToUid: 'o1', completedByUid: 'o1', completedByName: 'Owner' });
    const owner = choreStatsMemberKey('o1');

    const failed = await runHouseholdReminders(failingContactsDb as never, HOUSE, new Date('2026-11-05T15:00:00Z'), ts);
    assert.equal(failed.purgedChores, 1);
    assert.equal((await chores.doc('old-email').get()).exists, true, 'left for a run that has the emails');
    let stats = (await house().collection('stats').doc('chores-2026').get()).data();
    assert.equal(stats?.completed, 1);
    assert.deepEqual(stats?.byAssignee, { [owner]: 1 });

    const next = await run(new Date('2026-11-05T16:00:00Z'));
    assert.equal(next.purgedChores, 1);
    assert.equal((await chores.doc('old-email').get()).exists, false);
    stats = (await house().collection('stats').doc('chores-2026').get()).data();
    assert.equal(stats?.completed, 2);
    assert.deepEqual(stats?.byAssignee, { [owner]: 2 });
    assert.equal((await run(new Date('2026-11-05T17:00:00Z'))).purgedChores, 0);
    assert.equal((await house().collection('stats').doc('chores-2026').get()).data()?.completed, 2);
  });

  test('the push trigger\'s contact read retries a failed read, and fails rather than report no recipients', async () => {
    // The household reference's Firestore fails getAll (the contact read) the next `failures` times.
    let failures = 1;
    const flakyHouse = bind(house(), d => d === 'firestore'
      ? bind(adminDb, f => f === 'getAll'
        ? async (...refs: Parameters<typeof adminDb.getAll>) => {
          if (failures > 0) { failures -= 1; throw new Error('unavailable'); }
          return adminDb.getAll(...refs);
        }
        : undefined)
      : undefined);
    const waits: number[] = [];
    const wait = async (ms: number) => { waits.push(ms); };
    const contacts = await readMemberContacts(flakyHouse as never, ['o1'], [5, 10], wait);
    assert.equal(contactEmailOf(contacts.get('o1')), 'owner@example.test', 'the second read succeeds: recipients found once');
    assert.deepEqual(waits, [5]);

    failures = 99;
    waits.length = 0;
    await assert.rejects(readMemberContacts(flakyHouse as never, ['o1'], [5, 10], wait),
      (error: unknown) => error instanceof MemberContactsUnavailable && error.attempts === 3);
    assert.deepEqual(waits, [5, 10], 'three reads in all, then it fails');
    assert.equal(failures, 96);
  });

  test('a failed contact read defers templates that still carry an email; uid-only ones still generate', async () => {
    // Bob and Anna are members. A legacy template was reassigned by email only to Anna by an
    // older build, so its uid is Bob's, stale; another template is assigned by uid only.
    for (const [uid, name] of [['b1', 'Bob'], ['a1', 'Anna']]) {
      await house().collection('members').doc(uid).set({ uid, role: 'member', status: 'active', displayName: name });
      await house().collection('members').doc(uid).collection('private').doc('contact').set({ email: `${name.toLowerCase()}@example.test`, updatedAt: 'x' });
    }
    await house().collection('chore-templates').doc('legacy').set({
      task: 'Dishes', assignedToUid: 'b1', assignedToEmail: 'anna@example.test', roomIds: [],
      recurrence: { frequency: 'daily', assignedToEmail: 'anna@example.test' },
    });
    await house().collection('chore-templates').doc('modern').set({ task: 'Sweep', assignedToUid: 'b1', roomIds: [], recurrence: { frequency: 'daily' } });
    const byTemplate = async (templateId: string) => (await house().collection('chores').where('templateId', '==', templateId).get()).docs.map(d => d.data());

    const failed = await runHouseholdReminders(failingContactsDb as never, HOUSE, new Date('2026-11-05T15:00:00Z'), ts);
    assert.equal((await byTemplate('legacy')).length, 0, 'nothing generated from a template whose email cannot be checked');
    assert.equal((await byTemplate('trash')).length, 0, 'the owner\'s email-keyed template waits too');
    const sweep = await byTemplate('modern');
    assert.ok(sweep.length > 0 && sweep.every(c => c.assignedToUid === 'b1'), 'a uid-only template generates as usual');
    assert.equal(failed.generatedChores, sweep.length);

    await run(new Date('2026-11-05T16:00:00Z'));
    const dishes = await byTemplate('legacy');
    assert.equal(dishes.length, sweep.length, 'every day generated once the emails are known');
    assert.ok(dishes.every(c => c.assignedToUid === 'a1' && c.assignedToDisplayName === 'Anna'), 'for the member the email names, never the stale uid');
    assert.ok(dishes.every(c => c.assignedToEmail === undefined));
    assert.ok((await byTemplate('trash')).every(c => c.assignedToUid === 'o1'));
  });

  test('a completion credited to someone who left waits for the scrub, then keeps its own score', async () => {
    const chores = house().collection('chores');
    // Lee has left: one chore names them only as assignee by email, another only as completer by email.
    await chores.doc('lee-assigned').set({ task: 'Old', isCompleted: true, completedAt: '2026-07-01T12:00:00.000Z', assignedToEmail: 'lee@example.test', assignedToDisplayName: 'Lee' });
    await chores.doc('lee-completed').set({ task: 'Older', isCompleted: true, completedAt: '2026-07-02T12:00:00.000Z', assignedToUid: 'o1', completedByEmail: 'LEE@example.test', completedByName: 'Lee' });
    const first = await run(new Date('2026-11-05T15:00:00Z'));
    assert.equal(first.purgedChores, 0, 'the email names nobody: purging now would drop the credit');
    assert.equal((await chores.get()).docs.filter(d => d.id.startsWith('lee-')).length, 2);

    // scripts/ops/scrub-member-emails.mjs's chore step: Lee's identity settled and stored, then the chores scrubbed.
    const people = await readHouseholdPeople(adminDb as never, house());
    const former = await settleHouseholdFormerPeople(adminDb as never, house(), people, { apply: true });
    const counts = { scanned: 0, clean: 0, kept: 0, scrub: 0, assignee: 0, completer: 0, former: 0, written: 0, changed: 0 };
    await scrubChoreCollection(adminDb as never, chores, { apply: true, uidByEmail: people.uidByEmail, formerKeyOf: former.identityOf, counts });
    assert.equal(counts.former, 2);
    const lee = former.identityOf('lee@example.test');
    assert.match(lee, /^former-[0-9a-f]{24}$/, 'no uid pairs with the email: an opaque key');
    assert.equal((await chores.doc('lee-assigned').get()).data()?.assignedToUid, lee);
    assert.equal((await chores.doc('lee-completed').get()).data()?.completedByUid, lee);

    const next = await run(new Date('2026-11-05T16:00:00Z'));
    assert.equal(next.purgedChores, 2);
    const stats = (await house().collection('stats').doc('chores-2026').get()).data();
    assert.equal(stats?.completed, 2);
    assert.deepEqual(stats?.byAssignee, { [choreStatsMemberKey(lee)]: 2 }, 'one score for Lee, not the owner');
    assert.deepEqual(stats?.names, { [choreStatsMemberKey(lee)]: 'Lee' });
    assert.ok(!JSON.stringify(stats).includes('example'));
  });

  test("a purged chore is added to its year's stats exactly once, even when upkeep runs twice", async () => {
    const chores = house().collection('chores');
    // Sam has left: chores recorded by uid still count for that uid.
    await chores.doc('old-sam').set({ task: 'Old', isCompleted: true, completedAt: '2026-07-01T12:00:00.000Z', assignedToUid: 's1', assignedToDisplayName: 'Sam Member' });
    await chores.doc('old-sam-2').set({ task: 'Older', isCompleted: true, completedAt: '2026-06-01T12:00:00.000Z', assignedToUid: 's1', completedByUid: 's1', completedByName: 'Sam Member' });
    // Stats written before they were keyed by uid: the owner's legacy key is folded in.
    await house().collection('stats').doc('chores-2026').set({
      year: 2026, completed: 5, byAssignee: { [choreStatsAssigneeKey('Owner@example.test')]: 5 }, names: { [choreStatsAssigneeKey('owner@example.test')]: 'Owner' },
    });
    // Completed just after New Year in UTC, but still Dec 31 in the household's timezone (Chicago).
    await chores.doc('new-year').set({ task: 'Party', isCompleted: true, completedAt: '2026-01-01T03:00:00.000Z', assignedToEmail: 'owner@example.test' });
    await chores.doc('recent').set({ task: 'Recent', isCompleted: true, completedAt: '2026-10-30T12:00:00.000Z', assignedToEmail: 'owner@example.test' });
    // The server stamp is authoritative: completedAt says Dec 31 2025 (Chicago),
    // completedAtServer says Jan 1 2026 (Chicago), so it belongs to 2026.
    await chores.doc('stamped').set({
      task: 'Stamped', isCompleted: true, assignedToEmail: 'owner@example.test',
      completedAt: '2026-01-01T05:30:00.000Z', completedAtServer: Timestamp.fromDate(new Date('2026-01-01T07:00:00.000Z')),
    });
    // Keyed by uid; the owner's email-only chore is matched through their contact document.
    const key = choreStatsMemberKey('s1');
    const owner = choreStatsMemberKey('o1');

    const first = await run(new Date('2026-11-05T15:00:00Z'));
    assert.equal(first.purgedChores, 4);
    const stats2026 = (await house().collection('stats').doc('chores-2026').get()).data();
    assert.equal(stats2026?.year, 2026);
    assert.equal(stats2026?.completed, 8);
    assert.deepEqual(stats2026?.byAssignee, { [key]: 2, [owner]: 6 });
    assert.deepEqual(stats2026?.names, { [key]: 'Sam Member', [owner]: 'Owner' });
    assert.ok(!JSON.stringify(stats2026).includes('example'), 'nothing derived from an email is left');
    const stats2025 = (await house().collection('stats').doc('chores-2025').get()).data();
    assert.equal(stats2025?.completed, 1);

    // Nothing left to purge: a second run counts nothing again.
    const second = await run(new Date('2026-11-05T16:00:00Z'));
    assert.equal(second.purgedChores, 0);
    assert.equal((await house().collection('stats').doc('chores-2026').get()).data()?.completed, 8);
    assert.equal((await house().collection('chores').doc('recent').get()).exists, true);
  });

  test('a uid-only completion of someone who has left is purged under their uid key, not dropped', async () => {
    const chores = house().collection('chores');
    // Gil (uid g1) left: their membership and contact documents are gone. One completion was
    // recorded without a completer (an older client), one with Gil as completer by uid only.
    await chores.doc('gil-assigned').set({ task: 'Old', isCompleted: true, completedAt: '2026-07-01T12:00:00.000Z', assignedToUid: 'g1', assignedToDisplayName: 'Gil' });
    await chores.doc('gil-completed').set({ task: 'Older', isCompleted: true, completedAt: '2026-07-02T12:00:00.000Z', assignedToUid: 'o1', completedByUid: 'g1', completedByName: 'Gil' });
    const result = await run(new Date('2026-11-05T15:00:00Z'));
    assert.equal(result.purgedChores, 2);
    const stats = (await house().collection('stats').doc('chores-2026').get()).data();
    assert.equal(stats?.completed, 2);
    assert.deepEqual(stats?.byAssignee, { [choreStatsMemberKey('g1')]: 2 }, 'both kept for Gil, none for the owner');
    assert.deepEqual(stats?.names, { [choreStatsMemberKey('g1')]: 'Gil' });
  });

  describe('pet medication reminders', () => {
    // Household time zone is America/Chicago (UTC-5 in November 2026).
    const meds = () => house().collection('notifications').where('sourceType', '==', 'pet_medication').get();
    const logs = () => house().collection('pets').doc('maple').collection('medication-logs');
    beforeEach(async () => {
      await house().collection('pets').doc('maple').set({ name: 'Maple', type: 'Dog', photoUrl: 'https://placehold.co/300x300.png' });
      await logs().doc('d1').set({ date: '2026-10-07T14:00:00.000Z', medication: 'Flea prevention', dosage: '1 chew', notes: '', nextDueDate: '2026-11-06' });
    });

    test('nothing the day before; one reminder on the due day, idempotently', async () => {
      // 11:30pm Nov 5 in Chicago (05:30 UTC Nov 6): still the day before.
      await run(new Date('2026-11-06T05:30:00Z'));
      assert.equal((await meds()).size, 0);

      // 12:30am Nov 6 in Chicago.
      const dueDay = new Date('2026-11-06T06:30:00Z');
      const first = await run(dueDay);
      const notes = await meds();
      assert.equal(notes.size, 1);
      const note = notes.docs[0].data();
      assert.equal(note.category, 'pets');
      assert.equal(note.title, "Maple's Flea prevention is due today");
      assert.equal(note.sourceId, 'maple:flea prevention');
      assert.equal(note.stateKey, 'due|2026-11-06');
      assert.equal(note.deepLink, '/pets/maple?tab=medication');
      assert.equal(note.targetUserUid, undefined, 'household-wide, like maintenance');
      assert.equal(notes.docs[0].id, deterministicNotificationId('pet_medication', 'maple:flea prevention', 'due|2026-11-06'));
      assert.ok(first.createdNotifications >= 1);

      await run(new Date('2026-11-06T18:00:00Z'));
      assert.equal((await meds()).size, 1, 'a re-run creates nothing new');
    });

    test('an overdue countdown gets its own overdue reminder once', async () => {
      await run(new Date('2026-11-08T15:00:00Z'));
      await run(new Date('2026-11-08T16:00:00Z'));
      const notes = await meds();
      assert.equal(notes.size, 1);
      assert.equal(notes.docs[0].data().title, "Maple's Flea prevention is overdue");
      assert.equal(notes.docs[0].data().stateKey, 'overdue|2026-11-06');
    });

    test('a newer dose resolves the reminder, with or without a next due date', async () => {
      await run(new Date('2026-11-06T15:00:00Z'));
      await logs().doc('d2').set({ date: '2026-11-06T16:00:00.000Z', medication: ' flea PREVENTION ', dosage: '1 chew', notes: '' });
      const after = await run(new Date('2026-11-06T17:00:00Z'));
      assert.equal(after.resolvedNotifications, 1);
      const notes = await meds();
      assert.equal(notes.size, 1);
      assert.ok(notes.docs[0].data().resolvedAt, 'resolved');
      // Already resolved: nothing more to do, and no countdown means no new reminder.
      const again = await run(new Date('2026-11-07T17:00:00Z'));
      assert.equal(again.resolvedNotifications, 0);
      assert.equal((await meds()).size, 1);
    });

    test('deleting the dose that resolved a reminder reopens it, without a new document', async () => {
      await run(new Date('2026-11-08T15:00:00Z'));
      const [note] = (await meds()).docs;
      assert.equal(note.data().stateKey, 'overdue|2026-11-06');
      // A dose logged by mistake resolves the overdue reminder...
      await logs().doc('oops').set({ date: '2026-11-08T15:30:00.000Z', medication: 'Flea prevention', dosage: '1 chew', notes: '', nextDueDate: '2026-12-08' });
      assert.equal((await run(new Date('2026-11-08T16:00:00Z'))).resolvedNotifications, 1);
      assert.ok((await note.ref.get()).data()!.resolvedAt);
      await note.ref.update({ 'dismissedBy.o1': true });
      // ...and deleting it makes the countdown pending again: the same reminder comes back.
      await logs().doc('oops').delete();
      const later = new Date('2026-11-09T15:00:00Z');
      const reopened = await run(later);
      assert.equal(reopened.reopenedNotifications, 1);
      assert.equal(reopened.createdNotifications, 0, 'same identity, no new document (and no new push)');
      const notes = await meds();
      assert.equal(notes.size, 1);
      const data = notes.docs[0].data();
      assert.equal(data.resolvedAt, null);
      assert.equal(data.resolvedBy, null);
      assert.equal(data.title, "Maple's Flea prevention is overdue");
      assert.equal(data.createdAt.toDate().toISOString(), later.toISOString(), 'listed again in the 7-day window');
      assert.ok(data.expiresAt.toDate() > new Date(later.getTime() + 6 * 86400000), 'expiry pushed out');
      // NO-11: actionable again, so new again for everyone, its age counted from now.
      assert.deepEqual(data.dismissedBy, {}, 'shown again to a member who dismissed it');
      assert.equal(data.firstCreatedAt.toDate().toISOString(), later.toISOString());
      // Visible again in the app's bell list.
      const parsed = parseNotificationDoc(notes.docs[0] as never);
      assert.equal(activeBellNotifications([parsed], { uid: 'm2', email: 'm2@example.test' }, later).length, 1);
      // Stable afterwards.
      const again = await run(new Date('2026-11-09T16:00:00Z'));
      assert.equal(again.reopenedNotifications, 0);
      assert.equal(again.resolvedNotifications, 0);
    });

    test('a run with stale medication entries never resolves a still-pending reminder', async () => {
      await run(new Date('2026-11-08T15:00:00Z'));
      const [note] = (await meds()).docs;
      assert.ok(!note.data().resolvedAt);
      // This run read the pet's entries while a mistaken dose existed (since
      // deleted, and another run may have reopened the reminder meanwhile).
      const staleLogs = [
        { date: '2026-10-07T14:00:00.000Z', medication: 'Flea prevention', nextDueDate: '2026-11-06' },
        { date: '2026-11-08T15:30:00.000Z', medication: 'Flea prevention', nextDueDate: '2026-12-08' },
      ];
      const stalePets = { docs: [{
        id: 'maple',
        get: (field: string) => (field === 'name' ? 'Maple' : undefined),
        ref: { collection: () => ({ get: async () => ({ docs: staleLogs.map(data => ({ data: () => data })) }) }) },
      }] };
      const stale = await runHouseholdReminders(staleListingDb('pets', stalePets) as never, HOUSE, new Date('2026-11-08T16:00:00Z'), ts);
      assert.equal(stale.resolvedNotifications, 0, 'revalidated against the real entries in the transaction');
      assert.ok(!(await note.ref.get()).data()!.resolvedAt, 'still open');
    });

    test('a resolved countdown leaves the next one free to remind', async () => {
      await run(new Date('2026-11-06T15:00:00Z'));
      await logs().doc('d2').set({ date: '2026-11-06T16:00:00.000Z', medication: 'Flea prevention', dosage: '1 chew', notes: '', nextDueDate: '2026-12-06' });
      await run(new Date('2026-11-06T17:00:00Z'));
      assert.equal((await meds()).docs.filter(d => !d.data().resolvedAt).length, 0);
      await run(new Date('2026-12-06T15:00:00Z'));
      const open = (await meds()).docs.filter(d => !d.data().resolvedAt);
      assert.equal(open.length, 1);
      assert.equal(open[0].data().stateKey, 'due|2026-12-06');
    });
  });

  describe('pet medication courses (P3)', () => {
    // America/Chicago is UTC-6 from Nov 1, 2026: 8:00 PM on Nov 6 is 02:00 UTC Nov 7.
    const meds = () => house().collection('notifications').where('sourceType', '==', 'pet_medication').get();
    const courses = () => house().collection('pets').doc('maple').collection('medication-courses');
    const logs = () => house().collection('pets').doc('maple').collection('medication-logs');
    const open = async () => (await meds()).docs.filter(d => !d.data().resolvedAt);
    // The owner's daily digest (reminder time 17:00) counts the doses due (NO-22): it is
    // resolved alongside the dose reminder when nothing is left.
    const digest = async (day: string) => (await house().collection('notifications').doc(`o1-reminder-${day}`).get()).data();
    const given = (logId: string, occurrence: string, occurrenceAt: string) => ({
      logId, occurrence, occurrenceAt: Timestamp.fromDate(new Date(occurrenceAt)), givenAt: Timestamp.fromDate(new Date(occurrenceAt)), byUid: 'o1', byName: 'Owner',
    });
    const giveDose = async (logId: string, occurrence: string, occurrenceAt: string) => {
      await logs().doc(logId).set({ courseId: 'apoquel', occurrence, occurrenceAt: Timestamp.fromDate(new Date(occurrenceAt)), date: Timestamp.fromDate(new Date(occurrenceAt)), loggedAt: Timestamp.now(), medication: 'Apoquel', dosage: '1 tablet', loggedByUid: 'o1', loggedByName: 'Owner', repeat: 'none' });
      await courses().doc('apoquel').update({ lastDose: given(logId, occurrence, occurrenceAt) });
    };
    beforeEach(async () => {
      await house().collection('pets').doc('maple').set({ name: 'Maple', type: 'Dog', photoUrl: 'https://placehold.co/300x300.png' });
      await courses().doc('apoquel').set({
        name: 'Apoquel', dosage: '1 tablet', schedule: { kind: 'days', everyDays: 1, times: ['08:00', '20:00'] },
        startDay: '2026-11-06', endDay: null, status: 'active', legacyKeys: [],
        lastDose: given('morning', '2026-11-06T08:00', '2026-11-06T14:00:00Z'), prevDose: null, coveredUntil: null,
      });
    });

    test('one reminder per occurrence, once its time has come (twice daily), with the Give dose link', async () => {
      await run(new Date('2026-11-07T01:00:00Z')); // 7:00 PM
      assert.equal((await meds()).size, 0, 'the 8:00 PM dose is not due yet');
      await run(new Date('2026-11-07T02:30:00Z')); // 8:30 PM
      const [note] = (await meds()).docs;
      assert.equal(note.data().title, "Maple's Apoquel 8:00 PM dose is due");
      assert.equal(note.data().message, "Planned dose: 1 tablet. Tap to record it once it's given.");
      assert.equal(note.data().sourceId, 'maple:course:apoquel');
      assert.equal(note.data().stateKey, 'due|2026-11-06T20:00');
      assert.equal(note.data().deepLink, '/pets/maple?tab=medication&dose=apoquel');
      assert.equal(note.id, deterministicNotificationId('pet_medication', 'maple:course:apoquel', 'due|2026-11-06T20:00'));
      // The dose is given: the reminder resolves; the next morning's dose reminds on its own.
      assert.equal((await digest('2026-11-06'))?.title, '1 pet dose due today');
      assert.equal((await digest('2026-11-06'))?.category, 'pets', 'a pet-only digest is a Pets notice');
      assert.equal((await digest('2026-11-06'))?.deepLink, '/pets');
      await giveDose('evening', '2026-11-06T20:00', '2026-11-07T02:00:00Z');
      // The dose reminder and the owner's digest, now empty.
      assert.equal((await run(new Date('2026-11-07T03:00:00Z'))).resolvedNotifications, 2);
      assert.ok((await digest('2026-11-06'))?.resolvedAt);
      await run(new Date('2026-11-07T14:30:00Z')); // 8:30 AM Nov 7
      const reminders = await open();
      assert.equal(reminders.length, 1);
      assert.equal(reminders[0].data().stateKey, 'due|2026-11-07T08:00');
    });

    test('a missed dose turns overdue after household midnight; later times add no duplicate', async () => {
      await run(new Date('2026-11-07T02:30:00Z'));
      await run(new Date('2026-11-07T15:00:00Z')); // 9:00 AM Nov 7: the 8:00 PM dose of Nov 6 is still the next one
      const reminders = await open();
      assert.deepEqual(reminders.map(d => d.data().stateKey).sort(), ['due|2026-11-06T20:00', 'overdue|2026-11-06T20:00']);
      assert.equal(reminders.find(d => d.data().stateKey.startsWith('overdue'))!.data().title, "Maple's Apoquel dose is overdue");
    });

    test('Finish course resolves its open reminder and no new one is created (PE-24g)', async () => {
      await run(new Date('2026-11-07T02:30:00Z'));
      assert.equal((await open()).length, 1);
      await courses().doc('apoquel').update({ status: 'finished', finishedAt: Timestamp.now(), finishedByUid: 'o1', finishedByName: 'Owner' });
      // The dose reminder and the owner's digest, now empty.
      assert.equal((await run(new Date('2026-11-07T03:00:00Z'))).resolvedNotifications, 2);
      assert.ok((await digest('2026-11-06'))?.resolvedAt);
      await run(new Date('2026-11-08T15:00:00Z'));
      await run(new Date('2026-11-09T15:00:00Z'));
      assert.equal((await open()).length, 0);
      assert.equal((await meds()).size, 1, 'no further reminder');
    });

    test('a course dose carries no next-due field, so nothing blank can end reminders (PE-24e)', async () => {
      await giveDose('evening', '2026-11-06T20:00', '2026-11-07T02:00:00Z');
      await run(new Date('2026-11-08T15:00:00Z'));
      assert.deepEqual((await open()).map(d => d.data().stateKey), ['overdue|2026-11-07T08:00']);
    });

    test('renaming the pet or the course updates the open reminder in place (PE-30d), without a new one', async () => {
      await run(new Date('2026-11-07T02:30:00Z'));
      await house().collection('pets').doc('maple').update({ name: 'Maple Leaf' });
      await courses().doc('apoquel').update({ name: 'Apoquel 16 mg' });
      const result = await run(new Date('2026-11-07T03:00:00Z'));
      assert.equal(result.createdNotifications, 0);
      const [note] = await open();
      assert.equal(note.data().title, "Maple Leaf's Apoquel 16 mg 8:00 PM dose is due");
      assert.equal((await meds()).size, 1);
    });

    test('a schedule edit moves the reminder to the new next occurrence (no phantom, no duplicate)', async () => {
      await run(new Date('2026-11-07T02:30:00Z'));
      await courses().doc('apoquel').update({ schedule: { kind: 'days', everyDays: 1, times: ['08:00', '21:00'] } });
      const result = await run(new Date('2026-11-07T02:40:00Z')); // 8:40 PM: 9:00 PM not reached yet
      // The 8:00 PM reminder and the owner's digest (no dose due until 9:00 PM).
      assert.equal(result.resolvedNotifications, 2);
      assert.equal((await open()).length, 0);
      await run(new Date('2026-11-07T03:10:00Z')); // 9:10 PM
      assert.deepEqual((await open()).map(d => d.data().stateKey), ['due|2026-11-06T21:00']);
    });

    test('a legacy medication keeps its reminder until a course takes it over (D-P8)', async () => {
      await logs().doc('legacy').set({ date: '2026-10-07T14:00:00.000Z', medication: 'Heartworm', dosage: '1 chew', notes: '', nextDueDate: '2026-11-06' });
      await courses().doc('apoquel').update({ status: 'finished' });
      await run(new Date('2026-11-06T15:00:00Z'));
      assert.deepEqual((await open()).map(d => d.data().sourceId), ['maple:heartworm']);
      // A member confirms its schedule: the legacy reminder resolves and the course reminds instead.
      await courses().doc('legacy-heartworm').set({
        name: 'Heartworm', dosage: '1 chew', schedule: { kind: 'days', everyDays: 30, times: [] },
        startDay: '2026-11-06', endDay: null, status: 'active', legacyKeys: ['heartworm'], lastDose: null, prevDose: null, coveredUntil: null,
      });
      await run(new Date('2026-11-06T16:00:00Z'));
      assert.deepEqual((await open()).map(d => [d.data().sourceId, d.data().stateKey]), [['maple:course:legacy-heartworm', 'due|2026-11-06']]);
    });
  });
});
