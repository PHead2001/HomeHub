import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { eligibleGroceryLists, ITEM_ACTIVITY_FIELDS, itemActivityMillis, listActivityMillis, resolveGroceryDestination, resolveListDestination, resolveListDestinationWith } from '../../src/lib/shopping/destination';
import { defaultList, findList } from '../../src/lib/dashboard/quick-add';
import { groceryListChoice } from '../../src/lib/shopping/pantry-batches';
import { quickAddDecision } from '../../src/lib/shopping/live-state';
import { addedRaisedCopy } from '../../src/lib/shopping/items';
import { itemModeLists } from '../../src/lib/dashboard/palette-mode';

const weekly = { id: 'weekly', name: 'Weekly Groceries', type: 'Grocery' };
const costco = { id: 'costco', name: 'Costco Run', type: 'Grocery' };
const party = { id: 'party', name: 'Party Supplies', type: 'Grocery' };
const hardware = { id: 'hardware', name: 'Hardware', type: 'Hardware' };
const lists = [weekly, costco, party, hardware];
const ts = (ms: number) => ({ toMillis: () => ms });

describe('the shared destination order (SH3-15, QA3-3, BL3-1)', () => {
  test('eligible lists are the Grocery lists, by name', () => {
    assert.deepEqual(eligibleGroceryLists(lists).map((list) => list.id), ['costco', 'party', 'weekly']);
  });

  test('an explicit choice wins, then the station\'s, then the household default, then the most recently used', () => {
    const activity = { costco: 1, weekly: 2, party: 3 };
    const base = { lists, defaultListId: 'weekly', activity };
    assert.deepEqual(
      [
        resolveGroceryDestination({ ...base, explicitId: 'costco', stationId: 'party' }),
        resolveGroceryDestination({ ...base, stationId: 'party' }),
        resolveGroceryDestination(base),
        resolveGroceryDestination({ ...base, defaultListId: null }),
      ].map((choice) => [choice.list?.id, choice.source]),
      [['costco', 'explicit'], ['party', 'station'], ['weekly', 'default'], ['party', 'recent']],
    );
  });

  test('ids that are not Grocery lists (or gone) are skipped', () => {
    const choice = resolveGroceryDestination({ lists, explicitId: 'hardware', stationId: 'deleted', defaultListId: 'hardware', activity: { weekly: 10 } });
    assert.equal(choice.list?.id, 'weekly');
    assert.equal(choice.source, 'recent');
  });

  test('a household with one Grocery list always gets it; none gets nothing', () => {
    assert.equal(resolveGroceryDestination({ lists: [weekly, hardware], defaultKnown: false, activityKnown: false }).list?.id, 'weekly');
    assert.equal(resolveGroceryDestination({ lists: [weekly], defaultListId: 'weekly' }).source, 'default');
    assert.deepEqual(resolveGroceryDestination({ lists: [hardware] }), { list: null, source: 'none', groceries: [], waiting: false });
  });

  test('waits while the default (or, without one, the use) is unknown, never guessing first by name', () => {
    assert.equal(resolveGroceryDestination({ lists, defaultKnown: false }).waiting, true);
    assert.equal(resolveGroceryDestination({ lists, activityKnown: false }).waiting, true);
    assert.equal(resolveGroceryDestination({ lists, activityKnown: false }).list, null);
    // Explicit and station choices need neither.
    assert.equal(resolveGroceryDestination({ lists, stationId: 'costco', defaultKnown: false, activityKnown: false }).list?.id, 'costco');
  });

  test('nothing known about any list: the first by name', () => {
    const choice = resolveGroceryDestination({ lists, activity: { costco: null } });
    assert.deepEqual([choice.list?.id, choice.source], ['costco', 'first']);
  });

  test('another surface adding to the party list does not move an explicit, station or default destination', () => {
    const afterParty = { costco: 1, weekly: 2, party: 999 };
    assert.equal(resolveGroceryDestination({ lists, stationId: 'weekly', activity: afterParty }).list?.id, 'weekly');
    assert.equal(resolveGroceryDestination({ lists, defaultListId: 'weekly', activity: afterParty }).list?.id, 'weekly');
  });

  test('a list\'s use is its newest add, tick, edit or restore', () => {
    assert.equal(itemActivityMillis({ createdAt: new Date(5), purchasedAt: ts(9), editedAt: null }), 9);
    assert.equal(itemActivityMillis({ createdAt: '1970-01-01T00:00:00.007Z' }), 7);
    assert.equal(itemActivityMillis({}), null);
    assert.equal(listActivityMillis([{ createdAt: ts(3) }, { restoredAt: ts(11) }, { editedAt: ts(4) }]), 11);
    assert.equal(listActivityMillis([]), null);
  });

  test('the palette\'s Item mode preselects the resolved destination when it offers it', () => {
    assert.equal(itemModeLists(lists, 'weekly').initial?.id, 'weekly');
    assert.equal(itemModeLists(lists, 'hardware').initial?.id, 'costco', 'not offered: the resolver\'s tie-break, the first Grocery list by name');
    assert.equal(itemModeLists(lists).initial?.id, 'costco');
  });
});

