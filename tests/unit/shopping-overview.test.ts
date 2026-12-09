import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  SHOPPING_WINDOW_MS,
  chooseOverviewList,
  overviewGroceryActivity,
  LOCAL_TICKS_CAP,
  LOCAL_TICKS_KEEP_MS,
  LOCAL_TICK_SYNC_GRACE_MS,
  LOCAL_TICKS_KEY,
  expiringChips,
  expiryWhen,
  overviewWriteReady,
  writeWait,
  writeWaitText,
  readLocalTicks,
  recordLocalTick,
  settleLocalTick,
  syncLocalTicks,
  groceryListsOf,
  neededAisleGroups,
  neededEmptyCopy,
  preferencesKnown,
  shoppingActivity,
} from '../../src/lib/shopping/overview';
import { readCategoryConfig } from '../../src/lib/shopping/category-order';
import { DEFAULT_SHOPPING_CATEGORIES } from '../../src/lib/shopping-items';
import { errorToState, loadingState, quickAddDecision, snapshotToState } from '../../src/lib/shopping/live-state';

const weekly = { id: 'weekly', name: 'Weekly Groceries', type: 'Grocery' as const };
const costco = { id: 'costco', name: 'Costco Run', type: 'Grocery' as const };
const hardware = { id: 'hardware', name: 'Hardware', type: 'Hardware' as const };

describe('overview: which Grocery list it shows (SH-11a, SH3-15)', () => {
  test('only Grocery lists count', () => {
    assert.deepEqual(groceryListsOf([hardware, weekly, costco]).map((list) => list.id), ['weekly', 'costco']);
  });

  test('no Grocery list: nothing, and nothing to wait for', () => {
    assert.deepEqual(chooseOverviewList({ lists: [hardware], defaultListId: null, defaultKnown: false }), { list: null, groceries: [], waiting: false, source: 'none' });
  });

  test('the only Grocery list is shown at once, whatever the default says', () => {
    assert.equal(chooseOverviewList({ lists: [hardware, weekly], defaultListId: 'hardware', defaultKnown: false }).list, weekly);
    assert.equal(chooseOverviewList({ lists: [weekly], defaultListId: 'gone', defaultKnown: true }).list, weekly);
  });

  test('several: the household default while it is still a Grocery list, whatever was used last', () => {
    const choice = chooseOverviewList({ lists: [costco, hardware, weekly], defaultListId: 'weekly', defaultKnown: true, activity: { costco: 9_000, weekly: 1_000 } });
    assert.equal(choice.list, weekly);
    assert.equal(choice.source, 'default');
    assert.equal(choice.groceries.length, 2);
  });

  test('no usable default: the Grocery list anyone used most recently, then the first by name', () => {
    assert.equal(chooseOverviewList({ lists: [costco, hardware, weekly], defaultListId: 'hardware', defaultKnown: true, activity: { costco: 1_000, weekly: 5_000 } }).list, weekly);
    const recent = chooseOverviewList({ lists: [costco, weekly], defaultListId: null, defaultKnown: true, activity: { costco: 1_000, weekly: 5_000 } });
    assert.equal(recent.list, weekly, 'not the alphabetically first Costco Run');
    assert.equal(recent.source, 'recent');
    const nothingKnown = chooseOverviewList({ lists: [costco, weekly], defaultListId: 'gone', defaultKnown: true, activity: { costco: null, weekly: null } });
    assert.equal(nothingKnown.list, costco);
    assert.equal(nothingKnown.source, 'first');
  });

  test('while the default, or without one the lists\' use, is unknown nothing is chosen, unless the member picked one', () => {
    assert.deepEqual(chooseOverviewList({ lists: [costco, weekly], defaultListId: null, defaultKnown: false, activity: { weekly: 5 } }).list, null);
    assert.equal(chooseOverviewList({ lists: [costco, weekly], defaultListId: null, defaultKnown: false }).waiting, true);
    assert.equal(chooseOverviewList({ lists: [costco, weekly], defaultListId: null, defaultKnown: true, activityKnown: false }).waiting, true);
    // A known default does not wait for the activity.
    assert.equal(chooseOverviewList({ lists: [costco, weekly], defaultListId: 'weekly', defaultKnown: true, activityKnown: false }).list, weekly);
    assert.equal(chooseOverviewList({ lists: [costco, weekly], defaultListId: 'weekly', defaultKnown: true, pickedId: 'costco' }).list, costco);
    // A pick of a list that is no longer a Grocery list is ignored.
    assert.equal(chooseOverviewList({ lists: [costco, weekly, hardware], defaultListId: 'weekly', defaultKnown: true, pickedId: 'hardware' }).list, weekly);
  });

  test('the default is known from the server, a cached default, offline, or a failed listener', () => {
    assert.equal(preferencesKnown({ status: 'loading', fromCache: false, offline: false, defaultListId: null }), false);
    assert.equal(preferencesKnown({ status: 'ready', fromCache: true, offline: false, defaultListId: null }), false);
    assert.equal(preferencesKnown({ status: 'ready', fromCache: true, offline: false, defaultListId: 'weekly' }), true);
    assert.equal(preferencesKnown({ status: 'ready', fromCache: true, offline: true, defaultListId: null }), true);
    assert.equal(preferencesKnown({ status: 'ready', fromCache: false, offline: false, defaultListId: null }), true);
    assert.equal(preferencesKnown({ status: 'error', fromCache: true, offline: false, defaultListId: null }), true);
  });
});

