import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError, authorizeDeviceAction } from '../../src/lib/server/device-gate';
import { addShoppingItemsFromTablet, undoShoppingAddFromTablet, type DeviceShoppingRequest } from '../../src/lib/server/device-shopping';
import { runTabletAi } from '../../src/lib/server/device-ai';
import { consumeAiQuota } from '../../src/lib/server/ai-quota';
import { removeDevice } from '../../src/lib/server/device-management';
import { categorizeGroceryItems } from '../../src/ai/flows/categorize-grocery-items-flow';
import { HomeHubAiError } from '../../src/ai/errors';
import { deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, tokenGeneration, type Tablet } from './device-actor-helpers';

// AI on wall tablets (audit 3 SH3-24, owner decision OD-5), against the emulators with real ID
// tokens and the deterministic AI provider: aisle sorting for a tablet add runs as the person
// chosen in "Who's here?", is charged to their daily quota (the same counter as their phone), the
// household's and the household's tablet cap, all in one transaction that first re-checks the
// device gate (a person removed or a tablet revoked meanwhile is never charged); a quota, the cap,
// a burst or a provider problem saves the item under Other and says why; a familiar name, a queued
// replay and a retry of an applied add never ask AI; the add's Undo still works.

const H = 'dev-ai-house';
const owner: Person = { uid: 'dai-owner', email: 'dai.owner@example.test', displayName: 'Olive', role: 'owner' };
// One person per call of someone() (the file uses more than 16): the per-person burst guard (10 a minute) is in memory and real-time.
const people: Person[] = Array.from({ length: 24 }, (_, index) => ({ uid: `dai-m${index}`, email: `dai.m${index}@example.test`, displayName: `Member ${index}`, role: 'member' as const }));
const noEdit: Person = { uid: 'dai-noedit', email: 'dai.noedit@example.test', displayName: 'Nell', role: 'member', permissions: { 'shopping.edit': false } };
const LIST = 'groceries';
const created = new Set<string>();
const time = clock(Date.parse('2026-11-21T15:00:00Z'));
let tablet: Tablet;
let at: Date;
let next = 0;
const someone = () => people[next++];

const list = () => house(H).collection('shopping-lists').doc(LIST);
const itemsNamed = async (name: string) => (await list().collection('items').where('name', '==', name).get()).docs;
const usage = (kind: 'user' | 'household' | 'tablet', id: string, when: Date = at) =>
  adminDb.collection('aiUsage').doc(`${kind}_${id}_${when.toISOString().slice(0, 10)}`).get();
const countOf = async (kind: 'user' | 'household' | 'tablet', id: string, when: Date = at) => ((await usage(kind, id, when)).get('count') as number | undefined) ?? 0;

const refused = async (promise: Promise<unknown>, code: string) => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
};

type AddOptions = Parameters<typeof addShoppingItemsFromTablet>[1];
const add = (actorUid: string, names: string[], extra: Partial<DeviceShoppingRequest> & { sortWithAi?: unknown; opId?: string; t?: Tablet } = {}, options: AddOptions = {}) =>
  addShoppingItemsFromTablet({
    idToken: (extra.t ?? tablet).idToken, householdId: H, actorUid, opId: extra.opId ?? opId(), ...extra,
    listId: LIST, entries: names.map((name) => ({ name, quantity: 1 })), sortWithAi: 'sortWithAi' in extra ? extra.sortWithAi : true,
  }, { clock: () => at, ...options });

const clearUsage = async () => {
  const docs = await adminDb.collection('aiUsage').get();
  await Promise.all(docs.docs.map((d) => d.ref.delete()));
};