describe('the add toast counts new items and raised quantities apart (SH3-5)', () => {
  test('only new, only raised, and both', () => {
    assert.deepEqual(addedRaisedCopy(3, 0), { title: '3 items added' });
    assert.deepEqual(addedRaisedCopy(0, 3), { title: 'Quantities raised', description: 'Raised 3 items already on the list.' });
    assert.deepEqual(addedRaisedCopy(1, 2), { title: 'Added 1, raised 2', description: '1 new item added; 2 items already on the list had the quantity raised.' });
  });
});

describe('every surface that adds without a named list uses the resolver (SH3-15, QA3-3)', () => {
  const other = { id: 'other', name: 'Another', type: 'Other' };
  test('with no Grocery list, an explicit list, else the one used most recently, else the first by name', () => {
    assert.equal(resolveListDestination({ lists: [hardware, other], explicitId: 'hardware' }).list, hardware);
    assert.equal(resolveListDestination({ lists: [hardware, other], activity: { hardware: 5 } }).list, hardware);
    assert.deepEqual(resolveListDestination({ lists: [hardware, other] }).source, 'first');
    assert.equal(resolveListDestination({ lists: [hardware, other] }).list, other);
    assert.equal(resolveListDestination({ lists: [hardware, other], activityKnown: false }).waiting, true);
    assert.equal(resolveListDestination({ lists: [] }).list, null);
  });

  test('Grocery lists keep the Grocery order whatever order the surface holds them in', () => {
    assert.equal(resolveListDestination({ lists: [hardware, weekly, costco] }).list, costco);
    assert.equal(defaultList([hardware, weekly, costco]), costco);
    assert.equal(defaultList([hardware, weekly, costco], 'weekly'), weekly);
    assert.equal(defaultList([hardware, other]), other);
    // "to the food list" names the Grocery type, not one list: the destination, else the tie-break.
    assert.equal(findList('food', [weekly, hardware, costco], 'weekly'), weekly);
    assert.equal(findList('food', [weekly, hardware, costco]), costco);
    assert.deepEqual(groceryListChoice([weekly, costco, hardware]), { kind: 'pick', lists: [costco, weekly], preselectId: 'costco' });
    assert.deepEqual(groceryListChoice([weekly, costco], 'weekly'), { kind: 'pick', lists: [costco, weekly], preselectId: 'weekly' });
    assert.deepEqual(quickAddDecision({ requested: true, confirmed: true, canEdit: true, lists: [weekly, hardware, costco] }), { kind: 'open', listId: 'costco' });
    assert.deepEqual(quickAddDecision({ requested: true, confirmed: true, canEdit: true, lists: [weekly, hardware, costco], destinationId: 'weekly' }), { kind: 'open', listId: 'weekly' });
  });
});

