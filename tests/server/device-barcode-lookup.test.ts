import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import { removeDevice, updateDeviceSettings } from '../../src/lib/server/device-management';
import { RATE_BUDGET_COLLECTION } from '../../src/lib/server/rate-budget';
import { lookupBarcodeForHousehold, requestOpenFoodFacts, type OpenFoodFactsFetcher } from '../../src/lib/server/barcode-lookup';
import { DEVICE_LOOKUP_BUDGETS, deviceLookupBudgets, lookupBarcodeFromTablet, type DeviceLookupOptions } from '../../src/lib/server/device-barcode';
import { deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, pairTablet, type Tablet } from './device-actor-helpers';

// SH3-22: the kitchen tablet's Open Food Facts lookup (`barcode.lookup`), a read-only face-level
// device action. The outbound request is always stubbed (the fetcher is injected, so the e2e
// deterministic fixtures are never used here): allowed; a code that is not a GTIN refused or kept
// local without a request; the durable budgets; Open Food Facts down; refusals of the gate.

const H = 'barcode-lookup-house';
const H2 = 'barcode-lookup-other';
const owner: Person = { uid: 'bl-owner', email: 'bl.owner@example.test', displayName: 'Olive', role: 'owner' };
const sam: Person = { uid: 'bl-sam', email: 'bl.sam@example.test', displayName: 'Sam', role: 'member' };
const noView: Person = { uid: 'bl-noview', email: 'bl.noview@example.test', displayName: 'Nell', role: 'member', permissions: { 'shopping.view': false } };
const otherOwner: Person = { uid: 'bl-other-owner', email: 'bl.other@example.test', displayName: 'Ola', role: 'owner' };
const EAN = '4006381333931';
const BAD_CHECK = '4006381333932';
const created = new Set<string>();
const time = clock(Date.parse('2026-12-01T15:00:00Z'));
let tablet: Tablet;
let at: Date;

/** A stub Open Food Facts that records every code it is asked for. */
const stub = (answer: Awaited<ReturnType<OpenFoodFactsFetcher>>) => {
  const calls: string[] = [];
  const fetchProduct: OpenFoodFactsFetcher = async (code) => { calls.push(code); return answer; };
  return { calls, fetchProduct };
};

const found = stub({
  kind: 'found',
  product: {
    product_name: 'Horizon Organic Whole Milk', quantity: '1 gal', brands: 'Horizon Organic, Danone',
    categories_tags: ['en:dairies', 'en:milks'], allergens_tags: ['en:milk'], nutriscore_grade: 'b',
    image_front_url: 'https://images.openfoodfacts.org/images/products/milk.jpg',
  },
});

const lookup = (barcode: unknown, options: DeviceLookupOptions = {}, overrides: Record<string, unknown> = {}) =>
  lookupBarcodeFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: sam.uid, barcode, ...overrides }, { clock: () => at, ...options });

const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
  assert.equal(error.code, code);
  return true;
});

const budgetDocs = (deviceId = tablet.deviceId) => Promise.all(deviceLookupBudgets(H, deviceId).map((budget) =>
  adminDb.collection(RATE_BUDGET_COLLECTION).doc(budget.key).get()));
const clearBudgets = async (deviceId = tablet.deviceId) => {
  await Promise.all(deviceLookupBudgets(H, deviceId).map((budget) => adminDb.collection(RATE_BUDGET_COLLECTION).doc(budget.key).delete()));
};