describe('overview: needed items by aisle, as the open list groups them', () => {
  const item = (id: string, name: string, category: string, status: 'needed' | 'purchased' = 'needed') => ({ id, name, category, status });
  const items = [
    item('m', 'Milk', 'Dairy'),
    item('b', 'Bread', 'Bakery'),
    item('a', 'Apples', 'Produce'),
    item('x', 'Batteries', 'Other'),
    item('c', 'Cheese', 'dairy'),
    item('t', 'Tea', 'Drinks', 'purchased'),
  ];

  test('purchased items are left out; without an order, the supermarket walk', () => {
    const config = readCategoryConfig(null, false, DEFAULT_SHOPPING_CATEGORIES);
    const groups = neededAisleGroups(items, config, null);
    assert.deepEqual(groups.map((group) => group.category), ['Produce', 'Bakery', 'Dairy', 'Other']);
    assert.deepEqual(groups.find((group) => group.category === 'Dairy')!.items.map((entry) => entry.name), ['Cheese', 'Milk']);
  });

  test("the list's own order once it was edited", () => {
    const config = readCategoryConfig({ list: ['Dairy', 'Produce', 'Bakery', 'Other'], ordered: ['Dairy', 'Bakery', 'Produce', 'Other'] }, true, DEFAULT_SHOPPING_CATEGORIES);
    assert.deepEqual(neededAisleGroups(items, config, null).map((group) => group.category), ['Dairy', 'Bakery', 'Produce', 'Other']);
  });

  test("the store's aisle order when the list is at a store", () => {
    const config = readCategoryConfig({ list: ['Dairy', 'Produce', 'Bakery', 'Other'] }, true, DEFAULT_SHOPPING_CATEGORIES);
    const store = { aisleOrder: ['Bakery', 'Dairy', 'Produce'] };
    assert.deepEqual(neededAisleGroups(items, config, store).map((group) => group.category), ['Bakery', 'Dairy', 'Produce', 'Other']);
  });
});

describe('overview: the empty Needed message (SH-10g)', () => {
  test('one message each, never "empty" and "in the cart" together', () => {
    const viewerEmpty = neededEmptyCopy({ total: 0, canEdit: false });
    assert.equal(viewerEmpty.title, 'This list is empty');
    assert.doesNotMatch(viewerEmpty.description, /cart/);
    const viewerDone = neededEmptyCopy({ total: 3, canEdit: false });
    assert.equal(viewerDone.title, 'Nothing left to buy');
    assert.match(viewerDone.description, /in the cart/);
    assert.equal(neededEmptyCopy({ total: 0, canEdit: true }).title, 'This list is empty');
    assert.doesNotMatch(neededEmptyCopy({ total: 0, canEdit: true }).description, /cart/);
  });
});

