import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { doc, serverTimestamp, Timestamp as ClientTimestamp, writeBatch, type DocumentData, type Firestore as ClientFirestore } from 'firebase/firestore';
import { adminAuth, adminDb, adminStorageBucket } from '../../src/lib/server/firebase-admin';
import { AuthorizationError, authorizeMember } from '../../src/lib/server/auth';
import { OperationError } from '../../src/lib/server/operation-errors';
import {
  PersonalPetsError,
  addNoteForMember,
  addWeightForMember,
  correctFeedTimeForMember,
  createPetForMember,
  deleteLogForMember,
  deleteNoteForMember,
  editNoteForMember,
  editPetForMember,
  feedPetForMember,
  finishLegacyForMember,
  mergeLegacyForMember,
  oneOffDoseForMember,
  saveCourseForMember,
  setCourseFinishedForMember,
  setNotePinnedForMember,
} from '../../src/lib/server/personal-pets';
import { addNoteFromTablet, addWeightFromTablet } from '../../src/lib/server/device-pets';
import { personalOperationContext, type OperationContext } from '../../src/lib/server/operation-context';
import { personalLedger } from '../../src/lib/server/personal-ops';
import { addNoteAs, createPetAs, deleteLogAs, editPetFormAs, finishLegacyAs, mergeLegacyAs, oneOffDoseAs, saveCourseAs } from '../../src/lib/server/pet-records';
import type { DeviceCapability } from '../../src/lib/devices/action-policy';
import { legacyCourseId } from '../../src/lib/pets/medication-course';
import { householdDay } from '../../src/lib/pets/feed-decision';
import { EMPTY_PET_FORM } from '../../src/lib/pets/pet-draft';
import { storagePathOfUrl } from '../../src/lib/pets/profile';
import { clientSession, deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { house, opId, pairTablet, type Tablet } from './device-actor-helpers';

// Audit 3 EH-23, part 2: the rest of a person's Pets writes on a phone or desktop (notes,
// weights, the history's deletes, a feeding's time, one-off doses, courses, the legacy
// medication card, Add pet and Edit pet) run through server operations: the SAME operations a
// wall tablet runs at PIN level (pet-records.ts), through the personal boundary (the member's
// permission first, then re-checked in the transaction, HH-03; the personal op ledger by
// opId). Proven here: parity with the tablet for the shared face actions, each operation's
// record-level rules, a replay of the same opId, the wrong account, a missing permission, a
// queued replay too old, a permission revoked or a member removed mid-request (nothing
// written), the photo URL bound to the pet's own folder and the replaced photo deleted, and
// the writes a tablet never makes (a one-off dose, the legacy card) replayed through the
// rules as the person's own client would write them.

const H = 'personal-pets-rec-house';
const TZ = 'America/Chicago';
const owner: Person = { uid: 'pr-owner', email: 'pr.owner@example.test', displayName: 'Olive', role: 'owner' };
const member: Person = { uid: 'pr-member', email: 'pr.member@example.test', displayName: 'Max', role: 'member' };
const other: Person = { uid: 'pr-other', email: 'pr.other@example.test', displayName: 'Sam', role: 'member' };
const editor: Person = { uid: 'pr-editor', email: 'pr.editor@example.test', displayName: 'Eve', role: 'member', permissions: { 'pets.editProfiles': true } };
const noLogs: Person = { uid: 'pr-nologs', email: 'pr.nologs@example.test', displayName: 'Nell', role: 'member', permissions: { 'pets.addLogs': false } };
const PEOPLE = [owner, member, other, editor, noLogs];
const created = new Set<string>();
const tokens: Record<string, string> = {};
let tablet: Tablet;
let memberDb: ClientFirestore;
const closers: Array<() => Promise<void>> = [];

const pet = (id: string) => house(H).collection('pets').doc(id);
const notes = (id: string) => pet(id).collection('notes');
const weights = (id: string) => pet(id).collection('weights');
const doses = (id: string) => pet(id).collection('medication-logs');
const courses = (id: string) => pet(id).collection('medication-courses');
const later = (ms: number) => new Date(Date.now() + ms);
const bucket = () => adminStorageBucket()!;

const seedPet = async (id: string, extra: Record<string, unknown> = {}) => {
  await adminDb.recursiveDelete(pet(id));
  await pet(id).set({ name: `Pet ${id}`, type: 'Dog', foodSchedule: '1 cup twice daily', feedingsPerDay: 2, portionAmount: 1, portionUnit: 'Cups', photoUrl: '', ...extra });
};
const today = () => householdDay(new Date(), TZ);
const courseValues = (extra: Record<string, unknown> = {}) => ({ name: 'Gabapentin', dosage: '100 mg', kind: 'days', everyDays: '1', times: ['08:00', '20:00'], everyHours: '12', firstTime: '08:00', startDay: today(), endDay: '', ...extra });
const petValues = (extra: Record<string, unknown> = {}) => ({
  ...EMPTY_PET_FORM,
  name: 'Maple',
  type: 'Cat',
  foodSchedule: 'Wet food at dinner',
  meals: [
    { id: 'slot-breakfast', name: 'Breakfast', time: '07:30', amount: '0.5', unit: 'Cups', offDays: [] },
    { id: 'slot-dinner', name: 'Dinner', time: '18:00', amount: '0.5', unit: 'Cups', offDays: [] },
  ],
  vetName: 'Dr. Lee',
  vetPhone: '555 0100',
  weightUnit: 'lb',
  ...extra,
});

const as = (person: Person, op: string = opId(), extra: Record<string, unknown> = {}) => ({ idToken: tokens[person.uid], householdId: H, uid: person.uid, opId: op, ...extra });
const refusedWith = async (promise: Promise<unknown>, check: (error: unknown) => boolean, label: string) => {
  await assert.rejects(promise, (error: unknown) => { assert.ok(check(error), `${label}: got ${String(error)}`); return true; });
};
const operation = (code: string) => (error: unknown) => error instanceof OperationError && error.code === code;
const authorization = (code: string) => (error: unknown) => error instanceof AuthorizationError && error.code === code;

/** A stored document's fields without its times and surface (what parity compares). */
const comparable = (data: Record<string, unknown> | undefined) => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data ?? {})) {
    if (key === 'deviceAttribution') continue;
    out[key] = value instanceof Timestamp ? 'timestamp' : value;
  }
  return out;
};