before(async () => {
  await seedHousehold(H, [owner, sam, noView], { timeZone: 'America/Chicago' });
  await seedHousehold(H2, [otherOwner], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
});

beforeEach(async () => {
  // A fresh minute for each test keeps every call inside the per-tablet gate window.
  at = time.advance(61_000);
  found.calls.length = 0;
  await clearBudgets();
  await adminDb.recursiveDelete(house(H).collection('barcode-library'));
});

after(async () => {
  await clearBudgets();
  await adminAuth.deleteUser(sam.uid).catch(() => undefined);
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  await adminDb.recursiveDelete(house(H2));
  const codes = await adminDb.collection('deviceCodes').where('householdId', 'in', [H, H2]).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
});

describe('barcode.lookup: allowed', () => {
  test('a face-level lookup without an opId: Open Food Facts once, the card fields returned, nothing written to the household', async () => {
    const { result, level } = await lookup(EAN, { fetchProduct: found.fetchProduct });
    assert.equal(level, 'face');
    assert.deepEqual(found.calls, [EAN]);
    assert.equal(result.source, 'open_food_facts');
    assert.equal(result.productName, 'Horizon Organic Whole Milk');
    assert.equal(result.rawQuantity, '1 gal');
    assert.equal(result.brands, 'Horizon Organic, Danone');
    assert.deepEqual(result.categories, ['en:dairies', 'en:milks']);
    assert.deepEqual(result.allergens, ['milk']);
    assert.equal(result.nutriScore, 'b');
    // Read-only: no op ledger entry, no library product, no activity entry.
    assert.equal((await house(H).collection('devices').doc(tablet.deviceId).collection('ops').get()).size, 0);
    assert.equal((await house(H).collection('barcode-library').get()).size, 0);
    assert.equal((await house(H).collection('activity').get()).size, 0);
    // The outbound request was charged to the tablet's and the household's durable budgets.
    for (const doc of await budgetDocs()) assert.equal((doc.get('hits') as number[]).length, 1, doc.id);
  });

  test('the other retail forms of a code: a UPC-A scan asks Open Food Facts for its normalised 13-digit ID', async () => {
    await lookup('036000291452', { fetchProduct: found.fetchProduct });
    assert.deepEqual(found.calls, ['0036000291452']);
  });

  test('a product saved in the household library answers without any request and spends no budget', async () => {
    await house(H).collection('barcode-library').doc(EAN).set({ name: 'Our milk', imageUrl: '', createdAt: '2026-11-01T00:00:00.000Z', nutriScore: 'a' });
    const { result } = await lookup(EAN, { fetchProduct: found.fetchProduct });
    assert.equal(result.source, 'household');
    assert.equal(result.productName, 'Our milk');
    assert.equal(result.libraryItem?.nutriScore, 'a');
    assert.equal(found.calls.length, 0);
    for (const doc of await budgetDocs()) assert.equal(doc.exists, false, doc.id);
  });

  test('a PIN session is not needed (face), and an unknown product is "none"', async () => {
    const none = stub({ kind: 'not-found' });
    const { result } = await lookup(EAN, { fetchProduct: none.fetchProduct });
    assert.equal(result.source, 'none');
    assert.equal(result.productName, null);
    assert.deepEqual(none.calls, [EAN]);
  });
});

describe('barcode.lookup: the code is checked before any request', () => {
  test('a code that is not 6 to 32 digits is refused (invalid_input) before any read or request', async () => {
    for (const code of ['abc', '12345', '123456789012345678901234567890123', '', '4006381333931/..', 42, null]) {
      await refused(lookup(code, { fetchProduct: found.fetchProduct }), 'invalid_input');
    }
    assert.equal(found.calls.length, 0);
    for (const doc of await budgetDocs()) assert.equal(doc.exists, false, doc.id);
  });

  test('a code whose check digit is wrong (an in-store code, a typo) never goes out: library only, else "none"', async () => {
    const { result } = await lookup(BAD_CHECK, { fetchProduct: found.fetchProduct });
    assert.equal(result.source, 'none');
    assert.equal(found.calls.length, 0);
    for (const doc of await budgetDocs()) assert.equal(doc.exists, false, doc.id);
    // A saved in-store code is still found.
    await house(H).collection('barcode-library').doc('2000123456789').set({ name: 'Deli cheese', imageUrl: '', createdAt: '2026-11-01T00:00:00.000Z' });
    assert.equal((await lookup('2000123456789', { fetchProduct: found.fetchProduct })).result.productName, 'Deli cheese');
    assert.equal(found.calls.length, 0);
  });
});

describe('barcode.lookup: the durable budgets', () => {
  test(`a tablet may make ${DEVICE_LOOKUP_BUDGETS.devicePerMinute} outbound lookups a minute; the next is rate_limited without a request`, async () => {
    for (let i = 0; i < DEVICE_LOOKUP_BUDGETS.devicePerMinute; i += 1) await lookup(EAN, { fetchProduct: found.fetchProduct });
    assert.equal(found.calls.length, DEVICE_LOOKUP_BUDGETS.devicePerMinute);
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct }), 'rate_limited');
    assert.equal(found.calls.length, DEVICE_LOOKUP_BUDGETS.devicePerMinute);
    // A library answer still works while the budget is full.
    await house(H).collection('barcode-library').doc(EAN).set({ name: 'Our milk', imageUrl: '', createdAt: '2026-11-01T00:00:00.000Z' });
    assert.equal((await lookup(EAN, { fetchProduct: found.fetchProduct })).result.source, 'household');
    // A minute later the minute budget has room again.
    at = time.advance(61_000);
    await adminDb.recursiveDelete(house(H).collection('barcode-library'));
    assert.equal((await lookup(EAN, { fetchProduct: found.fetchProduct })).result.source, 'open_food_facts');
  });

  test('the budgets are the ones the server keys by tablet and household (never by anything the client sends)', async () => {
    const seen: string[][] = [];
    await lookup(EAN, { fetchProduct: found.fetchProduct, takeBudgets: async (_db, budgets) => { seen.push(budgets.map((b) => b.key)); return true; } });
    assert.deepEqual(seen, [deviceLookupBudgets(H, tablet.deviceId).map((b) => b.key)]);
  });

  test('a full budget (from any instance) is rate_limited; budgets that cannot be checked fail closed (unavailable)', async () => {
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct, takeBudgets: async () => false }), 'rate_limited');
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct, takeBudgets: async () => { throw new Error('firestore down'); } }), 'unavailable');
    assert.equal(found.calls.length, 0);
  });
});