describe('both activity readers see the same use (SH3-15)', () => {
  const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  test('every activity field counts, a restore by Undo included', () => {
    assert.deepEqual([...ITEM_ACTIVITY_FIELDS], ['createdAt', 'purchasedAt', 'editedAt', 'restoredAt', 'mergedAt']);
    for (const field of ITEM_ACTIVITY_FIELDS) assert.equal(itemActivityMillis({ createdAt: ts(1), [field]: ts(50) }), 50, field);
  });

  test('the one-time read queries the newest item by each of the same fields', () => {
    const source = read('src/lib/shopping/destination-reads.ts');
    assert.match(source, /ITEM_ACTIVITY_FIELDS\.map\(/);
    assert.doesNotMatch(source, /\['createdAt', 'purchasedAt', 'editedAt'\]/);
  });

  test('the pantry drops a "Put on a shopping list" request after the tab was left during the destination read', () => {
    const source = read('src/components/pantry-inventory-client.tsx');
    assert.match(source, /await readGroceryListChoice\(householdId, lists\);\n(?:\s*\/\/.*\n)*\s*if \(request !== addToListRequestRef\.current\) return;/);
  });
});

describe('the palette reads what the order needs, for any kind of list (QA3-3)', () => {
  const reader = (defaultId: string | null, activity: Record<string, number | null>) => {
    const calls: string[] = [];
    return {
      calls,
      read: {
        defaultListId: async () => { calls.push('default'); return defaultId; },
        activity: async (ids: string[]) => { calls.push(`activity:${ids.join(',')}`); return activity; },
      },
    };
  };
  const tools = { id: 'tools', name: 'A Tools', type: 'Hardware' };
  const party = { id: 'party-x', name: 'Party', type: 'Custom' };
  test('no Grocery list: the list of any kind used most recently, read from every list', async () => {
    const { calls, read } = reader(null, { tools: 1, 'party-x': 9 });
    assert.equal((await resolveListDestinationWith([tools, party], {}, read)).list, party);
    assert.deepEqual(calls, ['activity:tools,party-x']);
  });
  test('several Grocery lists: the default first, then their use; one list or an explicit one reads nothing', async () => {
    const withDefault = reader('weekly', {});
    assert.equal((await resolveListDestinationWith([weekly, costco, tools], {}, withDefault.read)).list, weekly);
    assert.deepEqual(withDefault.calls, ['default']);
    const noDefault = reader(null, { weekly: 1, costco: 5 });
    assert.equal((await resolveListDestinationWith([weekly, costco, tools], {}, noDefault.read)).list, costco);
    assert.deepEqual(noDefault.calls, ['default', 'activity:costco,weekly']);
    const none = reader(null, {});
    assert.equal((await resolveListDestinationWith([weekly, tools], {}, none.read)).list, weekly);
    assert.equal((await resolveListDestinationWith([tools, party], { explicitId: 'tools' }, none.read)).list, tools);
    assert.deepEqual(none.calls, []);
  });
  test('the command index resolves through it', () => {
    const source = readFileSync('src/components/command/use-command-index.ts', 'utf8');
    assert.match(source, /await readListDestination\(householdId, quickLists\)/);
  });
});

describe('a merged addition counts as the list\'s use (SH3-15)', () => {
  test('a raised quantity makes its list the most recent, for the live and the one-time readers alike', () => {
    // List A got an older new item but a newer merge; list B a newer new item than A's.
    const a = listActivityMillis([{ createdAt: ts(10), mergedAt: ts(90) }]);
    const b = listActivityMillis([{ createdAt: ts(50) }]);
    assert.equal(resolveGroceryDestination({ lists: [weekly, costco], activity: { weekly: a, costco: b } }).list, weekly);
  });

  test('every merge writes mergedAt: the phone\'s transaction and the tablet\'s server merge', () => {
    const read = (path: string) => readFileSync(path, 'utf8');
    assert.match(read('src/lib/shopping/item-writes.ts'), /quantity: increment\(add\), mergedAt: serverTimestamp\(\)/);
    assert.match(read('src/lib/server/shopping-item-operations.ts'), /\{ quantity: merged\.after, mergedAt: FieldValue\.serverTimestamp\(\) \}/);
    const rules = read('firestore.rules');
    assert.match(rules, /'editedByUid', 'editedAt', 'mergedAt'\]\)/);
    assert.match(rules, /\(!\('mergedAt' in keys\) \|\| shoppingMergedAtValid\(data\)\)/);
  });
});
