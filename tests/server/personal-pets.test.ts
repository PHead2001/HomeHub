import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { doc, serverTimestamp, Timestamp as ClientTimestamp, writeBatch, type DocumentData, type Firestore as ClientFirestore } from 'firebase/firestore';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { AuthorizationError } from '../../src/lib/server/auth';
import { OperationError } from '../../src/lib/server/operation-errors';
import {
  PersonalPetsError,
  addCareForMember,
  feedPetForMember,
  giveDoseForMember,
  undoCareForMember,
  undoDoseForMember,
  undoFeedForMember,
} from '../../src/lib/server/personal-pets';
import { addCareFromTablet, feedPetFromTablet, giveDoseFromTablet, undoFeedFromTablet } from '../../src/lib/server/device-pets';
import { authorizeMember } from '../../src/lib/server/auth';
import { authorizeDeviceAction } from '../../src/lib/server/device-gate';
import { deviceOperationContext, deviceUndoContext, personalOperationContext, type OperationUndoContext } from '../../src/lib/server/operation-context';
import { personalLedger } from '../../src/lib/server/personal-ops';
import { feedPetAs, undoFeedAs } from '../../src/lib/server/pet-feeding';
import type { DeviceCapability } from '../../src/lib/devices/action-policy';
import { doseChoices, occurrenceId, readCourse } from '../../src/lib/pets/medication-course';
import { householdDay } from '../../src/lib/pets/feed-decision';
import { clientSession, deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { house, opId, pairTablet, type Tablet } from './device-actor-helpers';

// Audit 3 EH-23 for Pets: a person's feed, care entry and Give dose (and their Undo) run the
// SAME operations as a wall tablet's (feedPetAs, addCareAs, giveDoseAs), through the personal
// boundary (authorizeMember, the in-transaction re-check, the personal op ledger). Parity: the
// same request through both paths writes the same documents, the device's carrying only its
// deviceAttribution. Plus: a replay of the same opId, "Feed again?" and "Already given?",
// Undo by the same person only (another person's is refused) and only of what this surface wrote, the wrong account, a
// missing permission, a member removed, a queued replay (offline entry, and too old), and the
// personal writes replayed through the rules as the person's own client would write them.

const H = 'personal-pets-house';
const TZ = 'America/Chicago';
const owner: Person = { uid: 'pp-owner', email: 'pp.owner@example.test', displayName: 'Olive', role: 'owner' };
const member: Person = { uid: 'pp-member', email: 'pp.member@example.test', displayName: 'Max', role: 'member' };
const other: Person = { uid: 'pp-other', email: 'pp.other@example.test', displayName: 'Sam', role: 'member' };
const noLogs: Person = { uid: 'pp-nologs', email: 'pp.nologs@example.test', displayName: 'Nell', role: 'member', permissions: { 'pets.addLogs': false } };
const created = new Set<string>();
const tokens: Record<string, string> = {};
let tablet: Tablet;
let memberDb: ClientFirestore;
const closers: Array<() => Promise<void>> = [];

const pet = (id: string) => house(H).collection('pets').doc(id);
const feeds = (id: string) => pet(id).collection('feeding-logs');
const care = (id: string) => pet(id).collection('care-logs');
const doses = (id: string) => pet(id).collection('medication-logs');
const course = (id: string) => pet(id).collection('medication-courses').doc('course-a');
const later = (ms: number) => new Date(Date.now() + ms);

const seedPet = async (id: string) => {
  await adminDb.recursiveDelete(pet(id));
  await pet(id).set({ name: `Pet ${id}`, type: 'Dog', foodSchedule: '1 cup twice daily', feedingsPerDay: 2, portionAmount: 1, portionUnit: 'Cups' });
};
const seedCourse = async (petId: string) => {
  const stamp = Timestamp.fromMillis(Date.now() - 3 * 86_400_000);
  await course(petId).set({
    name: 'Apoquel', dosage: '1 tablet', schedule: { kind: 'hours', everyHours: 6, firstTime: '00:00' },
    startDay: householdDay(later(-3 * 86_400_000), TZ), endDay: null, status: 'active', legacyKeys: [],
    lastDose: null, prevDose: null, coveredUntil: null,
    createdAt: stamp, createdByUid: owner.uid, createdByName: 'Olive', updatedAt: stamp, updatedByUid: owner.uid, updatedByName: 'Olive',
  });
};
const prefill = async (petId: string) => {
  const view = readCourse('course-a', (await course(petId).get()).data() ?? {})!;
  return occurrenceId(doseChoices(view, new Date(), TZ).prefill!);
};

const as = (person: Person, op: string, extra: Record<string, unknown> = {}) => ({ idToken: tokens[person.uid], householdId: H, uid: person.uid, opId: op, ...extra });
const feedBody = { portion: { amount: 1, unit: 'Cups' }, food: 'Dry' };
const feed = (person: Person, op: string, petId: string, extra: Record<string, unknown> = {}, now?: Date) =>
  feedPetForMember({ ...as(person, op), petId, ...feedBody, ...extra }, now ? { clock: () => now } : {});
const undoFeed = (person: Person, op: string, now?: Date) => undoFeedForMember(as(person, op), now ? { clock: () => now } : {});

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
    // Times differ between two writes (server or request time); their presence and kind do not.
    out[key] = value instanceof Timestamp ? 'timestamp' : key === 'date' && typeof value === 'string' ? 'iso' : value;
  }
  return out;
};