describe('barcode.lookup: Open Food Facts down', () => {
  test('a timeout, a rate limit or an outage is a clean "unavailable" answer, not a refusal', async () => {
    for (const reason of ['timeout', 'rate_limited', 'error'] as const) {
      const down = stub({ kind: 'unavailable', reason });
      const { result } = await lookup(EAN, { fetchProduct: down.fetchProduct });
      assert.deepEqual(result, { productName: null, libraryItem: null, source: 'unavailable', unavailableReason: reason });
    }
  });

  test('the real request (fetch stubbed): the fixed host, redirects refused, a timeout signal; 503, a thrown fetch and an abort are "unavailable"', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const replying = (reply: () => Promise<Response>): OpenFoodFactsFetcher => (code) => requestOpenFoodFacts(code, (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return reply();
    }) as typeof fetch);
    const ok = await lookup(EAN, { fetchProduct: replying(async () => new Response(JSON.stringify({ status: 'success', product: { product_name: 'Milk', quantity: '1 gal' } }), { status: 200 })) });
    assert.equal(ok.result.source, 'open_food_facts');
    const url = new URL(requests[0].url);
    assert.equal(url.origin, 'https://world.openfoodfacts.org');
    assert.equal(url.pathname, `/api/v3/product/${EAN}.json`);
    assert.equal(requests[0].init?.redirect, 'error');
    assert.ok(requests[0].init?.signal instanceof AbortSignal);

    at = time.advance(61_000);
    assert.equal((await lookup(EAN, { fetchProduct: replying(async () => new Response('busy', { status: 503 })) })).result.unavailableReason, 'error');
    assert.equal((await lookup(EAN, { fetchProduct: replying(async () => { throw new TypeError('fetch failed'); }) })).result.unavailableReason, 'error');
    assert.equal((await lookup(EAN, { fetchProduct: replying(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }) })).result.unavailableReason, 'timeout');
    assert.equal((await lookup(EAN, { fetchProduct: replying(async () => new Response('', { status: 429 })) })).result.unavailableReason, 'rate_limited');
  });
});

describe("the phone's lookup after the move to src/lib/server/barcode-lookup.ts (no options: the default fetcher)", () => {
  // This suite runs with the emulator-only deterministic fixtures (scripts/e2e/environment.mjs), so
  // the default fetcher answers from them, never the network. The phone path sends any 6 to 32
  // digit code out (no check-digit requirement), as before.
  test('a fixture product (bad check digit, still asked), its size; an outage; an unknown code', async () => {
    const juice = await lookupBarcodeForHousehold(H, '008500001280');
    assert.equal(juice.source, 'open_food_facts');
    assert.equal(juice.productName, 'E2E Family Juice');
    assert.equal(juice.quantity, 128);
    assert.equal(juice.unit, 'fl oz');
    assert.equal(juice.rawQuantity, '128 fl oz');
    assert.deepEqual(await lookupBarcodeForHousehold(H, '000000000408'), { productName: null, libraryItem: null, source: 'unavailable', unavailableReason: 'timeout' });
    assert.equal((await lookupBarcodeForHousehold(H, '000000000404')).source, 'none');
    // No budget is involved on the phone's path.
    for (const doc of await budgetDocs()) assert.equal(doc.exists, false, doc.id);
  });
});

describe('barcode.lookup: the gate refuses before any request', () => {
  test('another household, a personal token, no person, a person without shopping.view', async () => {
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct }, { householdId: H2 }), 'wrong_household');
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct }, { idToken: await personToken(sam) }), 'not_a_device');
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct }, { actorUid: undefined }), 'actor_required');
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct }, { actorUid: otherOwner.uid }), 'actor_not_member');
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct }, { actorUid: noView.uid }), 'forbidden');
    assert.equal(found.calls.length, 0);
  });

  test('a tablet with Shopping switched off (section_off); a removed tablet (device_revoked)', async () => {
    const off = await pairTablet(H, owner, created, 'Hall tablet');
    await updateDeviceSettings(owner, { householdId: H, deviceId: off.deviceId, patch: { sections: { shopping: false } } });
    await refused(lookupBarcodeFromTablet({ idToken: off.idToken, householdId: H, actorUid: sam.uid, barcode: EAN }, { clock: () => at, fetchProduct: found.fetchProduct }), 'section_off');
    const gone = await pairTablet(H, owner, created, 'Old tablet');
    await removeDevice(owner, { householdId: H, deviceId: gone.deviceId });
    await refused(lookupBarcodeFromTablet({ idToken: gone.idToken, householdId: H, actorUid: sam.uid, barcode: EAN }, { clock: () => at, fetchProduct: found.fetchProduct }), 'device_revoked');
    assert.equal(found.calls.length, 0);
    for (const doc of await budgetDocs(off.deviceId)) assert.equal(doc.exists, false, doc.id);
    for (const doc of await budgetDocs(gone.deviceId)) assert.equal(doc.exists, false, doc.id);
  });

  test('a queued replay is refused: a lookup never waits in the offline queue', async () => {
    await refused(lookup(EAN, { fetchProduct: found.fetchProduct }, { queued: { createdAt: at.toISOString(), generation: 1 } }), 'invalid_input');
  });
});
