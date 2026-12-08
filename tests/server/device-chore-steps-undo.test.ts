import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { arrayRemove, arrayUnion, doc, updateDoc, type Firestore as ClientFirestore } from 'firebase/firestore';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import {
  completeChoreFromTablet,
  tickChoreStepFromTablet,
  undoChoreCompletionFromTablet,
  undoTickChoreStepFromTablet,
  type DeviceChoreRequest,
} from '../../src/lib/server/device-chores';
import { completeChoresAs, reopenChoreAs } from '../../src/lib/server/chore-completion';
import { createDeviceRepairCode, redeemDeviceCode, updateDeviceSettings } from '../../src/lib/server/device-management';
import { computeChoreStats } from '../../src/lib/chores/stats';
import type { ChoreRecord } from '../../src/lib/chores/dates';
import { UNDO_PROVEN, requiredLevel } from '../../src/lib/devices/action-policy';
import { tickChoreStepFromTabletAction } from '../../src/app/chores/device-actions';
import { clientSession, deleteDeviceUsers, nonce, personToken, seedHousehold, signIn, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, seedKid, tokenGeneration, type Tablet } from './device-actor-helpers';

// The Undo proof for chore steps on wall tablets (audit 3 CH3-1; design 10.4, tracker WT-20f):
// for `chores.steps.tick` (tick and untick), with real ID tokens: (1) a phone or another tablet
// changes the step or the chore in between, so the Undo leaves it alone, (2) a reload Undoes by
// the journal's opId inside the window and is refused after it, (3) a dropped connection
// repeats the tick (one write) and the Undo (then already), (4) tick, Undo, late retry,
// (5) Undo before the tick, (6) a queued tick in flight with its Undo concurrently, both
// orders, (7) the wrong principal. Plus: the write is only that step (a phone's write under
// the rules gives the same document), two devices' steps both count, no points and no
// completion from a step, the last step through chores.complete (photo proof refused for a
// kid, points once), the points PIN, permissions, the section switch and a personal token.

const H = 'dev-steps-house';
const TZ = 'America/Chicago';
const owner: Person = { uid: 'ds-owner', email: 'ds.owner@example.test', displayName: 'Olive', role: 'owner' };
const member: Person = { uid: 'ds-member', email: 'ds.member@example.test', displayName: 'Max', role: 'member' };
const child: Person = { uid: 'ds-child', email: 'ds.child@example.test', displayName: 'Cleo', role: 'child' };
const guest: Person = { uid: 'ds-guest', email: 'ds.guest@example.test', displayName: 'Gus', role: 'guest' };
const noComplete: Person = { uid: 'ds-nocomplete', email: 'ds.nocomplete@example.test', displayName: 'Nell', role: 'member', permissions: { 'chores.complete': false } };
const KID = 'kid_DevStepsKid000000000';
const STEPS = ['Top rack', 'Bottom rack', 'Cutlery'];
const created = new Set<string>();
const closers: Array<() => Promise<void>> = [];
const time = clock(Date.parse('2026-11-14T15:00:00Z'));
let tablet: Tablet;
let other: Tablet;
let memberDb: ClientFirestore;

const chore = (id: string) => house(H).collection('chores').doc(id);
const read = async (id: string) => (await chore(id).get()).data()!;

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
const tick = (t: Tablet, actorUid: string, op: string, choreId: string, step: string, done = true, extra: Partial<DeviceChoreRequest> = {}, when?: Date) =>
  tickChoreStepFromTablet({ ...request(t, actorUid, op, extra), choreId, step, done }, opts(when));
const undo = (t: Tablet, actorUid: string, op: string, when?: Date, extra: Partial<DeviceChoreRequest> = {}) =>
  undoTickChoreStepFromTablet(request(t, actorUid, op, extra), opts(when ?? later(1000)));

const seedChore = (id: string, fields: Record<string, unknown> = {}) => chore(id).set({
  task: 'Unload the dishwasher', dueDate: '2026-11-14T18:00:00.000Z', originalDueDate: '2026-11-14', isCompleted: false,
  subTasks: STEPS, completedSubTasks: [], roomIds: [], assignedToUid: '', assignedToDisplayName: 'Unassigned', ...fields,
});