before(async () => {
  await seedHousehold(H, [owner, member, other, noLogs], { timeZone: TZ });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  for (const person of [owner, member, other, noLogs]) tokens[person.uid] = await personToken(person);
  const session = await clientSession(await adminAuth.createCustomToken(member.uid));
  memberDb = session.db;
  closers.push(session.close);
});

after(async () => {
  await Promise.all(closers.map((close) => close()));
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
});

describe('parity: the same request through the personal and the device path writes the same documents', () => {
  test('a feed: the same log and feeding state, the device adding only its attribution', async () => {
    await seedPet('par-p');
    await seedPet('par-d');
    const personal = opId();
    const device = opId();
    const mine = await feed(member, personal, 'par-p', { comments: 'Ate it all' });
    const theirs = await feedPetFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: member.uid, opId: device, petId: 'par-d', ...feedBody, comments: 'Ate it all' });
    assert.equal(mine.status, 'saved');
    assert.equal(theirs.result.status, 'saved');
    const p = (await feeds('par-p').doc(personal).get()).data()!;
    const d = (await feeds('par-d').doc(device).get()).data()!;
    assert.equal(p.deviceAttribution, undefined, 'a person writes no device attribution');
    assert.ok(d.deviceAttribution);
    assert.deepEqual(comparable(p), comparable(d));
    assert.equal(p.loggedByUid, member.uid);
    assert.equal(p.loggedByName, 'Max', 'the member record\'s display name, as a tablet records it');
    const ps = comparable((await pet('par-p').collection('feeding-state').doc('current').get()).data());
    const ds = comparable((await pet('par-d').collection('feeding-state').doc('current').get()).data());
    assert.equal(ps.lastLogId, personal);
    assert.equal(ds.lastLogId, device);
    delete ps.lastLogId; delete ds.lastLogId;
    assert.deepEqual(ps, ds);
  });

  test('a care entry', async () => {
    await seedPet('care-p');
    await seedPet('care-d');
    const personal = opId();
    const device = opId();
    assert.equal((await addCareForMember({ ...as(member, personal), petId: 'care-p', activity: 'Walk', notes: 'Park' })).status, 'added');
    await addCareFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: member.uid, opId: device, petId: 'care-d', activity: 'Walk', notes: 'Park' });
    assert.deepEqual(comparable((await care('care-p').doc(personal).get()).data()), comparable((await care('care-d').doc(device).get()).data()));
  });

  test('a dose: the same log and course pointers', async () => {
    await seedPet('dose-p'); await seedCourse('dose-p');
    await seedPet('dose-d'); await seedCourse('dose-d');
    const personal = opId();
    const device = opId();
    const mine = await giveDoseForMember({ ...as(member, personal), petId: 'dose-p', courseId: 'course-a', occurrenceKey: await prefill('dose-p') });
    const theirs = await giveDoseFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: member.uid, opId: device, petId: 'dose-d', courseId: 'course-a', occurrenceKey: await prefill('dose-d') });
    assert.equal(mine.status, 'saved');
    assert.equal(theirs.result.status, 'saved');
    const p = (await doses('dose-p').get()).docs.map((d) => comparable(d.data()));
    const d = (await doses('dose-d').get()).docs.map((d) => comparable(d.data()));
    assert.equal(p.length, 1);
    assert.deepEqual(p, d);
  });
});