before(async () => {
  await seedHousehold(H, [owner, ...people, noEdit], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
});

beforeEach(async () => {
  at = time.advance(61_000);
  await clearUsage();
  await adminDb.recursiveDelete(list());
  await list().set({ name: 'Groceries', type: 'Grocery', description: '', icon: 'ShoppingCart' });
});

after(async () => {
  await clearUsage();
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
});

describe('AI aisle sorting for a tablet add (ai.categorize, OD-5 level 1)', () => {
  test('an unfamiliar name gets an AI aisle in the add\'s own write, charged to the person, the household and the tablet cap', async () => {
    const who = someone();
    const { result, aiSort } = await add(who.uid, ['Saffron threads', 'milk']);
    assert.ok(result.status === 'added');
    assert.deepEqual(aiSort, { status: 'used' });
    const [saffron] = await itemsNamed('Saffron threads');
    assert.equal(saffron.get('categorySource'), 'ai');
    assert.notEqual(saffron.get('category'), 'Other');
    assert.equal(saffron.get('addedByUid'), who.uid);
    assert.ok(saffron.createTime!.isEqual(saffron.updateTime!), 'one write: nothing is patched afterwards');
    // Deterministic first: milk was known from the keyword map and was not asked about.
    const [milk] = await itemsNamed('Milk');
    assert.equal(milk.get('categorySource'), 'local');
    assert.equal(await countOf('user', who.uid), 1);
    assert.equal(await countOf('household', H), 1);
    assert.equal(await countOf('tablet', H), 1);
    assert.equal((await usage('tablet', H)).get('byFlow')['categorization-batch'], 1);
  });

  test('familiar names (a keyword, an aisle remembered on the list, a needed item) never ask AI', async () => {
    const who = someone();
    await list().collection('items').doc('jam').set({ name: 'Quince paste', nameKey: 'quince paste', quantity: 1, category: 'Pantry', categorySource: 'manual', status: 'purchased', addedByUid: owner.uid });
    const { aiSort } = await add(who.uid, ['bread', 'Quince paste']);
    assert.equal(aiSort, undefined);
    assert.equal((await usage('user', who.uid)).exists, false);
    assert.equal((await usage('tablet', H)).exists, false);
  });

  test("the add's Undo still takes an AI-sorted item back", async () => {
    const who = someone();
    const op = opId();
    await add(who.uid, ['Sumac'], { opId: op });
    assert.equal((await itemsNamed('Sumac'))[0].get('categorySource'), 'ai');
    const undo = await undoShoppingAddFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: who.uid, opId: op }, { clock: () => new Date(at.getTime() + 2000) });
    assert.equal(undo.status, 'undone');
    assert.equal((await itemsNamed('Sumac')).length, 0);
  });

  test('a retry of an applied add replays without asking AI again; a queued replay is saved without AI', async () => {
    const who = someone();
    const op = opId();
    await add(who.uid, ['Za\'atar'], { opId: op });
    await add(who.uid, ['Za\'atar'], { opId: op });
    assert.equal(await countOf('user', who.uid), 1, 'charged once');
    assert.equal((await itemsNamed('Za\'atar')).length, 1);

    const queued = await add(who.uid, ['Fenugreek'], { queued: { createdAt: new Date(at.getTime() - 60_000).toISOString(), generation: tokenGeneration(tablet.idToken) } });
    assert.equal(queued.aiSort, undefined);
    const [fenugreek] = await itemsNamed('Fenugreek');
    assert.equal(fenugreek.get('categorySource'), 'fallback');
    assert.equal(await countOf('user', who.uid), 1);
  });

  test('without sortWithAi the add is as before: an unfamiliar name is Other (fallback)', async () => {
    const who = someone();
    const { aiSort } = await add(who.uid, ['Asafoetida'], { sortWithAi: undefined }, {});
    assert.equal(aiSort, undefined);
    assert.equal((await itemsNamed('Asafoetida'))[0].get('categorySource'), 'fallback');
  });
});