describe('overview: "Alex is shopping · 7 left" (SH-28c)', () => {
  const now = Date.parse('2026-11-11T18:00:00Z');
  const names = new Map([['alex', 'Alex'], ['sam', 'Sam']]);
  const tick = (by: string, minutesAgo: number, opId = `${by}-${minutesAgo}`) => ({
    status: 'purchased' as const,
    purchasedByUid: by,
    purchasedAt: { toMillis: () => now - minutesAgo * 60_000 },
    purchaseOpId: opId,
  });
  const needed = (count: number) => Array.from({ length: count }, () => ({ status: 'needed' as const }));
  const base = { now, uid: 'me', localOpIds: new Set<string>(), names };

  test('two recent ticks by another member: they are shopping, with what is left', () => {
    const activity = shoppingActivity({ ...base, items: [tick('alex', 1), tick('alex', 4), ...needed(7)] });
    assert.deepEqual(activity, { shopperUids: ['alex'], left: 7, label: 'Alex is shopping · 7 left' });
  });

  test('one tick is not a trip; ticks older than the window do not count', () => {
    assert.equal(shoppingActivity({ ...base, items: [tick('alex', 1), ...needed(2)] }), null);
    assert.equal(shoppingActivity({ ...base, items: [tick('alex', 11), tick('alex', 30), ...needed(2)] }), null);
    assert.equal(SHOPPING_WINDOW_MS, 10 * 60_000);
  });

  test('ticks made on this device never count; the same member on another device is "You"', () => {
    const local = new Set(['me-1', 'me-2']);
    assert.equal(shoppingActivity({ ...base, localOpIds: local, items: [tick('me', 1), tick('me', 2), ...needed(1)] }), null);
    assert.equal(
      shoppingActivity({ ...base, items: [tick('me', 1), tick('me', 2), ...needed(1)] })?.label,
      'You are shopping on another device · 1 left',
    );
  });

  test('ticks not yet acknowledged (no purchasedAt) and un-ticked items do not count', () => {
    const pending = { status: 'purchased' as const, purchasedByUid: 'alex', purchasedAt: null, purchaseOpId: 'p' };
    assert.equal(shoppingActivity({ ...base, items: [pending, tick('alex', 1), ...needed(1)] }), null);
    const unticked = { status: 'needed' as const, purchasedByUid: null, purchasedAt: null };
    assert.equal(shoppingActivity({ ...base, items: [unticked, tick('alex', 1)] }), null);
  });

  test('a clock slightly behind the server still counts; far off does not', () => {
    assert.ok(shoppingActivity({ ...base, items: [tick('alex', -2), tick('alex', -1)] }));
    assert.equal(shoppingActivity({ ...base, items: [tick('alex', -20), tick('alex', -30)] }), null);
  });

  test('two shoppers, most recent first; an unknown member is "Someone"; all bought', () => {
    const activity = shoppingActivity({ ...base, items: [tick('sam', 8), tick('sam', 7), tick('alex', 1), tick('alex', 2), tick('zed', 3), tick('zed', 4)] });
    assert.deepEqual(activity?.shopperUids, ['alex', 'zed', 'sam']);
    assert.equal(activity?.label, 'Alex, Someone and Sam are shopping · all in the cart');
  });
});