describe('a person\'s feed', () => {
  test('a replay of the same opId writes one feeding; a second feed asks "Feed again?" and saves when confirmed', async () => {
    await seedPet('feed');
    const op = opId();
    assert.equal((await feed(member, op, 'feed')).status, 'saved');
    assert.equal((await feed(member, op, 'feed')).status, 'saved', 'a retry');
    assert.equal((await feeds('feed').get()).size, 1);
    const again = opId();
    const asked = await feed(other, again, 'feed');
    assert.equal(asked.status, 'needsConfirm');
    assert.equal((await feeds('feed').get()).size, 1, 'nothing written until confirmed');
    if (asked.status !== 'needsConfirm') return;
    const saved = await feed(other, again, 'feed', { confirm: { lastLogId: asked.lastLogId, countToday: asked.countToday } });
    assert.equal(saved.status, 'saved');
    assert.equal((await feeds('feed').get()).size, 2);
  });

  test('Undo: by the same person inside the window, once; another person\'s Undo applies nothing; a late one is refused', async () => {
    await seedPet('undo');
    const op = opId();
    await feed(member, op, 'undo');
    await refusedWith(undoFeed(other, op), operation('forbidden'), 'another person');
    await refusedWith(undoFeed(member, op, later(60_000)), operation('undo_expired'), 'after the window');
    assert.equal((await undoFeed(member, op)).status, 'undone');
    assert.equal((await feeds('undo').doc(op).get()).exists, false);
    assert.equal((await undoFeed(member, op)).status, 'already');
  });

  test('a person\'s Undo never removes what a tablet wrote under the same opId (another surface)', async () => {
    await seedPet('surface');
    const op = opId();
    await feedPetFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: member.uid, opId: op, petId: 'surface', ...feedBody });
    assert.equal((await undoFeed(member, op)).status, 'not_applied');
    assert.equal((await feeds('surface').doc(op).get()).exists, true);
    assert.equal((await undoFeedFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: member.uid, opId: op })).status, 'undone');
  });

  test('a queued replay is an offline entry at the device\'s time, never asked; one too old is refused', async () => {
    await seedPet('queued');
    await feed(member, opId(), 'queued');
    const op = opId();
    const createdAt = later(-5 * 60_000).toISOString();
    const answer = await feed(member, op, 'queued', { queued: { createdAt } });
    assert.equal(answer.status, 'saved', 'a queued feed is not asked "Feed again?"');
    const log = (await feeds('queued').doc(op).get()).data()!;
    assert.equal(log.repeat, 'offline');
    assert.equal((log.date as Timestamp).toDate().toISOString(), createdAt);
    assert.equal((await feed(member, op, 'queued', { queued: { createdAt } })).status, 'saved', 'a resend replays');
    assert.equal((await feeds('queued').where('repeat', '==', 'offline').get()).size, 1);
    await refusedWith(feed(member, opId(), 'queued', { queued: { createdAt: later(-40 * 86_400_000).toISOString() } }), operation('stale_intent'), 'too old');
  });

  test('the wrong account, a missing permission, a bad opId and a member removed write nothing', async () => {
    await seedPet('refused');
    await refusedWith(feedPetForMember({ ...as(member, opId()), uid: other.uid, petId: 'refused', ...feedBody }), (e) => e instanceof PersonalPetsError && e.code === 'wrong_account', 'wrong account');
    await refusedWith(feed(noLogs, opId(), 'refused'), authorization('forbidden'), 'no pets.addLogs');
    await refusedWith(feed(member, 'not-a-uuid', 'refused'), operation('invalid'), 'bad opId');
    await refusedWith(feed(member, opId(), 'missing-pet'), operation('invalid'), 'no such pet');
    const membership = (await house(H).collection('members').doc(other.uid).get()).data()!;
    await house(H).collection('members').doc(other.uid).delete();
    try {
      await refusedWith(feed(other, opId(), 'refused'), authorization('forbidden'), 'removed');
    } finally {
      await house(H).collection('members').doc(other.uid).set(membership);
    }
    assert.equal((await feeds('refused').get()).size, 0);
  });
});