describe('quota, cap and burst: AI unavailable is an answer, the item is still saved', () => {
  test("the person's own daily quota, the household's and the tablets' cap each say which", async () => {
    const who = someone();
    const one = await add(who.uid, ['Galangal'], {}, { aiLimits: { user: 1, household: 10, tablets: 10 } });
    assert.deepEqual(one.aiSort, { status: 'used' });
    const two = await add(who.uid, ['Lemongrass paste'], {}, { aiLimits: { user: 1, household: 10, tablets: 10 } });
    assert.deepEqual(two.aiSort, { status: 'unavailable', reason: 'member_quota' });
    const [paste] = await itemsNamed('Lemongrass paste');
    assert.equal(paste.get('category'), 'Other');
    assert.equal(paste.get('categorySource'), 'fallback');
    assert.equal(await countOf('user', who.uid), 1, 'a refused request is not counted');

    const other = someone();
    assert.deepEqual((await add(other.uid, ['Mace blades'], {}, { aiLimits: { user: 10, household: 10, tablets: 1 } })).aiSort, { status: 'unavailable', reason: 'tablet_cap' });
    assert.deepEqual((await add(other.uid, ['Nigella seeds'], {}, { aiLimits: { user: 10, household: 1, tablets: 10 } })).aiSort, { status: 'unavailable', reason: 'household_quota' });
    assert.equal(await countOf('user', other.uid), 0);
  });

  test("a phone and a tablet draw on one person's quota", async () => {
    const who = someone();
    const now = new Date();
    const phone = await categorizeGroceryItems({ itemNames: ['Black garlic'], categories: ['Produce', 'Other'] }, { idToken: await personToken(who), householdId: H });
    assert.equal(phone.ok, true);
    assert.equal(await countOf('user', who.uid, now), 1);
    const tabletAdd = await add(who.uid, ['Pandan leaves'], {}, { clock: () => now, aiLimits: { user: 1, household: 10, tablets: 10 } });
    assert.deepEqual(tabletAdd.aiSort, { status: 'unavailable', reason: 'member_quota' });
    assert.equal(await countOf('tablet', H, now), 0);
    await adminAuth.deleteUser(who.uid).catch(() => undefined);
  });

  test('concurrent requests never overshoot: exactly the cap is charged, every counter agrees, refusals write nothing', async () => {
    const limits = { user: 50, household: 50, tablets: 3 };
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
      consumeAiQuota({ uid: `dai-burst-${index}`, householdId: H, flowName: 'categorization-batch', tablet: true }, at, limits)));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
    for (const r of results) {
      if (r.status === 'rejected') assert.ok(r.reason instanceof HomeHubAiError && r.reason.code === 'quota_exceeded');
    }
    assert.equal(await countOf('tablet', H), 3);
    assert.equal(await countOf('household', H), 3);
    const users = await Promise.all(Array.from({ length: 8 }, (_, index) => countOf('user', `dai-burst-${index}`)));
    assert.equal(users.reduce((a, b) => a + b, 0), 3);
  });

  test('concurrent tablet adds by different people under a cap of 2: two sorted, one told the cap is reached', async () => {
    const three = [someone(), someone(), someone()];
    const answers = await Promise.all(three.map((who, index) => add(who.uid, [`Rare zedoary ${index}`], {}, { aiLimits: { user: 10, household: 10, tablets: 2 } })));
    // Every name is unfamiliar (no keyword), so each add asks AI: two are sorted, one is told the cap is reached.
    const outcomes = answers.map((answer) => (answer.aiSort?.status === 'unavailable' ? answer.aiSort.reason : answer.aiSort?.status ?? 'no AI asked')).sort();
    assert.deepEqual(outcomes, ['tablet_cap', 'used', 'used']);
    assert.equal(await countOf('tablet', H), 2);
    for (let index = 0; index < 3; index += 1) assert.equal((await itemsNamed(`Rare zedoary ${index}`)).length, 1, 'every item is saved');
  });

  test("one person's second add while their first is still sorting is told AI is busy (never a second call at once)", async () => {
    const who = someone();
    let release: () => void = () => undefined;
    const slow = (input: { itemNames: string[] }) => new Promise<{ categories: string[] }>((resolve) => { release = () => resolve({ categories: input.itemNames.map(() => 'Pantry') }); });
    const first = add(who.uid, ['Kala namak'], {}, { categorize: slow });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const second = await add(who.uid, ['Grains of paradise'], {});
    assert.deepEqual(second.aiSort, { status: 'unavailable', reason: 'busy' });
    release();
    assert.deepEqual((await first).aiSort, { status: 'used' });
    assert.equal((await itemsNamed('Kala namak'))[0].get('category'), 'Pantry');
  });

  test('a provider that does not answer in time saves the item under Other (unavailable)', async () => {
    const who = someone();
    const never = () => new Promise<{ categories: string[] }>(() => undefined);
    const answer = await add(who.uid, ['Amchur'], {}, { categorize: never, sortWaitMs: 200 });
    assert.deepEqual(answer.aiSort, { status: 'unavailable', reason: 'unavailable' });
    assert.equal((await itemsNamed('Amchur'))[0].get('categorySource'), 'fallback');
  });

  test('after the tablet stops waiting, the person stays busy until the model request settles (never two at once)', async () => {
    const who = someone();
    let release: () => void = () => undefined;
    const slow = (input: { itemNames: string[] }) => new Promise<{ categories: string[] }>((resolve) => { release = () => resolve({ categories: input.itemNames.map(() => 'Pantry') }); });
    const first = await add(who.uid, ['Kokum'], {}, { categorize: slow, sortWaitMs: 200 });
    assert.deepEqual(first.aiSort, { status: 'unavailable', reason: 'unavailable' });
    assert.equal((await itemsNamed('Kokum'))[0].get('categorySource'), 'fallback', 'saved without waiting longer');
    const second = await add(who.uid, ['Anardana'], {});
    assert.deepEqual(second.aiSort, { status: 'unavailable', reason: 'busy' }, 'the first request is still running');
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await itemsNamed('Kokum'))[0].get('categorySource'), 'fallback', 'a late answer is dropped');
    const third = await add(who.uid, ['Ajwain'], {});
    assert.deepEqual(third.aiSort, { status: 'used' });
  });
});

