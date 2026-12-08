import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { collection, doc, setDoc, updateDoc, type Firestore as ClientFirestore } from 'firebase/firestore';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import {
  completeChoreFromTablet,
  createChoreFromTablet,
  undoCreateChoreFromTablet,
  type DeviceChoreRequest,
} from '../../src/lib/server/device-chores';
import { oneTimeChoreNoticeId } from '../../src/lib/server/chore-assignment-notice';
import { createDeviceRepairCode, redeemDeviceCode, updateDeviceSettings } from '../../src/lib/server/device-management';
import { computeChoreStats } from '../../src/lib/chores/stats';
import type { ChoreRecord } from '../../src/lib/chores/dates';
import { UNDO_PROVEN, requiredLevel } from '../../src/lib/devices/action-policy';
import { createChoreFromTabletAction } from '../../src/app/chores/device-actions';
import { giveChorePoints } from '../../src/app/chores/actions';
import { clientSession, deleteDeviceUsers, nonce, personToken, seedHousehold, signIn, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, seedKid, tokenGeneration, type Tablet } from './device-actor-helpers';

// The Undo proof for adding a one-time chore on a wall tablet (audit 3 CH3-7, owner decision
// OD-9c; design 10.4, tracker WT-20f): for `chores.create`, with real ID tokens: (1) a phone
// or another tablet touches the new chore, so the Undo leaves it alone, (2) a reload Undoes by
// the journal's opId inside the window and is refused after it, (3) a dropped connection
// repeats the add (one chore) and the Undo (then already), (4) add, Undo, late retry, (5) Undo
// before the add, (6) a queued add in flight with its Undo concurrently, both orders, (7) the
// wrong principal. Plus: the chore is the one a phone's one-time Add Chore writes under the
// rules; naming someone else needs chores.assign (as the rules decide) and sends the
// assignment notice, which the Undo removes; nobody earns points for completing a chore they
// added (CH-20); no reward, steps, notes or repeat are accepted; today or tomorrow only; the
// points PIN, permissions, the section switch and a personal token.

const H = 'dev-create-house';
const TZ = 'America/Chicago';
const owner: Person = { uid: 'dc-owner', email: 'dc.owner@example.test', displayName: 'Olive', role: 'owner' };
const assigner: Person = { uid: 'dc-assigner', email: 'dc.assigner@example.test', displayName: 'Ash', role: 'member', permissions: { 'chores.assign': true, 'chores.create': true } };
const plain: Person = { uid: 'dc-plain', email: 'dc.plain@example.test', displayName: 'Pat', role: 'member', permissions: { 'chores.assign': false, 'chores.create': true } };
const guest: Person = { uid: 'dc-guest', email: 'dc.guest@example.test', displayName: 'Gus', role: 'guest' };
const childEditor: Person = { uid: 'dc-child', email: 'dc.child@example.test', displayName: 'Cass', role: 'child', permissions: { 'chores.edit': true } };
const noCreate: Person = { uid: 'dc-nocreate', email: 'dc.nocreate@example.test', displayName: 'Nell', role: 'member', permissions: { 'chores.create': false } };
const KID = 'kid_DevCreateKid00000000';
const KID_ADDS = 'kid_DevCreateKidAdds000';
const TODAY = '2026-11-14';
const TOMORROW = '2026-11-15';
const created = new Set<string>();
const closers: Array<() => Promise<void>> = [];
const time = clock(Date.parse('2026-11-14T15:00:00Z'));
let tablet: Tablet;
let other: Tablet;
let assignerDb: ClientFirestore;
let plainDb: ClientFirestore;

const chores = () => house(H).collection('chores');
const read = async (id: string) => (await chores().doc(id).get()).data();
const named = async (task: string) => (await chores().where('task', '==', task).get()).docs;

const refused = async (promise: Promise<unknown>, code: string) => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
};

let at: Date;
const later = (ms: number) => new Date(at.getTime() + ms);
const opts = (when: Date = at) => ({ clock: () => when });

const request = (t: Tablet, actorUid: string, op: string, extra: Partial<DeviceChoreRequest> = {}): DeviceChoreRequest => ({
  idToken: t.idToken, householdId: H, actorUid, opId: op, ...extra,
});
type Assignee = { kind: 'none' } | { kind: 'actor' } | { kind: 'member'; uid: string };
const intent = (task: string, fields: { roomId?: string; day?: string; assignee?: Assignee } & Record<string, unknown> = {}) =>
  ({ task, roomId: '', day: TODAY, assignee: { kind: 'none' }, ...fields });