describe('a person\'s care entry and dose, with their Undo', () => {
  test('care: added once per opId, undone by its author', async () => {
    await seedPet('care');
    const op = opId();
    const add = () => addCareForMember({ ...as(member, op), petId: 'care', activity: 'Brush', notes: '' });
    assert.equal((await add()).status, 'added');
    await add();
    assert.equal((await care('care').get()).size, 1);
    await refusedWith(undoCareForMember(as(other, op)), operation('forbidden'), 'another person');
    assert.equal((await undoCareForMember(as(member, op))).status, 'undone');
    assert.equal((await care('care').get()).size, 0);
  });

  test('dose: "Already given?" before a second dose of the same occurrence; Undo by its author', async () => {
    await seedPet('dose'); await seedCourse('dose');
    const key = await prefill('dose');
    const op = opId();
    assert.equal((await giveDoseForMember({ ...as(member, op), petId: 'dose', courseId: 'course-a', occurrenceKey: key })).status, 'saved');
    const asked = await giveDoseForMember({ ...as(other, opId()), petId: 'dose', courseId: 'course-a', occurrenceKey: key });
    assert.equal(asked.status, 'needsConfirm');
    assert.equal((await doses('dose').get()).size, 1);
    assert.equal((await undoDoseForMember(as(member, op))).status, 'undone');
    assert.equal((await doses('dose').get()).size, 0);
    assert.equal((await course('dose').get()).get('lastDose') ?? null, null, 'the course pointer goes back');
  });

  test('a dose refused by the course writes nothing', async () => {
    await seedPet('dose-done'); await seedCourse('dose-done');
    const key = await prefill('dose-done');
    await course('dose-done').update({ status: 'finished' });
    const answer = await giveDoseForMember({ ...as(member, opId()), petId: 'dose-done', courseId: 'course-a', occurrenceKey: key });
    assert.equal(answer.status, 'refused');
    assert.equal((await doses('dose-done').get()).size, 0);
  });
});


describe('HH-03: a member removed after authorization, before the write, writes nothing (both boundaries)', () => {
  /** The operation's context as each boundary builds it, for `person`, authorized now. */
  const contextFor = async (surface: 'personal' | 'device', capability: DeviceCapability, op: string) => {
    const now = new Date();
    if (surface === 'personal') {
      const authorized = await authorizeMember({ idToken: tokens[other.uid], householdId: H }, 'pets.addLogs');
      return personalOperationContext({ uid: authorized.uid, name: 'Sam', recheck: authorized.recheck }, now, op,
        personalLedger({ db: adminDb, householdId: H, uid: authorized.uid, capability, opId: op, now }));
    }
    const authority = await authorizeDeviceAction({ idToken: tablet.idToken, householdId: H, capability, actorUid: other.uid, opId: op });
    return capability.endsWith('.undo') ? deviceUndoContext(authority) : deviceOperationContext(authority);
  };
  const withoutMember = async (run: () => Promise<unknown>) => {
    const membership = (await house(H).collection('members').doc(other.uid).get()).data()!;
    await house(H).collection('members').doc(other.uid).delete();
    try {
      await assert.rejects(run());
    } finally {
      await house(H).collection('members').doc(other.uid).set(membership);
    }
  };

  for (const surface of ['personal', 'device'] as const) {
    test(`${surface}: the feed and its Undo re-check the membership in the transaction`, async () => {
      const id = `removed-${surface}`;
      await seedPet(id);
      const op = opId();
      const ctx = await contextFor(surface, 'pets.feed', op);
      await withoutMember(() => feedPetAs(adminDb, H, { petId: id, ...feedBody }, ctx));
      assert.equal((await feeds(id).get()).size, 0, 'no feeding');

      const fed = opId();
      const saved = await feedPetAs(adminDb, H, { petId: id, ...feedBody }, await contextFor(surface, 'pets.feed', fed));
      assert.equal(saved.status, 'saved');
      const undo = await contextFor(surface, 'pets.feed.undo', fed);
      await withoutMember(() => undoFeedAs(adminDb, H, { petId: id }, undo as OperationUndoContext));
      assert.equal((await feeds(id).doc(fed).get()).exists, true, 'the feeding stays');
    });
  }
});