/** A photo in Storage at `path`, as its Firebase download URL (emulator or production host). */
const uploadPhoto = async (path: string) => {
  const token = randomUUID();
  await bucket().file(path).save(Buffer.from('not really a png'), { resumable: false, contentType: 'image/png', metadata: { contentType: 'image/png', metadata: { firebaseStorageDownloadTokens: token } } });
  const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST ? `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}` : 'https://firebasestorage.googleapis.com';
  return `${host}/v0/b/${bucket().name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
};
const exists = async (path: string) => (await bucket().file(path).exists())[0];
const newPetId = () => `pet-${randomUUID().replace(/-/g, '').slice(0, 20)}`;

before(async () => {
  await seedHousehold(H, PEOPLE, { timeZone: TZ });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  for (const person of PEOPLE) tokens[person.uid] = await personToken(person);
  const session = await clientSession(await adminAuth.createCustomToken(member.uid));
  memberDb = session.db;
  closers.push(session.close);
});

after(async () => {
  await Promise.all(closers.map((close) => close()));
  await deleteDeviceUsers([...created]);
  await bucket().deleteFiles({ prefix: `households/${H}/` }).catch(() => undefined);
  await adminDb.recursiveDelete(house(H));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
});

describe('parity: a note and a weighing through the personal and the device path write the same documents', () => {
  test('a behaviour entry and a weighing, the device adding only its attribution', async () => {
    await seedPet('par-p');
    await seedPet('par-d');
    const [pNote, dNote, pWeight, dWeight] = [opId(), opId(), opId(), opId()];
    const note = { text: 'Barked at the mail carrier', tag: 'behaviour' };
    assert.equal((await addNoteForMember({ ...as(member, pNote), petId: 'par-p', ...note })).status, 'added');
    assert.equal((await addNoteFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: member.uid, opId: dNote, petId: 'par-d', ...note })).status, 'added');
    const p = (await notes('par-p').doc(pNote).get()).data()!;
    const d = (await notes('par-d').doc(dNote).get()).data()!;
    assert.equal(p.deviceAttribution, undefined, 'a person writes no device attribution');
    assert.ok(d.deviceAttribution);
    assert.deepEqual(comparable(p), comparable(d));
    assert.equal(p.loggedByName, 'Max');

    assert.equal((await addWeightForMember({ ...as(member, pWeight), petId: 'par-p', value: 12.4, unit: 'kg' })).status, 'added');
    await addWeightFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: member.uid, opId: dWeight, petId: 'par-d', value: 12.4, unit: 'kg' });
    assert.deepEqual(comparable((await weights('par-p').doc(pWeight).get()).data()), comparable((await weights('par-d').doc(dWeight).get()).data()));
  });
});

describe('notes and weights for a person', () => {
  test('a pinned note is added at server time and held to the form\'s checks; a replay is one note', async () => {
    await seedPet('note-pin');
    const op = opId();
    const add = () => addNoteForMember({ ...as(member, op), petId: 'note-pin', text: 'Allergic to chicken', tag: 'health', pinned: true });
    assert.equal((await add()).status, 'added');
    const replay = await add();
    assert.equal(replay.status, 'added');
    assert.equal((replay as { replayed?: true }).replayed, true);
    const stored = (await notes('note-pin').doc(op).get()).data()!;
    assert.equal(stored.pinned, true);
    assert.ok(stored.pinnedAt instanceof Timestamp);
    assert.equal((await notes('note-pin').get()).size, 1);
    const empty = await addNoteForMember({ ...as(member), petId: 'note-pin', text: '   ', pinned: true });
    assert.equal(empty.status, 'refused');
    const future = await addNoteForMember({ ...as(member), petId: 'note-pin', text: 'Later', day: householdDay(later(3 * 86_400_000), TZ) });
    assert.equal(future.status, 'refused');
    assert.equal((await notes('note-pin').get()).size, 1);
  });

  test('pin, unpin, edit and delete follow the note rules (the author, or pets.editProfiles)', async () => {
    await seedPet('note-rules');
    const mine = opId();
    const theirs = opId();
    await addNoteForMember({ ...as(member, mine), petId: 'note-rules', text: 'Loves the park', tag: 'behaviour' });
    await addNoteForMember({ ...as(owner, theirs), petId: 'note-rules', text: 'Owner note' });
    assert.equal((await setNotePinnedForMember({ ...as(member), petId: 'note-rules', noteId: mine, pinned: true })).status, 'saved');
    assert.equal((await notes('note-rules').doc(mine).get()).get('pinned'), true);
    await refusedWith(setNotePinnedForMember({ ...as(member), petId: 'note-rules', noteId: theirs, pinned: true }), operation('forbidden'), 'another\'s note');
    assert.equal((await setNotePinnedForMember({ ...as(editor), petId: 'note-rules', noteId: mine, pinned: false })).status, 'saved');
    assert.equal((await setNotePinnedForMember({ ...as(editor), petId: 'note-rules', noteId: mine, pinned: false })).status, 'already');
    assert.deepEqual(await editNoteForMember({ ...as(member), petId: 'note-rules', noteId: mine, expected: { text: 'Something else', tag: 'behaviour' }, text: 'Loves the big park', tag: 'behaviour' }), { status: 'refused', reason: 'changed' });
    assert.equal((await editNoteForMember({ ...as(member), petId: 'note-rules', noteId: mine, expected: { text: 'Loves the park', tag: 'behaviour' }, text: 'Loves the big park', tag: null })).status, 'saved');
    const edited = (await notes('note-rules').doc(mine).get()).data()!;
    assert.equal(edited.text, 'Loves the big park');
    assert.equal('tag' in edited, false);
    assert.equal(edited.editedByUid, member.uid);
    await refusedWith(deleteNoteForMember({ ...as(member), petId: 'note-rules', noteId: theirs }), operation('forbidden'), 'another\'s note');
    assert.equal((await deleteNoteForMember({ ...as(member), petId: 'note-rules', noteId: mine })).status, 'deleted');
    assert.equal((await notes('note-rules').doc(mine).get()).exists, false);
  });

  test('a queued weighing is dated by the device; one too old, the wrong account and a missing permission write nothing', async () => {
    await seedPet('weigh');
    const op = opId();
    const createdAt = later(-5 * 60_000).toISOString();
    assert.equal((await addWeightForMember({ ...as(member, op, { queued: { createdAt } }), petId: 'weigh', value: 9.5, unit: 'kg' })).status, 'added');
    assert.equal((await weights('weigh').doc(op).get()).get('date').toDate().toISOString(), createdAt);
    await refusedWith(addWeightForMember({ ...as(member, opId(), { queued: { createdAt: later(-40 * 86_400_000).toISOString() } }), petId: 'weigh', value: 9, unit: 'kg' }), operation('stale_intent'), 'too old');
    await refusedWith(addWeightForMember({ ...as(member), uid: other.uid, petId: 'weigh', value: 9, unit: 'kg' }), (e) => e instanceof PersonalPetsError && e.code === 'wrong_account', 'wrong account');
    await refusedWith(addWeightForMember({ ...as(noLogs), petId: 'weigh', value: 9, unit: 'kg' }), authorization('forbidden'), 'no pets.addLogs');
    await refusedWith(addNoteForMember({ ...as(noLogs), petId: 'weigh', text: 'Hi' }), authorization('forbidden'), 'no pets.addLogs');
    assert.equal((await weights('weigh').get()).size, 1);
  });
});

describe('the history\'s deletes and a feeding\'s time', () => {
  test('the four kinds follow the record rules; a repeat is already', async () => {
    await seedPet('logs');
    const fed1 = opId();
    const fed2 = opId();
    await feedPetForMember({ ...as(owner, fed1), petId: 'logs', portion: { amount: 1, unit: 'Cups' }, food: 'Dry', backdatedAt: later(-3 * 60 * 60_000).toISOString() });
    await feedPetForMember({ ...as(owner, fed2), petId: 'logs', portion: { amount: 1, unit: 'Cups' }, food: 'Dry', backdatedAt: later(-60 * 60_000).toISOString() });
    await refusedWith(deleteLogForMember({ ...as(member), petId: 'logs', kind: 'feeding-logs', logId: fed2 }), operation('forbidden'), 'not the feeder');
    assert.equal((await deleteLogForMember({ ...as(owner), petId: 'logs', kind: 'feeding-logs', logId: fed2 })).status, 'deleted');
    assert.equal((await pet('logs').collection('feeding-state').doc('current').get()).get('lastLogId'), fed1, 'the previous feed is the latest again');
    await pet('logs').collection('care-logs').doc('care-1').set({ date: new Date().toISOString(), activity: 'Walk', notes: '', loggedByUid: member.uid, loggedByName: 'Max' });
    await refusedWith(deleteLogForMember({ ...as(member), petId: 'logs', kind: 'care-logs', logId: 'care-1' }), operation('forbidden'), 'care needs pets.deleteLogs');
    assert.equal((await deleteLogForMember({ ...as(owner), petId: 'logs', kind: 'care-logs', logId: 'care-1' })).status, 'deleted');
    const weighed = opId();
    await addWeightForMember({ ...as(member, weighed), petId: 'logs', value: 4, unit: 'kg' });
    assert.equal((await deleteLogForMember({ ...as(member), petId: 'logs', kind: 'weights', logId: weighed })).status, 'deleted');
    assert.equal((await deleteLogForMember({ ...as(member), petId: 'logs', kind: 'weights', logId: weighed })).status, 'already');
    const dose = opId();
    await oneOffDoseForMember({ ...as(member, dose), petId: 'logs', medication: 'Dewormer', dosage: '1 tablet' });
    assert.equal((await deleteLogForMember({ ...as(member), petId: 'logs', kind: 'medication-logs', logId: dose })).status, 'deleted');
    await refusedWith(deleteLogForMember({ ...as(owner), petId: 'logs', kind: 'nonsense', logId: 'x' }), operation('invalid'), 'unknown kind');
  });

  test('a feeding\'s time is corrected (originalDate kept, state follows); the future is refused', async () => {
    await seedPet('time');
    const fed = opId();
    await feedPetForMember({ ...as(owner, fed), petId: 'time', portion: { amount: 1, unit: 'Cups' }, food: 'Dry' });
    const original = (await pet('time').collection('feeding-logs').doc(fed).get()).get('date');
    const target = later(-2 * 60 * 60_000);
    assert.equal((await correctFeedTimeForMember({ ...as(owner), petId: 'time', logId: fed, date: target.toISOString() })).status, 'saved');
    const log = (await pet('time').collection('feeding-logs').doc(fed).get()).data()!;
    assert.equal(log.date.toMillis(), target.getTime());
    assert.equal(log.originalDate.toMillis(), original.toMillis());
    assert.equal(log.dateCorrectedByUid, owner.uid);
    assert.deepEqual(await correctFeedTimeForMember({ ...as(owner), petId: 'time', logId: fed, date: later(10 * 60_000).toISOString() }), { status: 'refused', reason: 'future' });
  });
});

describe('a one-off dose (no tablet twin)', () => {
  test('live now or backdated, once per opId; the future and too old are refused', async () => {
    await seedPet('oneoff');
    const op = opId();
    const give = () => oneOffDoseForMember({ ...as(member, op), petId: 'oneoff', medication: ' Dewormer ', dosage: '1 tablet', notes: 'With food' });
    assert.deepEqual(await give(), { status: 'saved', petId: 'oneoff', logId: op });
    assert.equal((await give() as { replayed?: true }).replayed, true);
    const log = (await doses('oneoff').doc(op).get()).data()!;
    assert.equal(log.oneOff, true);
    assert.equal(log.medication, 'Dewormer');
    assert.equal(log.loggedByUid, member.uid);
    assert.equal(log.loggedByName, 'Max');
    assert.equal(log.backdated, undefined);
    assert.equal(log.deviceAttribution, undefined);
    const back = opId();
    const at = later(-2 * 86_400_000);
    assert.equal((await oneOffDoseForMember({ ...as(member, back), petId: 'oneoff', medication: 'Dewormer', dosage: '1', givenAt: at.toISOString() })).status, 'saved');
    const backLog = (await doses('oneoff').doc(back).get()).data()!;
    assert.equal(backLog.backdated, true);
    assert.equal(backLog.date.toMillis(), at.getTime());
    assert.deepEqual(await oneOffDoseForMember({ ...as(member), petId: 'oneoff', medication: 'X', dosage: '', givenAt: later(60 * 60_000).toISOString() }), { status: 'refused', reason: 'future' });
    assert.deepEqual(await oneOffDoseForMember({ ...as(member), petId: 'oneoff', medication: 'X', dosage: '', givenAt: later(-9 * 86_400_000).toISOString() }), { status: 'refused', reason: 'too-old' });
    await refusedWith(oneOffDoseForMember({ ...as(member), petId: 'oneoff', medication: '  ', dosage: '' }), operation('invalid'), 'no name');
    await refusedWith(oneOffDoseForMember({ ...as(noLogs), petId: 'oneoff', medication: 'X', dosage: '' }), authorization('forbidden'), 'no pets.addLogs');
    assert.equal((await doses('oneoff').get()).size, 2);
  });

  test('a queued one-off dose is an offline dose at the device\'s time; one more than 8 days old when it syncs is refused', async () => {
    await seedPet('oneoff-q');
    const op = opId();
    const createdAt = later(-30 * 60_000).toISOString();
    assert.deepEqual(await oneOffDoseForMember({ ...as(member, op, { queued: { createdAt } }), petId: 'oneoff-q', medication: 'Dewormer', dosage: '1' }), { status: 'saved', petId: 'oneoff-q', logId: op, offline: true });
    const log = (await doses('oneoff-q').doc(op).get()).data()!;
    assert.equal(log.clockSource, 'device');
    assert.equal(log.date.toDate().toISOString(), createdAt);
    // Made 5 days ago for a dose given 7 days before that: 12 days old now.
    const made = later(-5 * 86_400_000);
    const old = await oneOffDoseForMember({ ...as(member, opId(), { queued: { createdAt: made.toISOString() } }), petId: 'oneoff-q', medication: 'Dewormer', dosage: '1', givenAt: new Date(made.getTime() - 7 * 86_400_000 + 60_000).toISOString() });
    assert.deepEqual(old, { status: 'refused', reason: 'too-old' });
    assert.equal((await doses('oneoff-q').get()).size, 1);
  });
});

describe('courses and the legacy medication card', () => {
  test('create, edit, finish, resume; a legacy name confirmed, finished without a schedule, or merged', async () => {
    await seedPet('course');
    assert.equal((await saveCourseForMember({ ...as(member), petId: 'course', courseId: 'course-new', create: true, values: courseValues() })).status, 'saved');
    const stored = (await courses('course').doc('course-new').get()).data()!;
    assert.equal(stored.createdByUid, member.uid);
    assert.equal(stored.status, 'active');
    assert.equal((await saveCourseForMember({ ...as(member), petId: 'course', courseId: 'course-dup', create: true, values: courseValues({ name: 'gabapentin' }) })).status, 'refused');
    assert.equal((await saveCourseForMember({ ...as(member), petId: 'course', courseId: 'course-new', create: false, values: courseValues({ dosage: '150 mg' }) })).status, 'saved');
    assert.equal((await courses('course').doc('course-new').get()).get('dosage'), '150 mg');
    assert.equal((await setCourseFinishedForMember({ ...as(member), petId: 'course', courseId: 'course-new', finished: true })).status, 'saved');
    assert.equal((await courses('course').doc('course-new').get()).get('finishedByUid'), member.uid);
    assert.equal((await setCourseFinishedForMember({ ...as(member), petId: 'course', courseId: 'course-new', finished: true })).status, 'already');
    assert.equal((await setCourseFinishedForMember({ ...as(member), petId: 'course', courseId: 'course-new', finished: false })).status, 'saved');
    assert.equal((await courses('course').doc('course-new').get()).get('status'), 'active');

    assert.equal((await saveCourseForMember({ ...as(member), petId: 'course', legacyKey: 'heartgard', values: courseValues({ name: 'Heartgard', times: ['09:00'] }) })).status, 'saved');
    assert.deepEqual((await courses('course').doc(legacyCourseId('heartgard')).get()).get('legacyKeys'), ['heartgard']);

    const finished = await finishLegacyForMember({ ...as(member), petId: 'course', key: 'old pill', name: 'Old pill', dosage: '1' });
    assert.equal(finished.status, 'saved');
    const legacy = (await courses('course').doc(legacyCourseId('old pill')).get()).data()!;
    assert.equal(legacy.status, 'finished');
    assert.deepEqual(legacy.legacyKeys, ['old pill']);
    assert.equal(legacy.finishedByUid, member.uid);
    assert.equal(legacy.schedule, null);
    assert.equal((await finishLegacyForMember({ ...as(member), petId: 'course', key: 'old pill', name: 'Old pill', dosage: '1' })).status, 'already');

    assert.equal((await mergeLegacyForMember({ ...as(member), petId: 'course', key: 'gabapentinn', courseId: 'course-new' })).status, 'saved');
    assert.deepEqual((await courses('course').doc('course-new').get()).get('legacyKeys'), ['gabapentinn']);
    assert.equal((await mergeLegacyForMember({ ...as(member), petId: 'course', key: 'gabapentinn', courseId: 'course-new' })).status, 'already');
    assert.deepEqual(await mergeLegacyForMember({ ...as(member), petId: 'course', key: 'x', courseId: 'no-such-course' }), { status: 'refused', reason: 'missing' });
    await setCourseFinishedForMember({ ...as(member), petId: 'course', courseId: 'course-new', finished: true });
    assert.deepEqual(await mergeLegacyForMember({ ...as(member), petId: 'course', key: 'y', courseId: 'course-new' }), { status: 'refused', reason: 'not-active' });
    await refusedWith(finishLegacyForMember({ ...as(noLogs), petId: 'course', key: 'z', name: 'Z', dosage: '' }), authorization('forbidden'), 'no pets.addLogs');
  });
});

describe('Add pet and Edit pet (the whole form) with the photo a phone uploaded', () => {
  test('create: the form under its id with its own photo; another folder\'s photo, a missing permission and a retry', async () => {
    const petId = newPetId();
    const op = opId();
    const url = await uploadPhoto(`households/${H}/pets/${petId}/${randomUUID()}.png`);
    await refusedWith(createPetForMember({ ...as(member, op), petId, values: petValues() }), authorization('forbidden'), 'no pets.editProfiles');
    const elsewhere = await uploadPhoto(`households/${H}/pets/another-pet/${randomUUID()}.png`);
    await refusedWith(createPetForMember({ ...as(editor), petId, values: petValues(), photoUrl: elsewhere }), operation('invalid'), 'another pet\'s folder');
    await refusedWith(createPetForMember({ ...as(editor), petId, values: petValues(), photoUrl: 'https://example.test/v0/b/other-bucket/o/x.png' }), operation('invalid'), 'another bucket');
    assert.equal((await pet(petId).get()).exists, false);
    assert.deepEqual(await createPetForMember({ ...as(editor, op), petId, values: petValues(), photoUrl: url }), { status: 'saved', petId });
    const stored = (await pet(petId).get()).data()!;
    assert.equal(stored.name, 'Maple');
    assert.equal(stored.photoUrl, url);
    assert.equal(stored.mealPlan.confirmedByUid, editor.uid);
    assert.equal('deviceAttribution' in stored, false);
    assert.deepEqual(await createPetForMember({ ...as(editor, op), petId, values: petValues(), photoUrl: url }), { status: 'saved', petId, replayed: true });
    assert.deepEqual(await createPetForMember({ ...as(editor), petId: newPetId(), values: petValues({ name: ' maple ' }) }), { status: 'refused', reason: 'duplicate-name' });
  });

  test('edit: every field of the form; the replaced photo (the pet\'s own) is deleted; a duplicate name or bad form writes nothing', async () => {
    const petId = newPetId();
    const first = `households/${H}/pets/${petId}/${randomUUID()}.png`;
    const firstUrl = await uploadPhoto(first);
    await createPetForMember({ ...as(editor), petId, values: petValues({ name: 'Pickle' }), photoUrl: firstUrl });
    await seedPet('edit-biscuit', { name: 'Biscuit' });
    await refusedWith(editPetForMember({ ...as(member), petId, values: petValues({ name: 'Pickles' }) }), authorization('forbidden'), 'no pets.editProfiles');
    assert.deepEqual(await editPetForMember({ ...as(editor), petId, values: petValues({ name: 'biscuit' }) }), { status: 'refused', reason: 'duplicate-name' });
    const bad = await editPetForMember({ ...as(editor), petId, values: petValues({ vetPhone: 'call me' }) });
    assert.equal(bad.status, 'refused');
    assert.equal((await pet(petId).get()).get('name'), 'Pickle');

    const second = `households/${H}/pets/${petId}/${randomUUID()}.png`;
    const secondUrl = await uploadPhoto(second);
    const values = petValues({
      name: 'Pickles', type: 'Dog', foodSchedule: 'Kibble twice', vetName: '', vetClinic: 'Elm Vets', vetPhone: '', weightUnit: 'kg',
      meals: [{ id: 'slot-breakfast', name: 'Breakfast', time: '08:00', amount: '1', unit: 'Cups', offDays: [] }],
    });
    assert.equal((await editPetForMember({ ...as(editor), petId, values, photoUrl: secondUrl })).status, 'saved');
    const stored = (await pet(petId).get()).data()!;
    assert.equal(stored.name, 'Pickles');
    assert.equal(stored.type, 'Dog');
    assert.equal(stored.foodSchedule, 'Kibble twice');
    assert.equal('vetName' in stored, false);
    assert.equal(stored.vetClinic, 'Elm Vets');
    assert.equal('vetPhone' in stored, false);
    assert.equal(stored.weightUnit, 'kg');
    assert.equal(stored.photoUrl, secondUrl);
    assert.equal(stored.mealPlan.slots.length, 1);
    assert.equal(stored.mealPlan.confirmedByUid, editor.uid);
    assert.equal(await exists(first), false, 'the replaced photo was the pet\'s own: deleted');
    assert.equal(await exists(second), true);
    // Removing the photo ('') deletes it too; null keeps what is there.
    assert.equal((await editPetForMember({ ...as(editor), petId, values, photoUrl: null })).status !== 'refused', true);
    assert.equal((await pet(petId).get()).get('photoUrl'), secondUrl);
    await editPetForMember({ ...as(editor), petId, values, photoUrl: '' });
    assert.equal((await pet(petId).get()).get('photoUrl'), '');
    assert.equal(await exists(second), false);
    assert.equal(storagePathOfUrl(firstUrl, bucket().name), first);
  });

  test('edit: unchanged values are exempt from newer rules (a legacy name over 40 characters stays editable); a confirmed plan keeps a meal time', async () => {
    const legacyName = 'Sir Reginald Fluffington the Third of Maple Street';
    await seedPet('edit-legacy', { name: legacyName, type: 'Small mammal', foodSchedule: '1 scoop twice a week', feedingsPerDay: null, portionAmount: null, portionUnit: null });
    const legacyValues = { ...EMPTY_PET_FORM, name: legacyName, type: 'Small mammal', foodSchedule: '1 scoop twice a week', feedingsPerDay: '1', portionUnit: 'Scoops', weightUnit: 'kg' };
    assert.equal((await editPetForMember({ ...as(editor), petId: 'edit-legacy', values: legacyValues })).status, 'saved');
    assert.equal((await pet('edit-legacy').get()).get('feedingsPerDay'), 1);
    const renamed = await editPetForMember({ ...as(editor), petId: 'edit-legacy', values: { ...legacyValues, name: `${legacyName}!` } });
    assert.equal(renamed.status, 'refused', 'a new name is held to the rule');

    const petId = newPetId();
    await createPetForMember({ ...as(editor), petId, values: petValues({ name: 'Planned' }) });
    const dropped = await editPetForMember({ ...as(editor), petId, values: petValues({ name: 'Planned', meals: [] }) });
    assert.equal(dropped.status, 'refused');
    assert.equal((await pet(petId).get()).get('mealPlan').slots.length, 2);
  });

  test('edit: a species or portion unit from before today\'s lists is kept when unchanged, refused when newly chosen (Codex PR 365)', async () => {
    await seedPet('edit-species', { name: 'Shelly', type: 'Tortoise', portionUnit: 'leaves', foodSchedule: '5 leaves daily', feedingsPerDay: 1, portionAmount: 5 });
    const kept = { ...EMPTY_PET_FORM, name: 'Shelly', type: 'Tortoise', foodSchedule: '5 leaves daily', feedingsPerDay: '1', portionAmount: '5', portionUnit: 'leaves', weightUnit: 'kg', vetPhone: '555 0199' };
    assert.equal((await editPetForMember({ ...as(editor), petId: 'edit-species', values: kept })).status, 'saved');
    const saved = (await pet('edit-species').get()).data()!;
    assert.equal(saved.type, 'Tortoise');
    assert.equal(saved.portionUnit, 'leaves');
    assert.equal(saved.vetPhone, '555 0199');

    const newType = await editPetForMember({ ...as(editor), petId: 'edit-species', values: { ...kept, type: 'Dragon' } });
    assert.equal(newType.status, 'refused');
    const newUnit = await editPetForMember({ ...as(editor), petId: 'edit-species', values: { ...kept, portionUnit: 'handfuls' } });
    assert.equal(newUnit.status, 'refused');
    assert.equal((await pet('edit-species').get()).get('type'), 'Tortoise');
    // Add pet still takes only today's lists.
    await refusedWith(createPetForMember({ ...as(editor), petId: newPetId(), values: petValues({ name: 'Legacy', type: 'Tortoise' }) }), () => true, 'a create with a legacy species');
  });

  test('a confirmed plan takes effect on the household day, not the UTC date: 10:30 pm in Chicago is still 1 August', async () => {
    // 03:30 UTC on 2 August is 22:30 on 1 August in the household's time zone (America/Chicago).
    const lateEvening = { clock: () => new Date('2026-08-02T03:30:00.000Z') };
    const petId = newPetId();
    assert.equal((await createPetForMember({ ...as(editor), petId, values: petValues({ name: 'Evening' }) }, lateEvening)).status, 'saved');
    assert.equal((await pet(petId).get()).get('mealPlan').effectiveFrom, '2026-08-01');

    await seedPet('edit-evening', { name: 'Pixel', foodSchedule: 'One can morning and evening', feedingsPerDay: 2, portionAmount: 1, portionUnit: 'Cans' });
    const values = petValues({ name: 'Pixel', foodSchedule: 'One can morning and evening' });
    assert.equal((await editPetForMember({ ...as(editor), petId: 'edit-evening', values }, lateEvening)).status, 'saved');
    const stored = (await pet('edit-evening').get()).data()!;
    assert.equal(stored.mealPlan.effectiveFrom, '2026-08-01');
    assert.deepEqual(stored.mealPlanHistory, [{ until: '2026-08-01', perDay: 2 }]);
  });
});

describe('HH-03: a permission revoked or a member removed after authorization, before the write, writes nothing', () => {
  /** The context the personal boundary builds for `person`, authorized now (permissions re-read in the transaction). */
  const contextFor = async (person: Person, capability: string, permission: 'pets.addLogs' | 'pets.editProfiles'): Promise<OperationContext> => {
    const now = new Date();
    const op = opId();
    const authorized = await authorizeMember({ idToken: tokens[person.uid], householdId: H }, permission);
    return personalOperationContext({ uid: authorized.uid, name: person.displayName ?? '', recheck: authorized.recheckAuthority }, now, op,
      personalLedger({ db: adminDb, householdId: H, uid: authorized.uid, capability: capability as DeviceCapability, opId: op, now }));
  };
  const memberDoc = (person: Person) => house(H).collection('members').doc(person.uid);
  /** Runs `run` after `change` commits (between the authorization and the write), then restores the member. */
  const meanwhile = async (person: Person, change: 'revoke' | 'remove', permission: string, run: () => Promise<unknown>) => {
    const membership = (await memberDoc(person).get()).data()!;
    if (change === 'remove') await memberDoc(person).delete();
    else await memberDoc(person).update({ permissions: { ...(membership.permissions ?? {}), [permission]: false } });
    try {
      await assert.rejects(run());
    } finally {
      await memberDoc(person).set(membership);
    }
  };

  const cases: Array<{ name: string; capability: string; permission: 'pets.addLogs' | 'pets.editProfiles'; person: Person; run: (ctx: OperationContext, petId: string) => Promise<unknown>; written: (petId: string) => Promise<number> }> = [
    { name: 'a note', capability: 'pets.note.add', permission: 'pets.addLogs', person: other, run: (ctx, petId) => addNoteAs(adminDb, H, { petId, text: 'Hello' }, ctx), written: async (petId) => (await notes(petId).get()).size },
    { name: 'a one-off dose', capability: 'pets.dose.oneOff', permission: 'pets.addLogs', person: other, run: (ctx, petId) => oneOffDoseAs(adminDb, H, { petId, medication: 'X', dosage: '' }, ctx), written: async (petId) => (await doses(petId).get()).size },
    { name: 'a course', capability: 'pets.course.edit', permission: 'pets.addLogs', person: other, run: (ctx, petId) => saveCourseAs(adminDb, H, { petId, courseId: 'c-new', create: true, values: courseValues() }, ctx), written: async (petId) => ((await courses(petId).doc('c-new').get()).exists ? 1 : 0) },
    { name: 'a legacy finish', capability: 'pets.medication.finishLegacy', permission: 'pets.addLogs', person: other, run: (ctx, petId) => finishLegacyAs(adminDb, H, { petId, key: 'old', name: 'Old', dosage: '' }, ctx), written: async (petId) => ((await courses(petId).doc(legacyCourseId('old')).get()).exists ? 1 : 0) },
    { name: 'a legacy merge', capability: 'pets.medication.mergeLegacy', permission: 'pets.addLogs', person: other, run: (ctx, petId) => mergeLegacyAs(adminDb, H, { petId, key: 'old', courseId: 'c-active' }, ctx), written: async (petId) => ((await courses(petId).doc('c-active').get()).get('legacyKeys') as string[]).length },
    { name: 'a history delete', capability: 'pets.log.delete', permission: 'pets.addLogs', person: other, run: (ctx, petId) => deleteLogAs(adminDb, H, { petId, kind: 'weights', logId: 'w-1' }, ctx), written: async (petId) => ((await weights(petId).doc('w-1').get()).exists ? 0 : 1) },
    { name: 'a profile edit', capability: 'pets.profile.edit', permission: 'pets.editProfiles', person: editor, run: (ctx, petId) => editPetFormAs(adminDb, H, { petId, values: petValues({ name: 'Renamed' }), photoUrl: null }, ctx), written: async (petId) => ((await pet(petId).get()).get('name') === 'Renamed' ? 1 : 0) },
    { name: 'Add pet', capability: 'pets.pet.create', permission: 'pets.editProfiles', person: editor, run: (ctx, petId) => createPetAs(adminDb, H, { petId: `${petId}-new`, values: petValues({ name: `New ${petId}` }) }, ctx), written: async (petId) => ((await pet(`${petId}-new`).get()).exists ? 1 : 0) },
  ];

  for (const entry of cases) {
    for (const change of ['revoke', 'remove'] as const) {
      test(`${entry.name}: ${change === 'revoke' ? `${entry.permission} revoked` : 'the member removed'} mid-request`, async () => {
        const petId = `hh03-${entry.capability.replace(/[.]/g, '-')}-${change}`;
        await seedPet(petId);
        await courses(petId).doc('c-active').set({ ...courseValues({ name: 'Active' }), schedule: { kind: 'hours', everyHours: 6, firstTime: '00:00' }, status: 'active', legacyKeys: [], lastDose: null, prevDose: null, coveredUntil: null });
        await weights(petId).doc('w-1').set({ value: 3, unit: 'kg', date: Timestamp.now(), loggedAt: Timestamp.now(), loggedByUid: entry.person.uid, loggedByName: 'Sam' });
        const ctx = await contextFor(entry.person, entry.capability, entry.permission);
        await meanwhile(entry.person, change, entry.permission, () => entry.run(ctx, petId));
        assert.equal(await entry.written(petId), 0, 'nothing written');
      });
    }
  }
});

describe('the writes a tablet never makes are what the rules accept from the person (replayed as a client)', () => {
  const asClient = (value: unknown): unknown => {
    if (value instanceof Timestamp) return new ClientTimestamp(value.seconds, value.nanoseconds);
    if (Array.isArray(value)) return value.map(asClient);
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, asClient(v)]));
    }
    return value;
  };
  const replaySet = async (ref: FirebaseFirestore.DocumentReference, data: Record<string, unknown>, stamps: Record<string, unknown> = {}) => {
    await ref.delete();
    const batch = writeBatch(memberDb);
    batch.set(doc(memberDb, ref.path), { ...(asClient(data) as Record<string, unknown>), ...stamps });
    await batch.commit();
    assert.equal((await ref.get()).exists, true);
  };

  test('a one-off dose: live, backdated and queued', async () => {
    await seedPet('rules-oneoff');
    const live = opId();
    await oneOffDoseForMember({ ...as(member, live), petId: 'rules-oneoff', medication: 'Dewormer', dosage: '1' });
    await replaySet(doses('rules-oneoff').doc(live), (await doses('rules-oneoff').doc(live).get()).data()!, { date: serverTimestamp(), loggedAt: serverTimestamp() });
    const back = opId();
    await oneOffDoseForMember({ ...as(member, back), petId: 'rules-oneoff', medication: 'Dewormer', dosage: '1', givenAt: later(-86_400_000).toISOString() });
    await replaySet(doses('rules-oneoff').doc(back), (await doses('rules-oneoff').doc(back).get()).data()!, { loggedAt: serverTimestamp() });
    const queued = opId();
    await oneOffDoseForMember({ ...as(member, queued, { queued: { createdAt: later(-60 * 60_000).toISOString() } }), petId: 'rules-oneoff', medication: 'Dewormer', dosage: '1' });
    await replaySet(doses('rules-oneoff').doc(queued), (await doses('rules-oneoff').doc(queued).get()).data()!, { loggedAt: serverTimestamp() });
  });

  test('a pinned note added at once', async () => {
    await seedPet('rules-note');
    const op = opId();
    await addNoteForMember({ ...as(member, op), petId: 'rules-note', text: 'Microchip 123', pinned: true });
    await replaySet(notes('rules-note').doc(op), (await notes('rules-note').doc(op).get()).data()!, { date: serverTimestamp(), loggedAt: serverTimestamp(), pinnedAt: serverTimestamp() });
  });

  test('a legacy medication finished, and a legacy name merged into a course', async () => {
    await seedPet('rules-legacy');
    await finishLegacyForMember({ ...as(member), petId: 'rules-legacy', key: 'old pill', name: 'Old pill', dosage: '1' });
    const legacyRef = courses('rules-legacy').doc(legacyCourseId('old pill'));
    await replaySet(legacyRef, (await legacyRef.get()).data()!, { createdAt: serverTimestamp(), finishedAt: serverTimestamp() });

    await saveCourseForMember({ ...as(member), petId: 'rules-legacy', courseId: 'course-a', create: true, values: courseValues() });
    const courseRef = courses('rules-legacy').doc('course-a');
    const before = (await courseRef.get()).data()!;
    await mergeLegacyForMember({ ...as(member), petId: 'rules-legacy', key: 'gabapentinn', courseId: 'course-a' });
    const merged = (await courseRef.get()).data()!;
    await courseRef.update({ legacyKeys: before.legacyKeys ?? [], updatedByUid: before.updatedByUid ?? null, updatedByName: before.updatedByName ?? null });
    const batch = writeBatch(memberDb);
    batch.update(doc(memberDb, courseRef.path), { legacyKeys: merged.legacyKeys, updatedAt: serverTimestamp(), updatedByUid: merged.updatedByUid, updatedByName: merged.updatedByName } as DocumentData);
    await batch.commit();
    assert.deepEqual((await courseRef.get()).get('legacyKeys'), ['gabapentinn']);
  });
});