const add = (t: Tablet, actorUid: string, op: string, chore: unknown, extra: Partial<DeviceChoreRequest> = {}, when?: Date) =>
  createChoreFromTablet({ ...request(t, actorUid, op, extra), chore }, opts(when));
const undo = (t: Tablet, actorUid: string, op: string, when?: Date, extra: Partial<DeviceChoreRequest> = {}) =>
  undoCreateChoreFromTablet(request(t, actorUid, op, extra), opts(when ?? later(1000)));
const notice = (choreId: string, data: Record<string, unknown>) => house(H).collection('notifications').doc(oneTimeChoreNoticeId(choreId, data)!);

/** This week's stats for one person, counting only these chores. */
const pointsOf = async (uid: string, ids: string[]) => {
  const list = (await chores().get()).docs.filter((snap) => ids.includes(snap.id)).map((snap) => ({ id: snap.id, ...snap.data() })) as unknown as ChoreRecord[];
  const stats = computeChoreStats(list, [{ uid: owner.uid, name: 'Olive' }, { uid: assigner.uid, name: 'Ash' }, { uid: plain.uid, name: 'Pat' }], new Date(), { timeZone: TZ });
  return stats.members.find((entry) => entry.uid === uid)!;
};

before(async () => {
  await seedHousehold(H, [owner, assigner, plain, guest, noCreate, childEditor], { timeZone: TZ });
  await seedKid(H, KID, 'Mia');
  await seedKid(H, KID_ADDS, 'Remy');
  await house(H).collection('members').doc(KID_ADDS).update({ permissions: { 'chores.create': true } });
  await house(H).collection('rooms').doc('kitchen').set({ name: 'Kitchen' });
  await house(H).collection('rooms').doc('bath').set({ name: 'Bathroom' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  other = await pairTablet(H, owner, created, 'Hall tablet');
  for (const [person, assign] of [[assigner, (db: ClientFirestore) => { assignerDb = db; }], [plain, (db: ClientFirestore) => { plainDb = db; }]] as const) {
    await personToken(person);
    const session = await clientSession(await adminAuth.createCustomToken(person.uid));
    assign(session.db);
    closers.push(session.close);
  }
});

beforeEach(async () => {
  at = time.advance(61_000);
  await house(H).update({ devicePolicy: { pointsPin: 'off' } });
});

after(async () => {
  await Promise.all(closers.map((close) => close()));
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
});

describe('chores.create is face level with its Undo proven', () => {
  test('UNDO_PROVEN holds the add capabilities proven in this file; the points PIN raises them as it raises Take', () => {
    for (const capability of ['chores.create', 'chores.create.undo'] as const) {
      assert.ok(UNDO_PROVEN.has(capability), capability);
      assert.equal(requiredLevel(capability, { pointsPin: 'off', actorRole: 'child' }), 'face');
      assert.equal(requiredLevel(capability, { pointsPin: 'everyone', actorRole: 'member' }), 'pin');
    }
  });

  test('adds an up-for-grabs one-time chore in the room, due today, created by the selected person; the ledger holds who', async () => {
    const op = opId();
    const { result, level } = await add(tablet, plain.uid, op, intent('Wipe counters', { roomId: 'kitchen' }));
    assert.equal(level, 'face');
    assert.equal(result.status, 'created');
    if (result.status !== 'created') return;
    assert.deepEqual({ ...result, choreId: 'x' }, { status: 'created', choreId: 'x', task: 'Wipe counters', roomId: 'kitchen', day: TODAY, assigneeUid: '', assigneeName: 'Anyone' });
    assert.deepEqual(await read(result.choreId), {
      task: 'Wipe counters', notes: '', assignedToUid: '', assignedToDisplayName: 'Anyone',
      dueDate: '2026-11-14T18:00:00.000Z', originalDueDate: TODAY, roomIds: ['kitchen'],
      isCompleted: false, completedSubTasks: [], sourceType: 'temporary', createdByUid: plain.uid, noReward: true,
    });
    const ledger = (await house(H).collection('devices').doc(tablet.deviceId).collection('ops').doc(op).get()).data()!;
    assert.equal(ledger.state, 'applied');
    assert.equal(ledger.actorUid, plain.uid);
    assert.equal(ledger.capability, 'chores.create');
  });

  test('"for me" is the selected person; tomorrow is allowed; around the house has no room', async () => {
    const { result } = await add(tablet, plain.uid, opId(), intent('Water plants', { assignee: { kind: 'actor' }, day: TOMORROW }));
    assert.equal(result.status, 'created');
    if (result.status !== 'created') return;
    const stored = (await read(result.choreId))!;
    assert.equal(stored.assignedToUid, plain.uid);
    assert.equal(stored.assignedToDisplayName, 'Pat');
    assert.equal(stored.originalDueDate, TOMORROW);
    assert.deepEqual(stored.roomIds, []);
    // A chore you give yourself sends no notice.
    assert.equal((await notice(result.choreId, stored).get()).exists, false);
  });

  test('no reward, steps, notes, repeat or other field is accepted, and only today or tomorrow (yesterday too for a queued replay)', async () => {
    for (const extra of [{ points: 50 }, { subTasks: ['a'] }, { notes: 'x' }, { recurrence: { type: 'daily' } }, { allowance: 1 }, { createdByUid: owner.uid }]) {
      await refused(add(tablet, assigner.uid, opId(), intent('Reward me', extra)), 'invalid_input');
    }
    await refused(add(tablet, assigner.uid, opId(), intent('')), 'invalid_input');
    await refused(add(tablet, assigner.uid, opId(), intent('x'.repeat(121))), 'invalid_input');
    await refused(add(tablet, assigner.uid, opId(), intent('Bad room', { roomId: 'general' })), 'invalid_input');
    await refused(add(tablet, assigner.uid, opId(), intent('Bad who', { assignee: { kind: 'member', uid: owner.uid, points: 5 } as never })), 'invalid_input');
    await refused(add(tablet, assigner.uid, opId(), intent('Later', { day: '2026-11-16' })), 'invalid_input');
    await refused(add(tablet, assigner.uid, opId(), intent('Earlier', { day: '2026-11-13' })), 'invalid_input');
    assert.equal((await named('Reward me')).length + (await named('Later')).length + (await named('Earlier')).length, 0);
    const generation = tokenGeneration(tablet.idToken);
    const queued = await add(tablet, assigner.uid, opId(), intent('Made last night', { day: '2026-11-13' }), { queued: { createdAt: later(-60_000).toISOString(), generation } });
    assert.equal(queued.result.status, 'created');
  });

  test('a removed room and a person who cannot be given chores are recorded no-ops; their Undo answers already', async () => {
    const roomOp = opId();
    assert.deepEqual((await add(tablet, assigner.uid, roomOp, intent('Gone room', { roomId: 'garage' }))).result, { status: 'refused', reason: 'room_gone' });
    assert.equal((await undo(tablet, assigner.uid, roomOp)).status, 'already');
    for (const uid of [KID, guest.uid, 'dc-nobody']) {
      assert.deepEqual((await add(tablet, assigner.uid, opId(), intent('Not theirs', { assignee: { kind: 'member', uid } }))).result, { status: 'refused', reason: 'not_assignable' });
    }
    assert.equal((await named('Gone room')).length + (await named('Not theirs')).length, 0);
  });

  test('a kid profile adds nothing without chores.create (the child preset has none); given it, "for me" makes the kid the assignee, as Take does', async () => {
    await refused(add(tablet, KID, opId(), intent('Kid chore', { assignee: { kind: 'actor' } })), 'forbidden');
    await refused(add(tablet, KID, opId(), intent('Kid chore')), 'forbidden');
    assert.equal((await named('Kid chore')).length, 0);
    const { result } = await add(tablet, KID_ADDS, opId(), intent('Kid own chore', { assignee: { kind: 'actor' } }));
    assert.equal(result.status, 'created');
    const id = (result as { choreId: string }).choreId;
    assert.deepEqual({ uid: (await read(id))!.assignedToUid, by: (await read(id))!.createdByUid }, { uid: KID_ADDS, by: KID_ADDS });
    // CH-20 holds for a kid too: completing the chore it added earns no sticker.
    assert.equal((await completeChoreFromTablet({ ...request(tablet, KID_ADDS, opId()), choreId: id }, opts(later(1000)))).outcome.status, 'completed');
    const list = (await chores().get()).docs.filter((snap) => snap.id === id).map((snap) => ({ id: snap.id, ...snap.data() })) as unknown as ChoreRecord[];
    const stats = computeChoreStats(list, [{ uid: KID_ADDS, name: 'Remy', role: 'child' }], new Date(), { timeZone: TZ });
    assert.equal(stats.members.find((entry) => entry.uid === KID_ADDS)!.weekPoints, 0);
  });
});

describe('the seven cases of 10.4 for chores.create', () => {
  test('case 1: a phone or another tablet touched the new chore, so the Undo leaves it alone', async () => {
    const op = opId();
    const { result } = await add(tablet, assigner.uid, op, intent('Case one phone'));
    const id = (result as { choreId: string }).choreId;
    await updateDoc(doc(assignerDb, 'households', H, 'chores', id), { notes: 'Use the blue cloth' });
    await refused(undo(tablet, assigner.uid, op), 'changed_since');
    assert.equal((await read(id))!.notes, 'Use the blue cloth');

    const second = opId();
    const added = await add(tablet, assigner.uid, second, intent('Case one tablet'));
    const secondId = (added.result as { choreId: string }).choreId;
    await completeChoreFromTablet({ ...request(other, owner.uid, opId()), choreId: secondId }, opts());
    await refused(undo(tablet, assigner.uid, second), 'changed_since');
    assert.equal((await read(secondId))!.isCompleted, true);
  });

  test('case 2: after a reload the journal opId Undoes inside the window and is refused after it', async () => {
    const inside = opId();
    await add(tablet, assigner.uid, inside, intent('Case two in'));
    assert.deepEqual(await undo(tablet, assigner.uid, inside, later(9000)), { status: 'undone' });
    assert.equal((await named('Case two in')).length, 0);

    const outside = opId();
    await add(tablet, assigner.uid, outside, intent('Case two out'));
    await refused(undo(tablet, assigner.uid, outside, later(15_001)), 'undo_expired');
    assert.equal((await named('Case two out')).length, 1);
  });

  test('case 3: a dropped connection repeats the add (one chore) and the Undo (then already)', async () => {
    const op = opId();
    const first = await add(tablet, assigner.uid, op, intent('Case three'));
    const repeat = await add(tablet, assigner.uid, op, intent('Case three'), {}, later(1000));
    assert.deepEqual(repeat.result, first.result);
    assert.equal((await named('Case three')).length, 1);
    assert.equal((await undo(tablet, assigner.uid, op, later(2000))).status, 'undone');
    assert.equal((await undo(tablet, assigner.uid, op, later(3000))).status, 'already');
    assert.equal((await named('Case three')).length, 0);
  });

  test('case 4: add, Undo, then a late retry of the add is already undone', async () => {
    const op = opId();
    await add(tablet, assigner.uid, op, intent('Case four'));
    await undo(tablet, assigner.uid, op);
    await refused(add(tablet, assigner.uid, op, intent('Case four'), {}, later(2000)), 'already_undone');
    assert.equal((await named('Case four')).length, 0);
  });

  test('case 5: the Undo arrives first (a tombstone), then the add is refused', async () => {
    const op = opId();
    assert.equal((await undo(tablet, assigner.uid, op, at)).status, 'not_applied');
    await refused(add(tablet, assigner.uid, op, intent('Case five'), {}, later(1000)), 'already_undone');
    assert.equal((await named('Case five')).length, 0);
  });

  test('case 6: a queued add in flight and its Undo at once, both orders, leave no chore', async () => {
    for (const order of ['action-first', 'undo-first'] as const) {
      const task = `Case six ${order}`;
      const op = opId();
      const generation = tokenGeneration(tablet.idToken);
      const action = add(tablet, assigner.uid, op, intent(task), { queued: { createdAt: later(-30_000).toISOString(), generation } }).catch((error) => error);
      const undone = undo(tablet, assigner.uid, op, at, { queued: { createdAt: later(-25_000).toISOString(), generation } }).catch((error) => error);
      await Promise.all(order === 'action-first' ? [action, undone] : [undone, action]);
      assert.equal((await named(task)).length, 0, order);
      await refused(add(tablet, assigner.uid, op, intent(task), {}, later(1000)), 'already_undone');
    }
  });

  test('case 7: another tablet, another person, after the window or an older credential cannot Undo it', async () => {
    const op = opId();
    await add(tablet, assigner.uid, op, intent('Case seven'));
    assert.equal((await undo(other, assigner.uid, op)).status, 'not_applied');
    await refused(undo(tablet, plain.uid, op), 'forbidden');
    await refused(undo(tablet, assigner.uid, op, later(16_000)), 'undo_expired');
    assert.equal((await named('Case seven')).length, 1);

    const spare = await pairTablet(H, owner, created, 'Spare tablet');
    const spareOp = opId();
    await add(spare, assigner.uid, spareOp, intent('Case seven spare'));
    const { code } = await createDeviceRepairCode(owner, { householdId: H, deviceId: spare.deviceId });
    const repaired = await redeemDeviceCode({ code, nonce: nonce() });
    const fresh = { ...spare, idToken: (await signIn(repaired.customToken)).idToken };
    await refused(undo(fresh, assigner.uid, spareOp), 'not_undoable');
    assert.equal((await named('Case seven spare')).length, 1);
  });
});

describe('parity with a phone, assignment and points', () => {
  test("a tablet's chore is the one a phone's one-time Add Chore writes under the rules, plus the server-only noReward", async () => {
    const { result } = await add(tablet, assigner.uid, opId(), intent('Parity chore', { roomId: 'bath', assignee: { kind: 'member', uid: owner.uid } }));
    const tabletId = (result as { choreId: string }).choreId;
    const phoneRef = doc(collection(assignerDb, 'households', H, 'chores'));
    await setDoc(phoneRef, {
      task: 'Parity chore', notes: '', assignedToUid: owner.uid, assignedToDisplayName: 'Olive',
      dueDate: '2026-11-14T18:00:00.000Z', originalDueDate: TODAY, roomIds: ['bath'],
      isCompleted: false, completedSubTasks: [], sourceType: 'temporary', createdByUid: assigner.uid,
    });
    const { noReward, ...tabletFields } = (await read(tabletId))!;
    assert.equal(noReward, true);
    assert.deepEqual(tabletFields, await read(phoneRef.id));
  });

  test('naming someone else needs chores.assign, as the rules decide for a phone; with it the assignee gets the notice, which the Undo removes', async () => {
    await refused(add(tablet, plain.uid, opId(), intent('Not allowed', { assignee: { kind: 'member', uid: owner.uid } })), 'forbidden');
    assert.equal((await named('Not allowed')).length, 0);
    await assert.rejects(setDoc(doc(collection(plainDb, 'households', H, 'chores')), {
      task: 'Not allowed', notes: '', assignedToUid: owner.uid, assignedToDisplayName: 'Olive',
      dueDate: '2026-11-14T18:00:00.000Z', originalDueDate: TODAY, roomIds: [],
      isCompleted: false, completedSubTasks: [], sourceType: 'temporary', createdByUid: plain.uid,
    }), /permission/i);

    // Unassigned or for yourself needs only chores.create, on a phone and on a tablet.
    assert.equal((await add(tablet, plain.uid, opId(), intent('Allowed unassigned'))).result.status, 'created');
    await setDoc(doc(collection(plainDb, 'households', H, 'chores')), {
      task: 'Allowed unassigned', notes: '', assignedToUid: '', assignedToDisplayName: 'Anyone',
      dueDate: '2026-11-14T18:00:00.000Z', originalDueDate: TODAY, roomIds: [],
      isCompleted: false, completedSubTasks: [], sourceType: 'temporary', createdByUid: plain.uid,
    });

    const op = opId();
    const { result } = await add(tablet, assigner.uid, op, intent('For Olive', { assignee: { kind: 'member', uid: owner.uid } }));
    assert.equal(result.status === 'created' && result.assigneeName, 'Olive');
    const id = (result as { choreId: string }).choreId;
    const stored = (await read(id))!;
    const sent = notice(id, stored);
    assert.equal((await sent.get()).exists, true);
    assert.equal((await undo(tablet, assigner.uid, op)).status, 'undone');
    assert.equal(await read(id), undefined);
    assert.equal((await sent.get()).exists, false);
  });

  // Two faces at one tablet may be one person (attribution, not authentication, HH-10), so a chore
  // added at face level earns nobody anything (noReward) until an adult gives it points from a
  // personal account; CH-20 still gives its creator nothing after that.
  test('a chore added at face level earns nobody points, its creator or anyone else, until an adult gives it points on a phone', async () => {
    const own = await add(tablet, plain.uid, opId(), intent('Self credit', { assignee: { kind: 'actor' } }));
    const ownId = (own.result as { choreId: string }).choreId;
    assert.equal((await completeChoreFromTablet({ ...request(tablet, plain.uid, opId()), choreId: ownId }, opts(later(1000)))).outcome.status, 'completed');
    assert.equal((await pointsOf(plain.uid, [ownId])).weekPoints, 0);

    const shared = await add(tablet, plain.uid, opId(), intent('Shared credit'));
    const sharedId = (shared.result as { choreId: string }).choreId;
    assert.equal((await completeChoreFromTablet({ ...request(tablet, owner.uid, opId()), choreId: sharedId }, opts(later(2000)))).outcome.status, 'completed');
    assert.equal((await pointsOf(owner.uid, [sharedId])).weekPoints, 0, 'another face completing it earns nothing either');
    assert.equal((await read(sharedId))!.noReward, true);

    // An adult with chores.edit gives one its points from their phone; a child account cannot; a tablet face never.
    const given = await add(tablet, plain.uid, opId(), intent('Given credit'));
    const givenId = (given.result as { choreId: string }).choreId;
    const byChild = await giveChorePoints({ idToken: await personToken(childEditor), householdId: H, choreId: givenId });
    assert.equal(byChild.ok ? 'ok' : byChild.code, 'forbidden');
    const byTabletToken = await giveChorePoints({ idToken: tablet.idToken, householdId: H, choreId: givenId });
    assert.equal(byTabletToken.ok, false);
    assert.equal((await read(givenId))!.noReward, true);
    const byOwner = await giveChorePoints({ idToken: await personToken(owner), householdId: H, choreId: givenId });
    assert.deepEqual(byOwner, { ok: true, data: { status: 'given' } });
    assert.equal((await read(givenId))!.noReward, undefined);
    assert.deepEqual(await giveChorePoints({ idToken: await personToken(owner), householdId: H, choreId: givenId }), { ok: true, data: { status: 'already' } });
    assert.equal((await completeChoreFromTablet({ ...request(tablet, owner.uid, opId()), choreId: givenId }, opts(later(3000)))).outcome.status, 'completed');
    assert.ok((await pointsOf(owner.uid, [givenId])).weekPoints > 0);
    // A completed chore keeps what it earned: nothing.
    assert.deepEqual(await giveChorePoints({ idToken: await personToken(owner), householdId: H, choreId: sharedId }), { ok: true, data: { status: 'completed' } });
  });
});

describe('who may, and where', () => {
  test('chores.create decides, as on a phone; a guest is never an actor; the points PIN Everyone asks for the PIN', async () => {
    await refused(add(tablet, noCreate.uid, opId(), intent('Who may')), 'forbidden');
    await refused(add(tablet, guest.uid, opId(), intent('Who may')), 'actor_guest');
    await refused(add(tablet, '', opId(), intent('Who may')), 'actor_required');
    await house(H).update({ devicePolicy: { pointsPin: 'everyone' } });
    await refused(add(tablet, assigner.uid, opId(), intent('Who may')), 'no_pin_set');
    assert.equal((await named('Who may')).length, 0);
  });

  test('a tablet with Chores switched off is refused (section_off); a personal token is not a tablet', async () => {
    const off = await pairTablet(H, owner, created, 'Garage tablet');
    await updateDeviceSettings(owner, { householdId: H, deviceId: off.deviceId, patch: { sections: { chores: false } } });
    await refused(add(off, assigner.uid, opId(), intent('Where')), 'section_off');
    const personal = await createChoreFromTabletAction({ idToken: await personToken(owner), householdId: H, actorUid: assigner.uid, opId: opId(), chore: intent('Where') as never });
    assert.equal(personal.ok ? 'ok' : personal.code, 'not_a_device');
    assert.equal((await named('Where')).length, 0);
  });

  test('answers to a tablet carry no email', async () => {
    const answer = await add(tablet, assigner.uid, opId(), intent('No email', { assignee: { kind: 'member', uid: owner.uid } }));
    assert.equal(JSON.stringify(answer).includes('@'), false);
  });
});