describe('the personal writes are what the rules accept from the person (replayed as a client)', () => {
  const asClient = (value: unknown): unknown => {
    if (value instanceof Timestamp) return new ClientTimestamp(value.seconds, value.nanoseconds);
    if (Array.isArray(value)) return value.map(asClient);
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, asClient(v)]));
    }
    return value;
  };

  test('a feed and a care entry', async () => {
    await seedPet('rules');
    const op = opId();
    await feed(member, op, 'rules');
    const log = (await feeds('rules').doc(op).get()).data()!;
    const state = (await pet('rules').collection('feeding-state').doc('current').get()).data()!;
    await feeds('rules').doc(op).delete();
    await pet('rules').collection('feeding-state').doc('current').delete();
    const batch = writeBatch(memberDb);
    batch.set(doc(memberDb, feeds('rules').doc(op).path), { ...(asClient(log) as Record<string, unknown>), date: serverTimestamp(), loggedAt: serverTimestamp() });
    batch.set(doc(memberDb, pet('rules').collection('feeding-state').doc('current').path), { ...(asClient(state) as Record<string, unknown>), lastFedAt: serverTimestamp() });
    await batch.commit();

    const careOp = opId();
    await addCareForMember({ ...as(member, careOp), petId: 'rules', activity: 'Walk', notes: '' });
    const entry = (await care('rules').doc(careOp).get()).data()!;
    await care('rules').doc(careOp).delete();
    const second = writeBatch(memberDb);
    second.set(doc(memberDb, care('rules').doc(careOp).path), { ...(asClient(entry) as Record<string, unknown>), loggedAt: serverTimestamp() });
    await second.commit();
    assert.equal((await care('rules').doc(careOp).get()).exists, true);
  });

  test('a dose and its course pointer', async () => {
    await seedPet('rules-dose'); await seedCourse('rules-dose');
    const pointerBefore = (await course('rules-dose').get()).data()!;
    const op = opId();
    assert.equal((await giveDoseForMember({ ...as(member, op), petId: 'rules-dose', courseId: 'course-a', occurrenceKey: await prefill('rules-dose') })).status, 'saved');
    const logRef = doses('rules-dose').doc(op);
    const log = (await logRef.get()).data()!;
    const after = (await course('rules-dose').get()).data()!;
    assert.equal(log.deviceAttribution, undefined);
    await logRef.delete();
    await course('rules-dose').update({ lastDose: pointerBefore.lastDose ?? null, prevDose: pointerBefore.prevDose ?? null, doseRevision: pointerBefore.doseRevision ?? 0 });
    const batch = writeBatch(memberDb);
    batch.set(doc(memberDb, logRef.path), { ...(asClient(log) as Record<string, unknown>), date: serverTimestamp(), loggedAt: serverTimestamp() });
    const lastDose = after.lastDose?.logId === op ? { ...(asClient(after.lastDose) as Record<string, unknown>), givenAt: serverTimestamp() } : asClient(after.lastDose ?? null);
    batch.update(doc(memberDb, course('rules-dose').path), { lastDose, prevDose: asClient(after.prevDose ?? null), doseRevision: after.doseRevision } as DocumentData);
    await batch.commit();
    assert.equal((await logRef.get()).exists, true);
  });
});
