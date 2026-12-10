import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import { generateRecipeFromTablet, rewriteBriefFromTablet, type DeviceAiFlowOptions } from '../../src/lib/server/device-ai-flows';
import { removeDevice } from '../../src/lib/server/device-management';
import { generateRecipe } from '../../src/ai/flows/generate-recipe-flow';
import { generateHomeOverview } from '../../src/ai/flows/generate-home-overview';
import type { GenerateRecipeInput } from '../../src/ai/tasks/generate-recipe';
import type { HomeOverviewFacts } from '../../src/ai/overview-types';
import { deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, pairTablet, type Tablet } from './device-actor-helpers';
import { serverNow } from '../../src/lib/server/clock';

// Recipes and the brief's rewrite on a wall tablet (audit 3 SH3-24, owner decision OD-5), against
// the emulators with real ID tokens and the deterministic AI provider: each runs as the person
// chosen in "Who's here?", is charged to them, the household and the tablet cap, and builds the
// model's input on the server from what the tablet and that person may see: the recipe from usable
// pantry stock (expired left out, soonest expiry first), the brief from household facts only (never
// the person's notifications or membership facts, only the sections on for this tablet that the
// person may view). Refusals match the phone's (HH-03, HH-04).

const H = 'dev-aif-house';
const owner: Person = { uid: 'aif-owner', email: 'aif.owner@example.test', displayName: 'Olive', role: 'owner' };
const people: Person[] = Array.from({ length: 24 }, (_, index) => ({ uid: `aif-m${index}`, email: `aif.m${index}@example.test`, displayName: `Member ${index}`, role: 'member' as const }));
const noView: Person = { uid: 'aif-noview', email: 'aif.noview@example.test', displayName: 'Nell', role: 'member', permissions: { 'shopping.view': false, 'household.view': false } };
const noPets: Person = { uid: 'aif-nopets', email: 'aif.nopets@example.test', displayName: 'Pat', role: 'member', permissions: { 'pets.view': false } };
const created = new Set<string>();
const time = clock(Date.parse('2026-11-21T15:00:00Z'));
let tablet: Tablet;
let at: Date;
let next = 0;
const someone = () => people[next++];

const usageCount = async (kind: 'user' | 'household' | 'tablet', id: string) =>
  ((await adminDb.collection('aiUsage').doc(`${kind}_${id}_${at.toISOString().slice(0, 10)}`).get()).get('count') as number | undefined) ?? 0;
const clearUsage = async () => {
  const docs = await adminDb.collection('aiUsage').get();
  await Promise.all(docs.docs.map((d) => d.ref.delete()));
};
const refused = async (promise: Promise<unknown>, code: string) => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
};
const request = (actorUid: string | undefined, t: Tablet = tablet) => ({ idToken: t.idToken, householdId: H, actorUid });
const options = (extra: DeviceAiFlowOptions = {}): DeviceAiFlowOptions => ({ clock: () => at, ...extra });
const day = (offset: number) => new Date(Date.parse('2026-11-21T12:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10);
// The brief's facts are counted on the server clock (`serverNow`, which honours HOMEHUB_TEST_NOW
// against the emulator, as CI sets it), not the tablet clock above: the chore is due that day.
const chicagoToday = () => serverNow().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });

const STOCK: Array<[string, Record<string, unknown>]> = [
  ['aif-yogurt', { name: 'Yogurt', location: 'Fridge', unit: 'items', packages: 1, expiryDate: day(-3) }],
  ['aif-milk', { name: 'Milk', location: 'Fridge', unit: 'items', packages: 2, expiryDate: day(2) }],
  ['aif-beans', { name: 'Beans', location: 'Pantry', unit: 'items', packages: 3, expiryDate: day(9) }],
  ['aif-rice', { name: 'Rice', location: 'Pantry', unit: 'items', packages: 1, expiryDate: null }],
];
const seedStock = async (stock = STOCK) => {
  const pantry = house(H).collection('pantry-inventory');
  for (const doc of (await pantry.get()).docs) await doc.ref.delete();
  for (const [id, fields] of stock) {
    await pantry.doc(id).set({ ...fields, nameKey: String(fields.name).toLowerCase(), packageSize: null, quantity: fields.packages, schemaVersion: 2, barcode: null, addedByUid: owner.uid });
  }
};

