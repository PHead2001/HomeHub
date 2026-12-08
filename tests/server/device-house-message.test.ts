import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import { postHouseMessageFromTablet } from '../../src/lib/server/device-house';
import { DEVICE_HOUSE_MESSAGE_BUDGET, postHouseAnnouncement } from '../../src/lib/server/house-announcements';
import { takeRateBudgets } from '../../src/lib/server/rate-budget';
import { OperationError } from '../../src/lib/server/operation-errors';
import { HOUSE_MESSAGE_DUPLICATE_WINDOW_MS } from '../../src/lib/house-announcements';
import { MEMBER_NOTICE_BUDGETS } from '../../src/lib/server/notices';
import { deleteDeviceUsers, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, seedKid, tokenGeneration, type Tablet } from './device-actor-helpers';

// Message the house from a wall tablet (OD-9 b, HO3-5) against the emulators, with real ID
// tokens: face level for an owner or admin (by role, as on a phone) and refused to everyone
// else; the sender, the tablet and its room come from the server's records, never the
// request; a resend of the same opId answers as before (one notice, one budget charge); the
// same text within the duplicate window is the message already sent; the tablet's own budget,
// the person's and the household's are durable; a queued send is refused; and a phone's and a
// tablet's message are the same notice apart from the tablet's attribution.

const H = 'dev-house-message';
const owner: Person = { uid: 'dhm-owner', email: 'dhm.owner@example.test', displayName: 'Olive Stone', role: 'owner' };
const admin: Person = { uid: 'dhm-admin', email: 'dhm.admin@example.test', displayName: 'Ada', role: 'admin' };
const member: Person = { uid: 'dhm-member', email: 'dhm.member@example.test', displayName: 'Max', role: 'member', permissions: { 'notifications.view': true } };
const child: Person = { uid: 'dhm-child', email: 'dhm.child@example.test', displayName: 'Cleo', role: 'child', permissions: { 'notifications.view': true } };
const guest: Person = { uid: 'dhm-guest', email: 'dhm.guest@example.test', displayName: 'Gus', role: 'guest', permissions: { 'notifications.view': true } };
const KID = 'kid_dhm_pip';
const created = new Set<string>();
const time = clock(Date.parse('2026-12-07T17:00:00Z'));
let kitchen: Tablet;
let hall: Tablet;
let at: Date;

const notices = async () => (await house(H).collection('notifications').where('sourceType', '==', 'house-announcement').get()).docs;
/** A durable budget's stored state (its document id is the key), to compare before and after. */
const budgetCount = async (key: string) => JSON.stringify((await adminDb.collection('rateBudgets').doc(key).get()).data() ?? null);
const send = (t: Tablet, who: Person | string, op: string, fields: Record<string, unknown> = {}, when: Date = at) =>
  postHouseMessageFromTablet({
    idToken: t.idToken, householdId: H, actorUid: typeof who === 'string' ? who : who.uid, opId: op,
    message: 'Dinner is ready.', hours: 2, push: true, ...fields,
  } as Parameters<typeof postHouseMessageFromTablet>[0], { clock: () => when });
const refused = async (promise: Promise<unknown>, code: string) => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
};

before(async () => {
  await seedHousehold(H, [owner, admin, member, child, guest], { timeZone: 'America/Chicago' });
  await seedKid(H, KID, 'Pip');
  kitchen = await pairTablet(H, owner, created, 'Kitchen tablet');
  hall = await pairTablet(H, owner, created, 'Hall tablet');
});

beforeEach(async () => {
  at = time.advance(61 * 60_000);
  // Each test starts with no message state and fresh notice budgets.
  await adminDb.recursiveDelete(house(H).collection('notifications'));
  await adminDb.recursiveDelete(house(H).collection('house-message-state'));
  const budgets = await adminDb.collection('rateBudgets').listDocuments();
  await Promise.all(budgets.filter((ref) => ref.id.includes(H)).map((ref) => ref.delete()));
});