describe('overview: expiring pantry chips on Pantry v2 batches (SH-11c)', () => {
  const batch = (id: string, name: string, expiryDate: string | null, packages = 1, location = 'Fridge') =>
    ({ id, name, location, unit: 'items', packages, packageSize: null, expiryDate, schemaVersion: 2 });
  const pantry = [
    batch('yogurt', 'Greek yogurt', '2026-11-13'),
    batch('milk', 'Milk', '2026-11-11'),
    batch('old', 'Old cheese', '2026-11-09'),
    batch('rice', 'Rice', '2027-02-01', 2, 'Pantry'),
    batch('salt', 'Salt', null, 1, 'Pantry'),
    batch('bread', 'Bread', '2026-11-14', 1, 'Pantry'),
    batch('eggs', 'Eggs', '2026-11-15'),
  ];

  test('expired and within three days of the household today, soonest first, with when', () => {
    const { chips, more } = expiringChips(pantry, '2026-11-11', { timeZone: 'America/Chicago' });
    assert.deepEqual(chips.map((chip) => [chip.id, chip.when]), [
      ['old', 'expired'],
      ['milk', 'today'],
      ['yogurt', 'in 2 days'],
      ['bread', 'in 3 days'],
    ]);
    assert.equal(more, 0);
  });

  test('the household day decides', () => {
    assert.deepEqual(expiringChips(pantry, '2026-11-12', { timeZone: 'America/Chicago' }).chips.map((chip) => chip.id), ['old', 'milk', 'yogurt', 'bread', 'eggs']);
  });

  test('one chip per product, for its soonest batch with packages left; that batch is the one opened', () => {
    const items = [
      batch('milk-late', 'Milk', '2026-11-13'),
      batch('milk-soon', 'Milk', '2026-11-12'),
      batch('milk-empty', 'Milk', '2026-11-10', 0),
      batch('milk-freezer', 'Milk', '2026-11-12', 1, 'Freezer'),
    ];
    const { chips } = expiringChips(items, '2026-11-11', { timeZone: 'America/Chicago' });
    // Two products (Fridge and Freezer); the used-up batch is ignored, though it expired.
    assert.deepEqual(chips.map((chip) => [chip.id, chip.when]), [['milk-freezer', 'tomorrow'], ['milk-soon', 'tomorrow']]);
  });

  test('a used-up batch alone makes no chip', () => {
    assert.deepEqual(expiringChips([batch('gone', 'Cream', '2026-11-11', 0)], '2026-11-11', { timeZone: 'America/Chicago' }).chips, []);
  });

  test('legacy documents are read like the pantry reads them (quantity as packages, ISO expiry in the zone)', () => {
    const legacy = [{ id: 'legacy', name: 'Butter', quantity: 2, unit: 'items', location: 'Fridge', expiryDate: '2026-11-12T06:00:00.000Z' }];
    assert.deepEqual(expiringChips(legacy, '2026-11-11', { timeZone: 'America/Chicago' }).chips.map((chip) => [chip.id, chip.when]), [['legacy', 'tomorrow']]);
    const legacyEmpty = [{ id: 'none', name: 'Jam', quantity: 0, unit: 'items', location: 'Pantry', expiryDate: '2026-11-11' }];
    assert.deepEqual(expiringChips(legacyEmpty, '2026-11-11', { timeZone: 'America/Chicago' }).chips, []);
  });

  test('capped, with the rest counted; a missing name and a bad day are safe', () => {
    const { chips, more } = expiringChips(pantry, '2026-11-11', { timeZone: 'America/Chicago', limit: 2 });
    assert.equal(chips.length, 2);
    assert.equal(more, 2);
    assert.deepEqual(expiringChips(pantry, 'not a day'), { chips: [], more: 0 });
  });

  test('when labels', () => {
    assert.equal(expiryWhen(-3), 'expired');
    assert.equal(expiryWhen(0), 'today');
    assert.equal(expiryWhen(1), 'tomorrow');
    assert.equal(expiryWhen(5), 'in 5 days');
  });
});