before(async () => {
  await seedHousehold(H, [owner, ...people, noView, noPets], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  // Household facts the brief may use, and personal ones it must never see.
  await house(H).collection('chores').doc('aif-chore').set({ task: 'Mop the hall', assignedToUid: 'aif-m9', dueDate: chicagoToday(), isCompleted: false });
  await house(H).collection('pets').doc('aif-pet').set({ name: 'Maple', species: 'dog' });
  await house(H).collection('notifications').doc('aif-note').set({ title: 'Private note for one person', message: 'x', category: 'system', audience: ['*'], isRead: false });
  await house(H).collection('members').doc('aif-pending').set({ uid: 'aif-pending', role: 'newuser', status: 'pending', displayName: 'Penny', permissions: {} });
});

beforeEach(async () => {
  at = time.advance(61_000);
  await clearUsage();
  await seedStock();
  // Every section on, unless a test switches one off.
  await house(H).collection('devices').doc(tablet.deviceId).update({ 'sections.chores': true, 'sections.shopping': true, 'sections.pets': true, 'sections.maintenance': true });
});

after(async () => {
  await clearUsage();
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
});

describe('a recipe on the tablet (ai.recipe, OD-5 level 1)', () => {
  test('made from usable stock read on the server (expired left out, soonest expiry first), charged to the person, the household and the tablet cap', async () => {
    const who = someone();
    let sent: GenerateRecipeInput | null = null;
    const answer = await generateRecipeFromTablet(request(who.uid), options({ generateRecipe: async (input) => {
      sent = input;
      return { recipeTitle: 'Milk and beans', description: 'd', ingredients: { used: [], needed: [{ name: 'Salt', line: '1 tsp salt' }] }, instructions: ['Cook.'], prepTime: '5 min', cookTime: '10 min' };
    } }));
    assert.equal(answer.status, 'ok');
    assert.deepEqual(sent!.items.map((item) => item.name), ['Milk', 'Beans', 'Rice']);
    assert.equal(await usageCount('user', who.uid), 1);
    assert.equal(await usageCount('household', H), 1);
    assert.equal(await usageCount('tablet', H), 1);
  });

  test('with the deterministic provider: the recipe names the stock that goes off first', async () => {
    const who = someone();
    const answer = await generateRecipeFromTablet(request(who.uid), options());
    assert.ok(answer.status === 'ok');
    assert.equal(answer.recipe.recipeTitle, 'Milk and Beans Skillet');
    assert.ok(!JSON.stringify(answer).includes('Yogurt'));
  });

  test('fewer than two usable lines is too_few, before any AI or charge', async () => {
    const who = someone();
    await seedStock([STOCK[0], STOCK[1]]);
    let asked = false;
    const answer = await generateRecipeFromTablet(request(who.uid), options({ generateRecipe: async () => { asked = true; throw new Error('never'); } }));
    assert.deepEqual(answer, { status: 'too_few' });
    assert.equal(asked, false);
    assert.equal(await usageCount('user', who.uid), 0);
  });

  test("the person's used-up quota and a provider failure are answers with their reason", async () => {
    const who = someone();
    const first = await generateRecipeFromTablet(request(who.uid), options({ aiLimits: { user: 1, household: 10, tablets: 10 } }));
    assert.equal(first.status, 'ok');
    const second = await generateRecipeFromTablet(request(who.uid), options({ aiLimits: { user: 1, household: 10, tablets: 10 } }));
    assert.deepEqual(second, { status: 'unavailable', reason: 'member_quota' });
    const other = someone();
    const failed = await generateRecipeFromTablet(request(other.uid), options({ generateRecipe: async () => { throw new Error('provider down'); } }));
    assert.deepEqual(failed, { status: 'unavailable', reason: 'unavailable' });
  });

  test('a person without shopping.view is refused on the phone path and on the tablet path, never charged', async () => {
    const phone = await generateRecipe({ items: [{ name: 'Milk', quantity: 1, unit: 'items' }, { name: 'Rice', quantity: 1, unit: 'items' }] }, { idToken: await personToken(noView), householdId: H });
    assert.equal(phone.ok, false);
    assert.equal(!phone.ok && phone.error.code, 'forbidden');
    await refused(generateRecipeFromTablet(request(noView.uid), options()), 'forbidden');
    assert.equal(await usageCount('user', noView.uid), 0);
    await adminAuth.deleteUser(noView.uid).catch(() => undefined);
  });

  test('the Shopping section off, a removed person, no person, a queued replay and a removed tablet are refused before any AI', async () => {
    await house(H).collection('devices').doc(tablet.deviceId).update({ 'sections.shopping': false });
    await refused(generateRecipeFromTablet(request(someone().uid), options()), 'section_off');
    await house(H).collection('devices').doc(tablet.deviceId).update({ 'sections.shopping': true });
    await refused(generateRecipeFromTablet(request('aif-nobody'), options()), 'actor_not_member');
    await refused(generateRecipeFromTablet(request(undefined), options()), 'actor_required');
    await refused(generateRecipeFromTablet({ ...request(someone().uid), queued: { createdAt: at.toISOString(), generation: 1 } }, options()), 'invalid_input');
    const doomed = await pairTablet(H, owner, created, 'Doomed tablet');
    await removeDevice(owner, { householdId: H, deviceId: doomed.deviceId });
    await refused(generateRecipeFromTablet(request(someone().uid, doomed), options()), 'device_revoked');
    assert.equal(await usageCount('tablet', H), 0);
  });
});

describe('revocation for both (HH-03, HH-04)', () => {
  for (const [name, call] of [
    ['ai.recipe', generateRecipeFromTablet],
    ['ai.overview', rewriteBriefFromTablet],
  ] as const) {
    test(`${name}: a person removed after the first check is refused inside the quota transaction: never charged, the model never asked`, async () => {
      const uid = `aif-gone-${name.slice(3)}`;
      await house(H).collection('members').doc(uid).set({ uid, role: 'member', status: 'active', displayName: 'Gale', permissions: {} });
      let asked = false;
      const never = async () => { asked = true; throw new Error('never'); };
      await refused(call(request(uid), options({
        afterAuthorize: async () => { await house(H).collection('members').doc(uid).delete(); },
        generateRecipe: never, narrate: never,
      })), 'actor_not_member');
      assert.equal(asked, false);
      assert.equal(await usageCount('user', uid), 0);
      assert.equal(await usageCount('tablet', H), 0);
    });

    test(`${name}: a tablet removed after the first check is never charged`, async () => {
      const doomed = await pairTablet(H, owner, created, `Removed later ${name}`);
      let asked = false;
      const never = async () => { asked = true; throw new Error('never'); };
      await refused(call(request(someone().uid, doomed), options({
        afterAuthorize: async () => { await removeDevice(owner, { householdId: H, deviceId: doomed.deviceId }); },
        generateRecipe: never, narrate: never,
      })), 'device_revoked');
      assert.equal(asked, false);
      assert.equal(await usageCount('tablet', H), 0);
    });

    test(`${name}: a disabled tablet account, a personal token and a malformed token are refused before any AI`, async () => {
      const who = someone();
      const disabled = await pairTablet(H, owner, created, `Disabled ${name}`);
      await adminAuth.updateUser(`device_${disabled.deviceId}`, { disabled: true });
      await refused(call(request(who.uid, disabled), options()), 'device_revoked');
      await refused(call(request(who.uid, { ...tablet, idToken: await personToken(owner) }), options()), 'not_a_device');
      await refused(call(request(who.uid, { ...tablet, idToken: 'not-a-token' }), options()), 'unauthenticated');
      assert.equal(await usageCount('tablet', H), 0);
      await adminAuth.deleteUser(owner.uid).catch(() => undefined);
    });
  }
});

describe("the brief's rewrite on the tablet (ai.overview, OD-5 level 0)", () => {
  test('household facts only: everyone\'s chores, never the person\'s notifications or membership facts; charged to them', async () => {
    let sent: HomeOverviewFacts | null = null;
    const answer = await rewriteBriefFromTablet(request(owner.uid), options({ narrate: async (facts) => {
      sent = facts;
      return { headline: 'h', summary: 'The hall needs mopping.', priorities: [], sectionSummaries: {} };
    } }));
    assert.equal(answer.ai.status, 'used');
    assert.equal(answer.narrative?.summary, 'The hall needs mopping.');
    assert.equal(sent!.chores?.openThisWeek, 1, "another person's chore is a household fact");
    assert.equal(sent!.notifications, undefined);
    assert.equal(sent!.household, undefined);
    assert.ok(!JSON.stringify(sent).includes('Private note'));
    assert.equal(sent!.pets?.totalPets, 1);
    assert.ok(sent!.pantry && sent!.shopping);
    assert.equal(await usageCount('user', owner.uid), 1);
    assert.equal(await usageCount('tablet', H), 1);
  });

  test("only the sections on for this tablet that the person may view reach the model", async () => {
    await house(H).collection('devices').doc(tablet.deviceId).update({ 'sections.chores': false });
    let sent: HomeOverviewFacts | null = null;
    await rewriteBriefFromTablet(request(noPets.uid), options({ narrate: async (facts) => {
      sent = facts;
      return { headline: 'h', summary: 's', priorities: [], sectionSummaries: {} };
    } }));
    assert.equal(sent!.chores, undefined, 'Chores is off on this tablet');
    assert.equal(sent!.pets, undefined, 'this person may not view pets');
    assert.ok(sent!.shopping);
  });

  test('AI unavailable keeps the exact facts and says why', async () => {
    const who = someone();
    const answer = await rewriteBriefFromTablet(request(who.uid), options({ aiLimits: { user: 10, household: 10, tablets: 0 } }));
    assert.deepEqual(answer.ai, { status: 'unavailable', reason: 'tablet_cap' });
    assert.equal(answer.narrative, null);
    assert.ok(answer.facts.shopping);
    assert.equal(await usageCount('user', who.uid), 0);
  });

  test('with the deterministic provider the wording comes back', async () => {
    const answer = await rewriteBriefFromTablet(request(someone().uid), options());
    assert.equal(answer.ai.status, 'used');
    assert.ok(answer.narrative?.summary);
  });

  test('a person without household.view is refused on the phone path and on the tablet path; no person, a removed person and a removed tablet are refused', async () => {
    const phone = await generateHomeOverview({ idToken: await personToken(noView), householdId: H });
    assert.equal(phone.ok, false);
    assert.equal(!phone.ok && phone.error.code, 'forbidden');
    await refused(rewriteBriefFromTablet(request(noView.uid), options()), 'forbidden');
    await refused(rewriteBriefFromTablet(request(undefined), options()), 'actor_required');
    await refused(rewriteBriefFromTablet(request('aif-nobody'), options()), 'actor_not_member');
    const doomed = await pairTablet(H, owner, created, 'Doomed brief tablet');
    await removeDevice(owner, { householdId: H, deviceId: doomed.deviceId });
    await refused(rewriteBriefFromTablet(request(someone().uid, doomed), options()), 'device_revoked');
    assert.equal(await usageCount('tablet', H), 0);
    await adminAuth.deleteUser(noView.uid).catch(() => undefined);
  });
});