/** This week's stats for one person, counting only these chores. */
const pointsOf = async (uid: string, ids: string[]) => {
  const chores = (await house(H).collection('chores').get()).docs.filter((snap) => ids.includes(snap.id)).map((snap) => ({ id: snap.id, ...snap.data() })) as unknown as ChoreRecord[];
  // A completion's instant is the server's stamp (`completedAtServer`, the real time), so its week is this one.
  const stats = computeChoreStats(chores, [{ uid: owner.uid, name: 'Olive' }, { uid: member.uid, name: 'Max' }, { uid: KID, name: 'Mia', role: 'child' }], new Date(), { timeZone: TZ });
  return stats.members.find((entry) => entry.uid === uid)!;
};

before(async () => {
  await seedHousehold(H, [owner, member, child, guest, noComplete], { timeZone: TZ });
  await seedKid(H, KID, 'Mia');
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  other = await pairTablet(H, owner, created, 'Hall tablet');
  await personToken(member);
  const session = await clientSession(await adminAuth.createCustomToken(member.uid));
  memberDb = session.db;
  closers.push(session.close);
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

describe('chores.steps.tick is face level with its Undo proven', () => {
  test('UNDO_PROVEN holds the step capabilities proven in this file; the points PIN never raises them', () => {
    for (const capability of ['chores.steps.tick', 'chores.steps.tick.undo'] as const) {
      assert.ok(UNDO_PROVEN.has(capability), capability);
      assert.equal(requiredLevel(capability, { pointsPin: 'everyone', actorRole: 'child' }), 'face');
    }
  });

  test('ticks only that step for the selected person: no completion, no points, no attribution on the chore; the ledger holds who', async () => {
    await seedChore('s-credit');
    const op = opId();
    const { result, level } = await tick(tablet, KID, op, 's-credit', 'Top rack');
    assert.equal(level, 'face');
    assert.deepEqual(result, { status: 'ticked', choreId: 's-credit', step: 'Top rack', completedSubTasks: ['Top rack'] });
    const stored = await read('s-credit');
    assert.deepEqual(stored.completedSubTasks, ['Top rack']);
    assert.equal(stored.isCompleted, false);
    for (const field of ['completedByUid', 'completedByName', 'completionId', 'completedAt', 'completedAtServer', 'deviceAttribution', 'proof']) assert.equal(stored[field], undefined, field);
    const ledger = (await house(H).collection('devices').doc(tablet.deviceId).collection('ops').doc(op).get()).data()!;
    assert.equal(ledger.state, 'applied');
    assert.equal(ledger.actorUid, KID);
    assert.equal(ledger.capability, 'chores.steps.tick');
    assert.equal((await pointsOf(KID, ['s-credit'])).weekPoints, 0);
    // Untick.
    const back = await tick(tablet, KID, opId(), 's-credit', 'Top rack', false, {}, later(1000));
    assert.equal(back.result.status, 'unticked');
    assert.deepEqual((await read('s-credit')).completedSubTasks, []);
  });

  test('two tablets ticking different steps at once both count (arrayUnion, as on phones)', async () => {
    await seedChore('s-both');
    await Promise.all([tick(tablet, member.uid, opId(), 's-both', 'Top rack'), tick(other, child.uid, opId(), 's-both', 'Cutlery')]);
    assert.deepEqual([...(await read('s-both')).completedSubTasks].sort(), ['Cutlery', 'Top rack']);
  });

  test('no-ops are recorded and their Undo answers already: a step already as asked, a completed chore, a step that is gone', async () => {
    await seedChore('s-noop', { completedSubTasks: ['Top rack'] });
    const same = opId();
    assert.equal((await tick(tablet, member.uid, same, 's-noop', 'Top rack')).result.status, 'unchanged');
    assert.equal((await undo(tablet, member.uid, same)).status, 'already');
    assert.deepEqual((await read('s-noop')).completedSubTasks, ['Top rack']);

    await seedChore('s-done', { isCompleted: true, completedAt: '2026-11-14T15:00:00.000Z', completedByUid: owner.uid, completionId: 'x' });
    const doneOp = opId();
    assert.equal((await tick(tablet, member.uid, doneOp, 's-done', 'Cutlery')).result.status, 'completed');
    assert.deepEqual((await read('s-done')).completedSubTasks, []);
    assert.equal((await undo(tablet, member.uid, doneOp)).status, 'already');

    await seedChore('s-gone');
    assert.equal((await tick(tablet, member.uid, opId(), 's-gone', 'Mop the floor')).result.status, 'gone');
    assert.equal((await tick(tablet, member.uid, opId(), 's-missing', 'Top rack')).result.status, 'gone');
    await refused(tick(tablet, member.uid, opId(), 's-gone', ''), 'invalid_input');
    await refused(tickChoreStepFromTablet({ ...request(tablet, member.uid, opId()), choreId: 's-gone', step: 'Top rack', done: 'yes' }, opts()), 'invalid_input');
  });
});

describe('the seven cases of 10.4 for chores.steps.tick', () => {
  test('case 1: a phone or another tablet changed the step (or completed the chore) in between, so the Undo leaves it alone', async () => {
    await seedChore('s-phone');
    const op = opId();
    await tick(tablet, member.uid, op, 's-phone', 'Top rack');
    // The phone unticks it meanwhile.
    await updateDoc(doc(memberDb, 'households', H, 'chores', 's-phone'), { completedSubTasks: arrayRemove('Top rack') });
    await refused(undo(tablet, member.uid, op), 'changed_since');
    assert.deepEqual((await read('s-phone')).completedSubTasks, []);

    await seedChore('s-other-tablet');
    const first = opId();
    await tick(tablet, member.uid, first, 's-other-tablet', 'Cutlery');
    await completeChoreFromTablet({ ...request(other, owner.uid, opId()), choreId: 's-other-tablet' }, opts());
    await refused(undo(tablet, member.uid, first), 'changed_since');
    const stored = await read('s-other-tablet');
    assert.equal(stored.isCompleted, true);
    assert.deepEqual(stored.completedSubTasks, STEPS);
  });

  test('case 2: after a reload the journal opId Undoes inside the window and is refused after it', async () => {
    await seedChore('s-reload-in');
    const inside = opId();
    await tick(tablet, member.uid, inside, 's-reload-in', 'Bottom rack');
    assert.deepEqual(await undo(tablet, member.uid, inside, later(9000)), { status: 'undone', completedSubTasks: [] });
    assert.deepEqual((await read('s-reload-in')).completedSubTasks, []);

    await seedChore('s-reload-out');
    const outside = opId();
    await tick(tablet, member.uid, outside, 's-reload-out', 'Bottom rack');
    await refused(undo(tablet, member.uid, outside, later(15_001)), 'undo_expired');
    assert.deepEqual((await read('s-reload-out')).completedSubTasks, ['Bottom rack']);
  });

  test('case 3: a dropped connection repeats the tick (one write) and the Undo (then already)', async () => {
    await seedChore('s-dropped', { completedSubTasks: ['Cutlery'] });
    const op = opId();
    const first = await tick(tablet, member.uid, op, 's-dropped', 'Top rack');
    // Someone unticks Cutlery meanwhile; the repeat replays the stored answer and writes nothing.
    await chore('s-dropped').update({ completedSubTasks: ['Top rack'] });
    const repeat = await tick(tablet, member.uid, op, 's-dropped', 'Top rack', true, {}, later(1000));
    assert.deepEqual(repeat.result, first.result);
    assert.deepEqual((await read('s-dropped')).completedSubTasks, ['Top rack']);
    assert.equal((await undo(tablet, member.uid, op, later(2000))).status, 'undone');
    assert.equal((await undo(tablet, member.uid, op, later(3000))).status, 'already');
    assert.deepEqual((await read('s-dropped')).completedSubTasks, []);
  });

  test('case 4: tick, Undo, then a late retry of the tick is already undone', async () => {
    await seedChore('s-late');
    const op = opId();
    await tick(tablet, member.uid, op, 's-late', 'Top rack');
    await undo(tablet, member.uid, op);
    await refused(tick(tablet, member.uid, op, 's-late', 'Top rack', true, {}, later(2000)), 'already_undone');
    assert.deepEqual((await read('s-late')).completedSubTasks, []);
  });

  test('case 5: the Undo arrives first (a tombstone), then the tick is refused', async () => {
    await seedChore('s-first');
    const op = opId();
    assert.equal((await undo(tablet, member.uid, op, at)).status, 'not_applied');
    await refused(tick(tablet, member.uid, op, 's-first', 'Top rack', true, {}, later(1000)), 'already_undone');
    assert.deepEqual((await read('s-first')).completedSubTasks, []);
  });

  test('case 6: a queued tick in flight and its Undo at once, both orders, leave the step as it was', async () => {
    for (const order of ['action-first', 'undo-first'] as const) {
      const id = `s-race-${order}`;
      await seedChore(id);
      const op = opId();
      const generation = tokenGeneration(tablet.idToken);
      const action = tick(tablet, member.uid, op, id, 'Cutlery', true, { queued: { createdAt: later(-30_000).toISOString(), generation } }).catch((error) => error);
      const undone = undo(tablet, member.uid, op, at, { queued: { createdAt: later(-25_000).toISOString(), generation } }).catch((error) => error);
      await Promise.all(order === 'action-first' ? [action, undone] : [undone, action]);
      assert.deepEqual((await read(id)).completedSubTasks, [], order);
      await refused(tick(tablet, member.uid, op, id, 'Cutlery', true, {}, later(1000)), 'already_undone');
    }
  });

  test('case 7: another tablet, another person, after the window or an older credential cannot Undo it', async () => {
    await seedChore('s-principal');
    const op = opId();
    await tick(tablet, member.uid, op, 's-principal', 'Top rack');
    assert.equal((await undo(other, member.uid, op)).status, 'not_applied');
    await refused(undo(tablet, child.uid, op), 'forbidden');
    await refused(undo(tablet, member.uid, op, later(16_000)), 'undo_expired');
    assert.deepEqual((await read('s-principal')).completedSubTasks, ['Top rack']);

    const spare = await pairTablet(H, owner, created, 'Spare tablet');
    await seedChore('s-generation');
    const spareOp = opId();
    await tick(spare, member.uid, spareOp, 's-generation', 'Top rack');
    const { code } = await createDeviceRepairCode(owner, { householdId: H, deviceId: spare.deviceId });
    const repaired = await redeemDeviceCode({ code, nonce: nonce() });
    const fresh = { ...spare, idToken: (await signIn(repaired.customToken)).idToken };
    await refused(undo(fresh, member.uid, spareOp), 'not_undoable');
    assert.deepEqual((await read('s-generation')).completedSubTasks, ['Top rack']);
  });
});

describe('parity with a phone, completion, points and photo proof', () => {
  test("a tablet's tick and untick leave the same chore a phone's step write leaves under the rules", async () => {
    await seedChore('p-phone', { completedSubTasks: ['Cutlery'] });
    await seedChore('p-tablet', { completedSubTasks: ['Cutlery'] });
    await updateDoc(doc(memberDb, 'households', H, 'chores', 'p-phone'), { completedSubTasks: arrayUnion('Top rack') });
    await tick(tablet, member.uid, opId(), 'p-tablet', 'Top rack');
    assert.deepEqual(await read('p-tablet'), await read('p-phone'));
    await updateDoc(doc(memberDb, 'households', H, 'chores', 'p-phone'), { completedSubTasks: arrayRemove('Cutlery') });
    await tick(tablet, member.uid, opId(), 'p-tablet', 'Cutlery', false, {}, later(1000));
    assert.deepEqual(await read('p-tablet'), await read('p-phone'));
  });

  test('the last step goes through chores.complete: every step ticked, the same points as a phone completion, credited once (a retry replays)', async () => {
    await seedChore('p-last-tablet', { completedSubTasks: ['Top rack', 'Bottom rack'] });
    await seedChore('p-last-phone', { completedSubTasks: ['Top rack', 'Bottom rack'] });
    const op = opId();
    const first = await completeChoreFromTablet({ ...request(tablet, member.uid, op), choreId: 'p-last-tablet' }, opts());
    const again = await completeChoreFromTablet({ ...request(tablet, member.uid, op), choreId: 'p-last-tablet' }, opts(later(1000)));
    assert.equal(first.outcome.status, 'completed');
    assert.deepEqual(again.outcome, first.outcome);
    await completeChoresAs(adminDb, owner, H, { choreIds: ['p-last-phone'], completeSubTasks: true }, at);
    const [tabletDone, phoneDone] = [await read('p-last-tablet'), await read('p-last-phone')];
    assert.deepEqual(tabletDone.completedSubTasks, STEPS);
    assert.deepEqual(phoneDone.completedSubTasks, STEPS);
    // Base 10 + 3 steps x 2 (+ 5 when on time), once each, the same for the tablet and the phone.
    const tabletPoints = (await pointsOf(member.uid, ['p-last-tablet'])).weekPoints;
    assert.ok(tabletPoints === 16 || tabletPoints === 21, String(tabletPoints));
    assert.equal((await pointsOf(owner.uid, ['p-last-phone'])).weekPoints, tabletPoints);
    assert.equal((await pointsOf(member.uid, ['p-last-tablet', 'p-last-phone'])).weekCompleted, 1, 'one completion credited to the tablet person');
    // Its Undo puts the steps back as they were before the last tick.
    assert.equal((await undoChoreCompletionFromTablet(request(tablet, member.uid, op), opts(later(2000)))).status, 'undone');
    assert.deepEqual((await read('p-last-tablet')).completedSubTasks, ['Top rack', 'Bottom rack']);
    assert.equal((await pointsOf(member.uid, ['p-last-tablet'])).weekPoints, 0);
  });

  test('finishing every step never bypasses photo proof: a kid gets refused: photo, and ticks alone complete nothing', async () => {
    await house(H).collection('chore-templates').doc('tpl-photo').set({ task: 'Make the bed', requiresPhoto: true, subTasks: ['Pillows', 'Duvet'] });
    await seedChore('p-photo', { templateId: 'tpl-photo', subTasks: ['Pillows', 'Duvet'] });
    await tick(tablet, KID, opId(), 'p-photo', 'Pillows');
    const { outcome } = await completeChoreFromTablet({ ...request(tablet, KID, opId()), choreId: 'p-photo' }, opts(later(1000)));
    assert.deepEqual(outcome, { choreId: 'p-photo', status: 'refused', refused: 'photo' });
    // A raw tick of the last step records it and completes nothing.
    assert.equal((await tick(tablet, KID, opId(), 'p-photo', 'Duvet', true, {}, later(2000))).result.status, 'ticked');
    const stored = await read('p-photo');
    assert.deepEqual(stored.completedSubTasks, ['Pillows', 'Duvet']);
    assert.equal(stored.isCompleted, false);
    assert.equal(stored.completedByUid, undefined);
    assert.equal(stored.proof, undefined);
    assert.equal((await pointsOf(KID, ['p-photo'])).stickers, 0);
    // An adult completes it as on a phone (the proof rule is the kid's).
    assert.equal((await completeChoreFromTablet({ ...request(tablet, member.uid, opId()), choreId: 'p-photo' }, opts(later(3000)))).outcome.status, 'completed');
  });

  test('with the points PIN set to Everyone a step stays face level; completing still asks for the PIN', async () => {
    await house(H).update({ devicePolicy: { pointsPin: 'everyone' } });
    await seedChore('p-pin');
    assert.equal((await tick(tablet, member.uid, opId(), 'p-pin', 'Top rack')).level, 'face');
    await refused(completeChoreFromTablet({ ...request(tablet, member.uid, opId()), choreId: 'p-pin' }, opts()), 'no_pin_set');
    assert.equal((await read('p-pin')).isCompleted, false);
  });

  test('after a reopen (steps stay ticked) a step can be unticked again', async () => {
    await seedChore('p-reopen');
    await completeChoresAs(adminDb, owner, H, { choreIds: ['p-reopen'], completeSubTasks: true }, at);
    await reopenChoreAs(adminDb, H, { choreId: 'p-reopen' });
    assert.equal((await tick(tablet, member.uid, opId(), 'p-reopen', 'Top rack', false)).result.status, 'unticked');
  });
});

describe('who may, and where', () => {
  test('chores.complete decides, as on a phone; a guest is never an actor', async () => {
    await seedChore('w-perm');
    await refused(tick(tablet, noComplete.uid, opId(), 'w-perm', 'Top rack'), 'forbidden');
    await refused(tick(tablet, guest.uid, opId(), 'w-perm', 'Top rack'), 'actor_guest');
    await refused(tick(tablet, '', opId(), 'w-perm', 'Top rack'), 'actor_required');
    assert.deepEqual((await read('w-perm')).completedSubTasks, []);
  });

  test('a tablet with Chores switched off is refused (section_off); a personal token is not a tablet', async () => {
    await seedChore('w-section');
    const off = await pairTablet(H, owner, created, 'Garage tablet');
    await updateDeviceSettings(owner, { householdId: H, deviceId: off.deviceId, patch: { sections: { chores: false } } });
    await refused(tick(off, member.uid, opId(), 'w-section', 'Top rack'), 'section_off');
    const personal = await tickChoreStepFromTabletAction({ idToken: await personToken(owner), householdId: H, actorUid: member.uid, opId: opId(), choreId: 'w-section', step: 'Top rack', done: true });
    assert.equal(personal.ok ? 'ok' : personal.code, 'not_a_device');
    assert.deepEqual((await read('w-section')).completedSubTasks, []);
  });

  test('answers to a tablet carry no email', async () => {
    await seedChore('w-email', { assignedToEmail: 'someone@example.test' });
    const answer = await tick(tablet, member.uid, opId(), 'w-email', 'Top rack');
    assert.equal(JSON.stringify(answer).includes('@'), false);
  });
});