describe('quick-add shortcut is never a silent no-op (SH-10h)', () => {
  test('no lists: empty (the screen offers a Groceries list); a viewer: read-only', () => {
    assert.deepEqual(quickAddDecision({ requested: true, confirmed: true, canEdit: true, lists: [] }), { kind: 'empty' });
    // Several Grocery lists: the shared destination, not the first (SH3-15); wait while it is unknown.
    const several = [{ id: 'costco', type: 'Grocery' }, { id: 'weekly', type: 'Grocery' }];
    assert.deepEqual(quickAddDecision({ requested: true, confirmed: true, canEdit: true, lists: several, destinationId: 'weekly' }), { kind: 'open', listId: 'weekly' });
    assert.deepEqual(quickAddDecision({ requested: true, confirmed: true, canEdit: true, lists: several, destinationWaiting: true }), { kind: 'wait' });
    assert.deepEqual(quickAddDecision({ requested: true, confirmed: true, canEdit: true, lists: several, destinationId: 'gone' }), { kind: 'open', listId: 'costco' });
    assert.deepEqual(quickAddDecision({ requested: true, confirmed: true, canEdit: false, lists: [] }), { kind: 'read-only' });
  });
});

describe('overview: writes wait for the shown list to load (no duplicate instead of a merge)', () => {
  test('ready only when the listener follows the target list and items and categories answered', () => {
    const ready = { targetListId: 'weekly', itemsListId: 'weekly', itemsStatus: 'ready', categoriesStatus: 'ready' } as const;
    assert.equal(overviewWriteReady(ready), true);
    assert.equal(overviewWriteReady({ ...ready, itemsStatus: 'loading' }), false);
    assert.equal(overviewWriteReady({ ...ready, categoriesStatus: 'loading' }), false);
    // Just after a switch: the listener already follows the new list, the old target is refused.
    assert.equal(overviewWriteReady({ ...ready, itemsListId: 'costco' }), false);
    assert.equal(overviewWriteReady({ ...ready, targetListId: null, itemsListId: null }), false);
  });

  test('a listener that failed before its first snapshot blocks writes and says it is retrying', () => {
    const ready = { targetListId: 'weekly', itemsListId: 'weekly', itemsStatus: 'ready', categoriesStatus: 'ready' } as const;
    // errorToState: a failure before any snapshot is `error` with the empty initial items.
    const initialError = errorToState(loadingState('items/h/weekly', [] as string[]), 'items/h/weekly', new Error('unavailable'), []);
    assert.equal(initialError.status, 'error');
    assert.equal(overviewWriteReady({ ...ready, itemsStatus: initialError.status }), false);
    assert.equal(writeWait({ ...ready, itemsStatus: initialError.status }), 'retrying');
    assert.equal(writeWaitText('retrying', 'Groceries'), 'Could not load Groceries yet. Retrying…');
    assert.equal(writeWait({ ...ready, itemsStatus: 'loading' }), 'loading');
    assert.equal(writeWaitText('loading', 'Groceries'), 'Loading Groceries…');
    // A failure after a snapshot keeps `ready` with the last items: writes still go (the rules decide).
    const loaded = snapshotToState('items/h/weekly', ['milk'], { fromCache: false, hasPendingWrites: false });
    const laterError = errorToState(loaded, 'items/h/weekly', new Error('unavailable'), []);
    assert.equal(laterError.status, 'ready');
    assert.deepEqual(laterError.value, ['milk']);
    assert.equal(overviewWriteReady({ ...ready, itemsStatus: laterError.status }), true);
    assert.equal(writeWait({ ...ready, itemsStatus: laterError.status }), null);
    // Categories that failed first leave the defaults: no merge depends on them, so writes go.
    assert.equal(overviewWriteReady({ ...ready, categoriesStatus: 'error' }), true);
  });
});