describe('permissions and revocation (parity with a phone; HH-03, HH-04)', () => {
  test('a person without shopping.edit is refused on the phone path and on the tablet path', async () => {
    const phone = await categorizeGroceryItems({ itemNames: ['Saffron'], categories: ['Produce', 'Other'] }, { idToken: await personToken(noEdit), householdId: H });
    assert.equal(phone.ok, false);
    assert.equal(!phone.ok && phone.error.code, 'forbidden');
    await refused(add(noEdit.uid, ['Saffron']), 'forbidden');
    assert.equal((await usage('user', noEdit.uid)).exists, false);
    await adminAuth.deleteUser(noEdit.uid).catch(() => undefined);
  });

  test('a person removed after the first check is refused inside the quota transaction: never charged, the model never asked', async () => {
    const who = { uid: 'dai-removed', email: 'dai.removed@example.test', displayName: 'Ren', role: 'member' as const };
    await house(H).collection('members').doc(who.uid).set({ uid: who.uid, role: 'member', status: 'active', displayName: 'Ren', permissions: {} });
    const authority = await authorizeDeviceAction({ idToken: tablet.idToken, householdId: H, capability: 'ai.categorize', actorUid: who.uid }, { clock: () => at });
    await house(H).collection('members').doc(who.uid).delete();
    let asked = false;
    await refused(runTabletAi(authority, { flowName: 'categorization-batch', maxRequestsPerMinute: 10 }, async () => { asked = true; return 1; }), 'actor_not_member');
    assert.equal(asked, false);
    assert.equal((await usage('user', who.uid)).exists, false);
    assert.equal((await usage('tablet', H)).exists, false);
  });

  test('a person removed while the model answers: the add is refused in its own transaction and nothing is written', async () => {
    const who = { uid: 'dai-gone', email: 'dai.gone@example.test', displayName: 'Gale', role: 'member' as const };
    await house(H).collection('members').doc(who.uid).set({ uid: who.uid, role: 'member', status: 'active', displayName: 'Gale', permissions: {} });
    const removing = async (input: { itemNames: string[] }) => {
      await house(H).collection('members').doc(who.uid).delete();
      return { categories: input.itemNames.map(() => 'Pantry') };
    };
    await refused(add(who.uid, ['Kokum'], {}, { categorize: removing }), 'actor_not_member');
    assert.equal((await itemsNamed('Kokum')).length, 0);
    assert.equal(await countOf('user', who.uid), 1, 'charged before the model, as on a phone');
  });

  test('a tablet removed after the first check is never charged (device_revoked inside the quota transaction)', async () => {
    const who = someone();
    const doomed = await pairTablet(H, owner, created, 'Doomed tablet');
    const authority = await authorizeDeviceAction({ idToken: doomed.idToken, householdId: H, capability: 'ai.categorize', actorUid: who.uid }, { clock: () => at });
    await removeDevice(owner, { householdId: H, deviceId: doomed.deviceId });
    await refused(runTabletAi(authority, { flowName: 'categorization-batch', maxRequestsPerMinute: 10 }, async () => 1), 'device_revoked');
    assert.equal((await usage('tablet', H)).exists, false);
  });

  test('a removed tablet, a disabled tablet account and a personal token are refused before any AI', async () => {
    const who = someone();
    const removed = await pairTablet(H, owner, created, 'Removed tablet');
    await removeDevice(owner, { householdId: H, deviceId: removed.deviceId });
    await refused(add(who.uid, ['Curry leaves'], { t: removed }), 'device_revoked');
    const disabled = await pairTablet(H, owner, created, 'Disabled tablet');
    await adminAuth.updateUser(`device_${disabled.deviceId}`, { disabled: true });
    await refused(add(who.uid, ['Curry leaves'], { t: disabled }), 'device_revoked');
    await refused(add(who.uid, ['Curry leaves'], { t: { ...tablet, idToken: await personToken(owner) } }), 'not_a_device');
    await refused(add(who.uid, ['Curry leaves'], { t: { ...tablet, idToken: 'not-a-token' } }), 'unauthenticated');
    assert.equal((await usage('tablet', H)).exists, false);
    assert.equal((await itemsNamed('Curry leaves')).length, 0);
    await adminAuth.deleteUser(owner.uid).catch(() => undefined);
  });

  test('ai.categorize on its own needs a person and the Shopping section', async () => {
    await refused(authorizeDeviceAction({ idToken: tablet.idToken, householdId: H, capability: 'ai.categorize' }, { clock: () => at }), 'actor_required');
    await refused(authorizeDeviceAction({ idToken: tablet.idToken, householdId: H, capability: 'ai.barcode', actorUid: owner.uid }, { clock: () => at }), 'not_on_tablets');
  });
});