after(async () => {
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
});

describe('Message the house from a tablet (OD-9 b)', () => {
  test('an owner at face level: one notice with the sender, the tablet and its room, pushed, logged', async () => {
    const op = opId();
    const answer = await send(kitchen, owner, op);
    assert.equal(answer.level, 'face');
    assert.equal(answer.result.status, 'sent');
    assert.equal(answer.result.id, `house-announcement-${op}`);
    const [notice] = await notices();
    const data = notice.data();
    assert.equal(data.title, 'House message from Olive Stone · Kitchen');
    assert.equal(data.message, 'Dinner is ready.');
    assert.equal(data.room, 'Kitchen');
    assert.equal(data.category, 'general');
    assert.deepEqual(data.audience, ['*']);
    assert.equal(data.createdByUid, owner.uid);
    assert.equal('silent' in data, false, 'a quick message is pushed (held during quiet hours by the push policy)');
    assert.equal(data.expiresAt.toMillis(), at.getTime() + 2 * 3600_000);
    assert.equal(data.deviceAttribution.deviceId, kitchen.deviceId);
    assert.equal(data.deviceAttribution.deviceName, 'Kitchen tablet');
    assert.equal(data.deviceAttribution.actorUid, owner.uid);
    assert.equal(data.deviceAttribution.level, 'face');
    assert.equal(JSON.stringify(data).includes('@'), false, 'no email');
    const logs = (await house(H).collection('auditLogs').where('action', '==', 'household.message_posted').get()).docs.map((d) => d.data());
    const log = logs.find((entry) => entry.details?.deviceId === kitchen.deviceId && entry.createdAt === at.toISOString());
    assert.ok(log, 'logged with the tablet');
    assert.equal(log.details.via, 'device');
    assert.equal(log.details.room, 'Kitchen');
    assert.equal(log.actorUid, owner.uid);
  });

  test('an admin may send too; members, children, kid profiles and guests are refused and nothing is written', async () => {
    assert.equal((await send(hall, admin, opId(), { message: 'Come downstairs.' })).result.status, 'sent');
    for (const person of [member, child]) await refused(send(kitchen, person, opId(), { message: `From ${person.uid}` }), 'forbidden');
    // A guest is refused before any capability (guests act on no tablet action).
    await refused(send(kitchen, guest, opId(), { message: 'From the guest' }), 'actor_guest');
    await refused(send(kitchen, KID, opId(), { message: 'From the kid' }), 'forbidden');
    const all = await notices();
    assert.equal(all.length, 1);
    assert.equal(all[0].get('createdByUid'), admin.uid);
    assert.equal(all[0].get('room'), 'Kitchen', 'the hall tablet was paired with the Kitchen room too');
  });

  test('the sender, tablet and room never come from the request', async () => {
    const answer = await send(kitchen, owner, opId(), {
      message: "I'm heading out.", room: 'Garage', deviceName: 'Fake', title: 'Spoofed', deviceAttribution: { deviceId: 'other' }, createdByUid: member.uid,
    });
    const data = (await house(H).collection('notifications').doc(answer.result.id).get()).data()!;
    assert.equal(data.room, 'Kitchen');
    assert.equal(data.title, 'House message from Olive Stone · Kitchen');
    assert.equal(data.deviceAttribution.deviceId, kitchen.deviceId);
    assert.equal(data.createdByUid, owner.uid);
  });

  test('a resend of the same opId answers as before: one notice, one budget charge; the same opId with other text is a conflict', async () => {
    const op = opId();
    const first = await send(kitchen, owner, op);
    const before = await budgetCount(`house-message:device:${H}:${kitchen.deviceId}`);
    const again = await send(kitchen, owner, op, {}, new Date(at.getTime() + 5_000));
    assert.deepEqual(again.result, first.result);
    assert.equal((await notices()).length, 1);
    assert.equal(await budgetCount(`house-message:device:${H}:${kitchen.deviceId}`), before, 'the replay spent nothing');
    await refused(send(kitchen, owner, op, { message: 'Something else' }, new Date(at.getTime() + 6_000)), 'conflict');
    assert.equal((await notices()).length, 1);
  });

  test('the same text within the duplicate window is the message already sent, from any tablet or person', async () => {
    const first = await send(kitchen, owner, opId());
    const twin = await send(hall, admin, opId(), { message: '  dinner is READY ' }, new Date(at.getTime() + 30_000));
    assert.equal(twin.result.status, 'duplicate');
    assert.equal(twin.result.id, first.result.id);
    const phone = await postHouseAnnouncement(admin, { householdId: H, message: 'Dinner is ready!', hours: 2, push: true, opId: opId() }, new Date(at.getTime() + 60_000));
    assert.equal(phone.status, 'duplicate');
    assert.equal((await notices()).length, 1);
    // Another message in between does not reopen the first one (Codex #357): every message of
    // the window counts, from a tablet or a phone.
    const other = await send(hall, admin, opId(), { message: 'Come downstairs.' }, new Date(at.getTime() + 70_000));
    assert.equal(other.result.status, 'sent');
    const again = await send(kitchen, owner, opId(), { message: 'Dinner is ready.' }, new Date(at.getTime() + 80_000));
    assert.equal(again.result.status, 'duplicate');
    assert.equal(again.result.id, first.result.id);
    const phoneAgain = await postHouseAnnouncement(owner, { householdId: H, message: 'come downstairs', hours: 2, push: true, opId: opId() }, new Date(at.getTime() + 90_000));
    assert.equal(phoneAgain.status, 'duplicate');
    assert.equal(phoneAgain.id, other.result.id);
    assert.equal((await notices()).length, 2);
    // After the window it is a new message.
    const later = await send(kitchen, owner, opId(), {}, new Date(at.getTime() + HOUSE_MESSAGE_DUPLICATE_WINDOW_MS + 1_000));
    assert.equal(later.result.status, 'sent');
    assert.equal((await notices()).length, 3);
  });

  test('a queued send is refused (never sent late) and writes nothing', async () => {
    await refused(postHouseMessageFromTablet({
      idToken: kitchen.idToken, householdId: H, actorUid: owner.uid, opId: opId(), message: 'Dinner is ready.', hours: 2, push: true,
      queued: { createdAt: new Date(at.getTime() - 60_000).toISOString(), generation: tokenGeneration(kitchen.idToken) },
    }, { clock: () => at }), 'invalid_input');
    assert.equal((await notices()).length, 0);
  });

  test('bad input is refused before anything is written', async () => {
    await refused(send(kitchen, owner, opId(), { message: '   ' }), 'invalid_input');
    await refused(send(kitchen, owner, opId(), { message: 'x'.repeat(201) }), 'invalid_input');
    await refused(send(kitchen, owner, opId(), { hours: 1000 }), 'invalid_input');
    await refused(send(kitchen, owner, opId(), { push: 'yes' }), 'invalid_input');
    assert.equal((await notices()).length, 0);
  });

  test("the tablet's own hourly budget: the next message is refused, another tablet still sends", async () => {
    let when = at;
    for (let i = 0; i < DEVICE_HOUSE_MESSAGE_BUDGET.perDevice; i++) {
      when = new Date(when.getTime() + 61_000);
      // Alternate the sender so no person's own budget is the limit.
      assert.equal((await send(kitchen, i % 2 ? admin : owner, opId(), { message: `Note ${i}` }, when)).result.status, 'sent');
    }
    when = new Date(when.getTime() + 61_000);
    await refused(send(kitchen, admin, opId(), { message: 'One more' }, when), 'rate_limited');
    assert.equal((await send(hall, admin, opId(), { message: 'From the hall' }, new Date(when.getTime() + 61_000))).result.status, 'sent');
    time.advance(30 * 61_000);
  });

  test("the person's and the household's notice budgets apply to a tablet's message", async () => {
    const window = MEMBER_NOTICE_BUDGETS.windowMs;
    const sender = { key: `notice:member:sender:${H}:${owner.uid}`, limit: MEMBER_NOTICE_BUDGETS.perSender, windowMs: window };
    for (let i = 0; i < MEMBER_NOTICE_BUDGETS.perSender; i++) await takeRateBudgets(adminDb, [sender], at.getTime());
    await refused(send(kitchen, owner, opId(), { message: 'Over my limit' }), 'rate_limited');
    const household = { key: `notice:member:household:${H}`, limit: MEMBER_NOTICE_BUDGETS.perHousehold, windowMs: window };
    for (let i = 0; i < MEMBER_NOTICE_BUDGETS.perHousehold; i++) await takeRateBudgets(adminDb, [household], at.getTime());
    await refused(send(hall, admin, opId(), { message: 'Over the house limit' }), 'rate_limited');
    assert.equal((await notices()).length, 0);
  });

  test('phone and tablet write the same notice apart from the tablet attribution and room (parity)', async () => {
    const phone = await postHouseAnnouncement(owner, { householdId: H, message: 'Can someone help me?', hours: 2, push: true, opId: opId() }, at);
    const tablet = await send(kitchen, owner, opId(), { message: 'Come downstairs.' }, new Date(at.getTime() + 1_000));
    const [a, b] = await Promise.all([phone.id, tablet.result.id].map(async (id) => (await house(H).collection('notifications').doc(id).get()).data()!));
    const VARYING = ['createdAt', 'firstCreatedAt', 'expiresAt', 'stateKey', 'message', 'title', 'deviceAttribution', 'room'];
    const shape = (data: Record<string, unknown>) => Object.fromEntries(Object.entries(data).filter(([key]) => !VARYING.includes(key)));
    assert.deepEqual(shape(b), shape(a));
    assert.equal(a.title, 'House message from Olive Stone');
    assert.equal(b.title, 'House message from Olive Stone · Kitchen');
    assert.equal('deviceAttribution' in a, false);
  });

  test('a phone resend of the same opId answers as before (personal ledger)', async () => {
    const op = opId();
    const first = await postHouseAnnouncement(admin, { householdId: H, message: 'Plumber at 2', hours: 6, push: false, opId: op }, at);
    const again = await postHouseAnnouncement(admin, { householdId: H, message: 'Plumber at 2', hours: 6, push: false, opId: op }, new Date(at.getTime() + 3 * 60_000));
    assert.deepEqual(again, first);
    assert.equal((await notices()).length, 1);
    await assert.rejects(postHouseAnnouncement(admin, { householdId: H, message: 'Plumber at 3', hours: 6, push: false, opId: op }, new Date(at.getTime() + 4 * 60_000)),
      (error: unknown) => error instanceof OperationError);
    await assert.rejects(postHouseAnnouncement(admin, { householdId: H, message: 'Plumber at 4', hours: 6, push: false, opId: 'not-a-uuid' }, at));
  });

  test("an opId someone else already used (it is on the notice) never overwrites that message", async () => {
    const op = opId();
    const first = await postHouseAnnouncement(owner, { householdId: H, message: 'Bins go out tonight', hours: 6, push: false, opId: op }, at);
    const before = (await house(H).collection('notifications').doc(first.id).get()).data();
    await assert.rejects(postHouseAnnouncement(admin, { householdId: H, message: 'Spoofed text', hours: 2, push: true, opId: op }, new Date(at.getTime() + 5 * 60_000)),
      (error: unknown) => error instanceof OperationError && error.code === 'conflict');
    await refused(send(kitchen, admin, op, { message: 'Spoofed from a tablet' }, new Date(at.getTime() + 6 * 60_000)), 'conflict');
    assert.deepEqual((await house(H).collection('notifications').doc(first.id).get()).data(), before);
    assert.equal((await notices()).length, 1);
  });
});