describe("overview: this device's own ticks survive a reload (SH-28c)", () => {
  const memory = () => {
    const data = new Map<string, string>();
    return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), data };
  };
  const now = Date.parse('2026-11-11T18:00:00Z');
  const names = new Map([['alex', 'Alex']]);
  const tick = (by: string, minutesAgo: number, opId: string) => ({
    status: 'purchased' as const,
    purchasedByUid: by,
    purchasedAt: { toMillis: () => now - minutesAgo * 60_000 },
    purchaseOpId: opId,
  });

  test('recorded per household and list, restored after a reload, so own ticks are not "another device"', () => {
    const storage = memory();
    assert.equal(recordLocalTick(storage, 'house', 'weekly', 'op-1', now - 120_000), true);
    assert.equal(recordLocalTick(storage, 'house', 'weekly', 'op-2', now - 60_000), true);
    assert.equal(recordLocalTick(storage, 'house', 'costco', 'op-3', now), true);
    // A reload: nothing in memory, everything from storage.
    const restored = readLocalTicks(storage, 'house', 'weekly', now);
    assert.deepEqual([...restored.opIds].sort(), ['op-1', 'op-2']);
    assert.equal(restored.reliable, true);
    assert.deepEqual([...readLocalTicks(storage, 'other-house', 'weekly', now).opIds], []);
    const items = [tick('me', 2, 'op-1'), tick('me', 1, 'op-2'), { status: 'needed' as const }];
    assert.equal(shoppingActivity({ items, now, uid: 'me', localOpIds: restored.opIds, names, selfKnown: restored.reliable }), null);
  });

  test('a real second device (purchase ids this device never made) still shows', () => {
    const storage = memory();
    recordLocalTick(storage, 'house', 'weekly', 'op-1', now);
    const local = readLocalTicks(storage, 'house', 'weekly', now);
    const items = [tick('me', 3, 'phone-1'), tick('me', 2, 'phone-2'), tick('alex', 1, 'a-1'), tick('alex', 2, 'a-2'), { status: 'needed' as const }];
    assert.equal(
      shoppingActivity({ items, now, uid: 'me', localOpIds: local.opIds, names, selfKnown: local.reliable })?.label,
      'Alex and You are shopping · 1 left',
    );
  });

  test('a pending (unacknowledged) tick is never aged out; an acknowledged one ages from its acknowledgement', () => {
    const storage = memory();
    const long = 3 * LOCAL_TICKS_KEEP_MS;
    recordLocalTick(storage, 'house', 'weekly', 'pending', now - long);
    recordLocalTick(storage, 'house', 'weekly', 'acked', now - long);
    // Acknowledged long after it was made (a write queued offline that synced later).
    settleLocalTick(storage, 'house', 'weekly', 'acked', now - 60_000, 'acknowledged');
    assert.deepEqual([...readLocalTicks(storage, 'house', 'weekly', now).opIds].sort(), ['acked', 'pending']);
    // Its keep window counts from the acknowledgement, not from the tick.
    assert.deepEqual([...readLocalTicks(storage, 'house', 'weekly', now - 60_000 + LOCAL_TICKS_KEEP_MS + 1).opIds], ['pending']);
    // A refused tick is forgotten at once.
    settleLocalTick(storage, 'house', 'weekly', 'pending', now, 'refused');
    assert.deepEqual([...readLocalTicks(storage, 'house', 'weekly', now).opIds], ['acked']);
    // A legacy entry without ackAt counts as acknowledged when made, and is pruned on write.
    storage.data.set(LOCAL_TICKS_KEY, JSON.stringify({ 'house/weekly': [{ opId: 'legacy', at: now - LOCAL_TICKS_KEEP_MS - 1 }] }));
    recordLocalTick(storage, 'house', 'weekly', 'new', now);
    assert.deepEqual([...readLocalTicks(storage, 'house', 'weekly', now).opIds], ['new']);
    assert.doesNotMatch(storage.data.get(LOCAL_TICKS_KEY) ?? '', /"legacy"/);
  });

  test('ticked offline, offline past the window, reconnect and reload: still this device, never "another device"', () => {
    const storage = memory();
    const tickedAt = now - 45 * 60_000;
    recordLocalTick(storage, 'house', 'weekly', 'op-1', tickedAt, 'milk');
    recordLocalTick(storage, 'house', 'weekly', 'op-2', tickedAt + 1000, 'eggs');
    // The queued writes reach the server on reconnect: purchasedAt is the server's time now.
    const items = [
      { id: 'milk', status: 'purchased' as const, purchasedByUid: 'me', purchaseOpId: 'op-1', purchasedAt: { toMillis: () => now - 5_000 } },
      { id: 'eggs', status: 'purchased' as const, purchasedByUid: 'me', purchaseOpId: 'op-2', purchasedAt: { toMillis: () => now - 4_000 } },
      { id: 'tea', status: 'needed' as const },
    ];
    // After the reload nothing is in memory; the first snapshot settles the stored ticks.
    assert.equal(syncLocalTicks(storage, 'house', 'weekly', items, now), true);
    const local = readLocalTicks(storage, 'house', 'weekly', now);
    assert.deepEqual([...local.opIds].sort(), ['op-1', 'op-2']);
    assert.equal(shoppingActivity({ items, now, uid: 'me', localOpIds: local.opIds, names, selfKnown: local.reliable }), null);
    // ... and they now age from that acknowledgement.
    assert.deepEqual([...readLocalTicks(storage, 'house', 'weekly', now + LOCAL_TICKS_KEEP_MS + 1).opIds], []);
  });

  test('a snapshot keeps pending ticks it still shows and drops purchases that are gone', () => {
    const storage = memory();
    recordLocalTick(storage, 'house', 'weekly', 'shown', now - 10 * 60_000, 'a');
    recordLocalTick(storage, 'house', 'weekly', 'unticked', now - 10 * 60_000, 'b');
    recordLocalTick(storage, 'house', 'weekly', 'fresh', now - 1_000, 'c');
    const items = [
      // Still pending (no server time yet): kept, not acknowledged.
      { status: 'purchased' as const, purchaseOpId: 'shown', purchasedAt: null },
      // Un-ticked (or ticked again under another id): dropped.
      { status: 'needed' as const, purchaseOpId: 'unticked', purchasedAt: null },
    ];
    assert.equal(syncLocalTicks(storage, 'house', 'weekly', items, now), true);
    // `fresh` is not in this snapshot but is younger than the grace (the snapshot may predate it).
    assert.deepEqual([...readLocalTicks(storage, 'house', 'weekly', now).opIds].sort(), ['fresh', 'shown']);
    assert.ok(LOCAL_TICK_SYNC_GRACE_MS >= 1_000);
    // Still pending after any time.
    assert.deepEqual([...readLocalTicks(storage, 'house', 'weekly', now + 10 * LOCAL_TICKS_KEEP_MS).opIds].sort(), ['fresh', 'shown']);
    assert.equal(syncLocalTicks(storage, 'other', 'weekly', items, now), false);
  });

  test('a tick still in the personal queue (no snapshot shows it) is kept past the grace (EH-23, Codex #358)', () => {
    const storage = memory();
    recordLocalTick(storage, 'house', 'weekly', 'queued', now - 10 * 60_000, 'a');
    recordLocalTick(storage, 'house', 'weekly', 'lost', now - 10 * 60_000, 'b');
    const items = [{ status: 'needed' as const, purchaseOpId: undefined, purchasedAt: null }];
    assert.equal(syncLocalTicks(storage, 'house', 'weekly', items, now, new Set(['queued'])), true);
    assert.deepEqual([...readLocalTicks(storage, 'house', 'weekly', now).opIds], ['queued']);
  });

  test('bounded per list: past the cap the oldest acknowledged ticks go first', () => {
    const storage = memory();
    recordLocalTick(storage, 'house', 'weekly', 'pending-old', now - 1000);
    for (let index = 0; index < LOCAL_TICKS_CAP; index += 1) {
      recordLocalTick(storage, 'house', 'weekly', `acked-${index}`, now);
      settleLocalTick(storage, 'house', 'weekly', `acked-${index}`, now + index, 'acknowledged');
    }
    const ids = readLocalTicks(storage, 'house', 'weekly', now).opIds;
    assert.equal(ids.size, LOCAL_TICKS_CAP);
    assert.ok(ids.has('pending-old'));
    assert.ok(!ids.has('acked-0'));
  });

  test('corrupt storage starts over; unavailable storage shows no "You … on another device" (other members still do)', () => {
    const storage = memory();
    storage.data.set(LOCAL_TICKS_KEY, '{not json');
    assert.deepEqual(readLocalTicks(storage, 'house', 'weekly', now), { opIds: new Set(), reliable: true });
    assert.equal(recordLocalTick(storage, 'house', 'weekly', 'op-1', now), true);
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    assert.equal(recordLocalTick(blocked, 'house', 'weekly', 'op-1', now), false);
    const unavailable = readLocalTicks(blocked, 'house', 'weekly', now);
    assert.equal(unavailable.reliable, false);
    assert.equal(readLocalTicks(null, 'house', 'weekly', now).reliable, false);
    const full = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
    assert.equal(recordLocalTick(full, 'house', 'weekly', 'op-1', now), false);
    const items = [tick('me', 2, 'x-1'), tick('me', 1, 'x-2'), tick('alex', 1, 'a-1'), tick('alex', 2, 'a-2')];
    assert.equal(
      shoppingActivity({ items, now, uid: 'me', localOpIds: unavailable.opIds, names, selfKnown: false })?.label,
      'Alex is shopping · all in the cart',
    );
  });
});

describe('the overview decides on confirmed activity only (SH3-15)', () => {
  const lists = [{ id: 'costco', type: 'Grocery' as const }, { id: 'weekly', type: 'Grocery' as const }, { id: 'tools', type: 'Hardware' as const }];
  const liveIds = new Set(['costco', 'weekly', 'tools']);
  const base = { lists, liveIds, graceOver: false, offline: false };
  test('a cached answer while online is not enough: the overview waits rather than latch yesterday\'s list', () => {
    const cached = { costco: { lastActivity: 9, fromCache: true }, weekly: { lastActivity: 1, fromCache: false } };
    assert.equal(overviewGroceryActivity({ ...base, counts: cached }).known, false);
    const confirmed = { costco: { lastActivity: 2, fromCache: false }, weekly: { lastActivity: 5, fromCache: false } };
    assert.deepEqual(overviewGroceryActivity({ ...base, counts: confirmed }), { activity: { costco: 2, weekly: 5 }, known: true });
  });
  test('offline the cache decides; after the grace what is there decides; unanswered lists wait until then', () => {
    const cached = { costco: { lastActivity: 9, fromCache: true }, weekly: { lastActivity: 1, fromCache: true } };
    assert.equal(overviewGroceryActivity({ ...base, counts: cached, offline: true }).known, true);
    assert.equal(overviewGroceryActivity({ ...base, counts: cached, graceOver: true }).known, true);
    assert.equal(overviewGroceryActivity({ ...base, counts: { costco: { lastActivity: 9 } } }).known, false);
    // A list without a live listener has no activity and never holds the choice up.
    assert.equal(overviewGroceryActivity({ ...base, liveIds: new Set(['costco']), counts: { costco: { lastActivity: 9 } } }).known, true);
  });
  test('the cached activity a waiting overview holds never picks the list; the confirmed one does', () => {
    const lists2 = [{ id: 'costco', name: 'Costco', type: 'Grocery' as const }, { id: 'weekly', name: 'Weekly', type: 'Grocery' as const }];
    const stale = overviewGroceryActivity({ ...base, lists: lists2, counts: { costco: { lastActivity: 9, fromCache: true }, weekly: { lastActivity: 1, fromCache: true } } });
    assert.equal(chooseOverviewList({ lists: lists2, defaultListId: null, defaultKnown: true, activity: stale.activity, activityKnown: stale.known }).waiting, true);
    const fresh = overviewGroceryActivity({ ...base, lists: lists2, counts: { costco: { lastActivity: 9, fromCache: false }, weekly: { lastActivity: 20, fromCache: false } } });
    assert.equal(chooseOverviewList({ lists: lists2, defaultListId: null, defaultKnown: true, activity: fresh.activity, activityKnown: fresh.known }).list?.id, 'weekly');
  });
});
