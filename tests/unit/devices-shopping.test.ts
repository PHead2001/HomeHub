import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { DEVICE_ACTION_POLICY, UNDO_OF, UNDO_PROVEN, requiredLevel } from '../../src/lib/devices/action-policy';
import { addedNames, choreAnswerMeaning, queuedFollowUp, queuedSendResult, SENDABLE_CAPABILITIES, UNDO_CAPABILITY_OF } from '../../src/lib/devices/device-action-answers';
import { dropNotice, createQueuedAction, queueAllowed } from '../../src/lib/devices/offline-queue';
import { kitchenActivity, kitchenAttribution, kitchenItems, kitchenListChoice, kitchenLists, rosterFirstNames } from '../../src/lib/devices/tablet-shopping';
import { devicePermissions } from '../../src/lib/devices/tablet-settings-apply';
import { restoreItemData } from '../../src/lib/shopping/items';
import { cartRows, itemDraft, itemEditChanges, stepQuantity } from '../../src/lib/devices/tablet-cart';
import { putAwayMessage } from '../../src/lib/devices/device-action-answers';
import { startsOnShelf } from '../../src/components/shopping/put-away-dialog';

// Shopping on registered wall tablets (docs/modules/devices/README.md, "Device actions:
// shopping"; audit HP-33, HP-36, SH-11, SH-28; WT-6a, WT-11c, WT-18c, WT-20, WT-22d): the
// policy, what the tablet sends and how it reads the answers, the queue, and the entries an
// add may carry.

const ok = (data: unknown) => ({ ok: true as const, data });

describe('the shopping policy', () => {
  it('add and tick are face* with the personal permission (shopping.edit), queueable, and their Undo only for the original person', () => {
    for (const capability of ['shopping.add', 'shopping.tick'] as const) {
      const policy = DEVICE_ACTION_POLICY[capability];
      assert.equal(policy.section, 'shopping');
      assert.equal(policy.levelClass, 'face');
      assert.deepEqual(policy.permissions, ['shopping.edit']);
      assert.equal('points' in policy, false, 'never the points PIN (WT-22d)');
      assert.equal(policy.queueable, true);
      const undo = DEVICE_ACTION_POLICY[`${capability}.undo` as 'shopping.add.undo'];
      assert.equal(undo.levelClass, 'face');
      assert.equal(undo.actorRule, 'original-actor');
      assert.deepEqual(undo.permissions, ['shopping.edit']);
      assert.ok(UNDO_PROVEN.has(capability) && UNDO_PROVEN.has(`${capability}.undo` as 'shopping.add.undo'));
    }
    assert.deepEqual(UNDO_OF['shopping.add.undo'], ['shopping.add']);
    assert.deepEqual(UNDO_OF['shopping.tick.undo'], ['shopping.tick']);
  });

  it('the cart and the item sheet (SH3-7, SH3-8) are face* with Undo for the original person; Remove needs shopping.delete; Put away is never queued', () => {
    for (const capability of ['shopping.untick', 'shopping.editItem', 'shopping.remove', 'shopping.putAway'] as const) {
      const policy = DEVICE_ACTION_POLICY[capability];
      assert.equal(policy.section, 'shopping', capability);
      assert.equal(policy.levelClass, 'face', capability);
      assert.deepEqual(policy.permissions, capability === 'shopping.remove' ? ['shopping.delete'] : ['shopping.edit'], capability);
      assert.equal(policy.queueable, capability === 'shopping.putAway' ? undefined : true, capability);
      const undo = DEVICE_ACTION_POLICY[`${capability}.undo` as 'shopping.untick.undo'];
      assert.equal(undo.levelClass, 'face', capability);
      assert.equal(undo.actorRule, 'original-actor', capability);
      assert.deepEqual(undo.permissions, ['shopping.edit'], capability);
      assert.ok(UNDO_PROVEN.has(capability) && UNDO_PROVEN.has(`${capability}.undo` as 'shopping.untick.undo'), capability);
      assert.deepEqual(UNDO_OF[`${capability}.undo` as 'shopping.untick.undo'], [capability]);
      assert.equal(UNDO_CAPABILITY_OF[capability], `${capability}.undo`);
      assert.ok(SENDABLE_CAPABILITIES.has(capability) && SENDABLE_CAPABILITIES.has(`${capability}.undo` as 'shopping.untick.undo'), capability);
    }
    assert.equal(queueAllowed('shopping.putAway', { pointsPin: 'off', actorRole: 'owner' }), false);
    assert.equal(queueAllowed('shopping.untick', { pointsPin: 'off', actorRole: 'owner' }), true);
  });

  it('used-up and scanning stay off tablets', () => {
    for (const capability of ['shopping.usedUp', 'shopping.scan', 'ai.categorize'] as const) {
      assert.equal(DEVICE_ACTION_POLICY[capability].levelClass, 'not_on_tablets', capability);
      assert.equal(SENDABLE_CAPABILITIES.has(capability), false, capability);
    }
  });

  it('face level for every adult and the points PIN never raises it; a face-level add or tick may wait in the queue', () => {
    for (const pointsPin of ['off', 'kids', 'everyone'] as const) {
      for (const actorRole of ['owner', 'member', 'child'] as const) {
        assert.equal(requiredLevel('shopping.add', { pointsPin, actorRole }), 'face');
        assert.equal(requiredLevel('shopping.tick', { pointsPin, actorRole }), 'face');
        assert.equal(queueAllowed('shopping.tick', { pointsPin, actorRole }), true);
      }
    }
  });
});

describe('what the tablet sends and how it reads the answers', () => {
  it('sends add and tick with their Undo; each offers the Undo the server maps back to it', () => {
    for (const capability of ['shopping.add', 'shopping.add.undo', 'shopping.tick', 'shopping.tick.undo'] as const) assert.ok(SENDABLE_CAPABILITIES.has(capability), capability);
    assert.equal(UNDO_CAPABILITY_OF['shopping.add'], 'shopping.add.undo');
    assert.equal(UNDO_CAPABILITY_OF['shopping.tick'], 'shopping.tick.undo');
    const runtime = readFileSync('src/components/devices/use-device-actions.tsx', 'utf8');
    for (const action of ['addShoppingItemsFromTabletAction', 'undoShoppingAddFromTabletAction', 'tickShoppingItemFromTabletAction', 'undoShoppingTickFromTabletAction']) {
      assert.match(runtime, new RegExp(action));
    }
  });

  it('an add names what it added and offers Undo; a tick says it is in the cart and offers Undo', () => {
    assert.deepEqual(choreAnswerMeaning('shopping.add', { result: { status: 'added', items: [{ name: 'Milk' }] } }, 'Add'), { undoable: true, message: 'Milk added.' });
    assert.equal(choreAnswerMeaning('shopping.add', { result: { status: 'added', items: [{ name: 'Milk' }, { name: 'Eggs' }, { name: 'Bread' }, { name: 'Tea' }] } }, 'Add').message, 'Milk, Eggs and 2 more added.');
    assert.deepEqual(choreAnswerMeaning('shopping.tick', { result: { status: 'ticked' } }, 'Milk'), { undoable: true, message: 'Milk is in the cart.' });
  });

  it('nothing changed reads as a plain notice without Undo, naming the earlier buyer without an email', () => {
    assert.deepEqual(choreAnswerMeaning('shopping.tick', { result: { status: 'already', byName: 'Sam' } }, 'Milk'), { undoable: false, notice: true, message: 'Already in the cart: Sam ticked it.' });
    assert.equal(choreAnswerMeaning('shopping.tick', { result: { status: 'already', byName: 'sam@example.test' } }, 'Milk').message, 'Already in the cart.');
    assert.equal(choreAnswerMeaning('shopping.tick', { result: { status: 'gone' } }, 'Milk').message, 'That item was removed meanwhile.');
    assert.equal(choreAnswerMeaning('shopping.add', { result: { status: 'gone' } }, 'Add').message, 'That list was removed meanwhile.');
    // SH3-4: the item chosen with "Increase quantity" in the kitchen quick add was bought or removed first.
    const changed = choreAnswerMeaning('shopping.add', { result: { status: 'target_changed', itemIds: ['milk'] } }, 'Add');
    assert.equal(changed.message, 'That item was bought or removed meanwhile. Press Add again.');
    assert.equal(changed.undoable, false);
    for (const status of ['undone', 'already', 'not_applied']) {
      assert.deepEqual(choreAnswerMeaning('shopping.tick.undo', { status }, 'Milk'), { undoable: false, message: 'Undone.' });
    }
  });

  it('a queued replay is kept only when it applied; a tick someone made first is dropped with why', () => {
    assert.deepEqual(queuedSendResult('shopping.add', ok({ result: { status: 'added', items: [] } })), { ok: true });
    assert.deepEqual(queuedSendResult('shopping.tick', ok({ result: { status: 'ticked' } })), { ok: true });
    assert.deepEqual(queuedSendResult('shopping.tick', ok({ result: { status: 'already', byName: 'Sam' } })), { ok: false, code: 'conflict', reason: 'already in the cart: Sam ticked it.' });
    assert.deepEqual(queuedSendResult('shopping.add', ok({ result: { status: 'gone' } })), { ok: false, code: 'invalid_input', reason: 'that list was removed meanwhile.' });
    for (const undo of ['shopping.add.undo', 'shopping.tick.undo'] as const) {
      for (const status of ['undone', 'already', 'not_applied']) assert.deepEqual(queuedSendResult(undo, ok({ status })), { ok: true });
      assert.deepEqual(queuedSendResult(undo, { ok: false, code: 'changed_since' }), { ok: false, code: 'changed_since' });
    }
    const entry = createQueuedAction({
      opId: '00000000-0000-4000-8000-000000000001', kind: 'action', householdId: 'H', deviceId: 'D'.repeat(20), generation: 1,
      capability: 'shopping.tick', actorUid: 'max', actorName: 'Max', intent: { listId: 'l', itemId: 'i' },
    }, new Date('2026-11-20T10:00:00Z'));
    assert.equal(dropNotice([{ entry, code: 'forbidden' }]), "1 change from this tablet couldn't be saved: Max can no longer tick shopping items here.");
  });

  it('addedNames', () => {
    assert.equal(addedNames([]), 'Items');
    assert.equal(addedNames([{ name: 'Milk' }, { name: 'Eggs' }]), 'Milk and Eggs');
  });
});

describe('a phone restoring a deleted item a tablet wrote', () => {
  it('restoreItemData drops the tablet fields (the rules refuse them from a phone)', () => {
    const restored = restoreItemData({ name: 'Milk', deviceAttribution: { deviceId: 'd' }, purchaseDeviceAttribution: { deviceId: 'd' }, addedByUid: 'max' }, 'olive', 'op') as Record<string, unknown>;
    assert.equal('deviceAttribution' in restored, false);
    assert.equal('purchaseDeviceAttribution' in restored, false);
    assert.equal(restored.addedByUid, 'max');
    assert.equal(restored.restoredByUid, 'olive');
  });
});

describe('kitchen mode on the tablet (SH-11)', () => {
  const lists = kitchenLists([
    { id: 'hardware', name: 'Hardware', type: 'Hardware' },
    { id: 'costco', name: 'Costco', type: 'Grocery', storeId: 'costco-store' },
    { id: 'weekly', name: 'Weekly', type: 'Grocery' },
  ]);

  it('lists by name, with their store', () => {
    assert.deepEqual(lists.map((list) => [list.id, list.storeId]), [['costco', 'costco-store'], ['hardware', null], ['weekly', null]]);
  });

  it('shows the list in the address, else the shared destination order: the household default, then the Grocery list used most recently (SH3-15)', () => {
    assert.equal(kitchenListChoice({ lists, pickedId: 'hardware', defaultListId: 'weekly', defaultKnown: true }).list?.id, 'hardware');
    assert.deepEqual(kitchenListChoice({ lists, pickedId: null, defaultListId: 'weekly', defaultKnown: true }), { list: lists[2], waiting: false, needsActivity: false });
    // No default: the lists' use decides, so the view waits for it rather than show the first by name.
    assert.deepEqual(kitchenListChoice({ lists, pickedId: 'gone', defaultListId: null, defaultKnown: true }), { list: null, waiting: true, needsActivity: true });
    assert.equal(kitchenListChoice({ lists, pickedId: null, defaultListId: null, defaultKnown: true, activity: { costco: 1_000, weekly: 5_000 }, activityKnown: true }).list?.id, 'weekly');
    // Nothing known about any of them: the resolver's own tie-break, the first by name.
    assert.equal(kitchenListChoice({ lists, pickedId: null, defaultListId: null, defaultKnown: true, activity: {}, activityKnown: true }).list?.id, 'costco');
    assert.deepEqual(kitchenListChoice({ lists, pickedId: null, defaultListId: null, defaultKnown: false }), { list: null, waiting: true, needsActivity: false });
  });

  it('with no Grocery list, the only list, else the list of any kind used most recently', () => {
    const noGrocery = kitchenLists([{ id: 'hardware', name: 'Hardware', type: 'Hardware' }]);
    assert.equal(kitchenListChoice({ lists: noGrocery, pickedId: null, defaultListId: null, defaultKnown: false }).list?.id, 'hardware');
    const two = kitchenLists([{ id: 'hardware', name: 'Hardware', type: 'Hardware' }, { id: 'party', name: 'Party', type: 'Other' }]);
    assert.equal(kitchenListChoice({ lists: two, pickedId: null, defaultListId: null, defaultKnown: true }).waiting, true);
    assert.equal(kitchenListChoice({ lists: two, pickedId: null, defaultListId: null, defaultKnown: true, activity: { party: 9 }, activityKnown: true }).list?.id, 'party');
    assert.deepEqual(kitchenListChoice({ lists: [], pickedId: null, defaultListId: null, defaultKnown: true }), { list: null, waiting: false, needsActivity: false });
  });
});

describe('attribution and "is shopping" on the tablet (SH-28)', () => {
  const now = Date.parse('2026-11-20T15:00:00Z');
  const names = rosterFirstNames([{ uid: 'sam', name: 'Sam Lee' }, { uid: 'alex', name: 'Alex' }]);
  const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);

  it('rows say who added an item by first name and how long ago; never "You"; an unknown adder is "Member"', () => {
    assert.equal(kitchenAttribution({ addedByUid: 'sam', createdAt: new Date(now - 2 * 86_400_000) }, names, now), 'Sam added · 2d');
    assert.equal(kitchenAttribution({ addedByUid: 'former', createdAt: minutesAgo(5) }, names, now), 'Member added · 5m');
    assert.equal(kitchenAttribution({ addedByUid: undefined, createdAt: minutesAgo(5) }, names, now), null);
  });

  it('a tablet tick is bound to its purchase: a later phone purchase of the same item is not a tablet tick', () => {
    const [own, later] = kitchenItems([
      { id: 'a', name: 'Milk', status: 'purchased', purchaseOpId: 'op-1', purchaseDeviceAttribution: { deviceId: 'd', purchaseOpId: 'op-1' } },
      { id: 'b', name: 'Eggs', status: 'purchased', purchaseOpId: 'phone-2', purchaseDeviceAttribution: { deviceId: 'd', purchaseOpId: 'op-0' } },
    ]);
    assert.equal(own.tickedOnTablet, true);
    assert.equal(later.tickedOnTablet, false);
  });

  it('"Alex is shopping · 1 left" from a member\'s ticks elsewhere in the last 10 minutes; ticks on a wall tablet never count', () => {
    const items = kitchenItems([
      { id: '1', name: 'Milk', status: 'purchased', purchasedByUid: 'alex', purchasedAt: minutesAgo(2), purchaseOpId: 'p1' },
      { id: '2', name: 'Eggs', status: 'purchased', purchasedByUid: 'alex', purchasedAt: minutesAgo(1), purchaseOpId: 'p2' },
      { id: '3', name: 'Tea', status: 'needed' },
      { id: '4', name: 'Rice', status: 'purchased', purchasedByUid: 'sam', purchasedAt: minutesAgo(1), purchaseOpId: 't1', purchaseDeviceAttribution: { purchaseOpId: 't1' } },
      { id: '5', name: 'Oats', status: 'purchased', purchasedByUid: 'sam', purchasedAt: minutesAgo(1), purchaseOpId: 't2', purchaseDeviceAttribution: { purchaseOpId: 't2' } },
    ]);
    assert.equal(kitchenActivity(items, names, now)?.label, 'Alex is shopping · 1 left');
    const kitchenOnly = items.filter((item) => item.id !== '1' && item.id !== '2');
    assert.equal(kitchenActivity(kitchenOnly, names, now), null);
    const old = kitchenItems([
      { id: '1', status: 'purchased', purchasedByUid: 'alex', purchasedAt: minutesAgo(30), purchaseOpId: 'p1' },
      { id: '2', status: 'purchased', purchasedByUid: 'alex', purchasedAt: minutesAgo(25), purchaseOpId: 'p2' },
    ]);
    assert.equal(kitchenActivity(old, names, now), null);
  });
});

describe('the tablet shell and dashboard', () => {
  const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

  it('the Shopping section grants the tile its Tick (shopping.edit) and takes it away when switched off', () => {
    const sections = { chores: true, shopping: true, pets: true, calendar: true, maintenance: true, controls: false };
    assert.equal(devicePermissions(sections)['shopping.edit'], true);
    assert.equal(devicePermissions({ ...sections, shopping: false })['shopping.edit'], false);
    assert.equal(devicePermissions(sections)['shopping.delete'], false);
  });

  it('the dashboard tile ticks through the device action on a tablet, and hides its palette "+" there', () => {
    const tick = read('src/components/dashboard/shopping-tick.tsx');
    assert.match(tick, /tablet\.runAction\(\{ capability: 'shopping\.tick'/);
    assert.ok(tick.indexOf('if (tablet)') < tick.indexOf('if (!householdId || !uid'), 'the tablet branch comes before the signed-in check');
    assert.match(read('src/components/dashboard/bento-grid.tsx'), /permissions\['shopping\.edit'\] && scopeKind !== 'device'/);
  });

  it('the kitchen view writes only through device actions and reads through the tablet listener (plus the one-time read of the lists\' use)', () => {
    const view = read('src/components/devices/tablet-shopping.tsx');
    assert.match(view, /readListActivity\(householdId/);
    assert.doesNotMatch(view, /\b(setDoc|updateDoc|addDoc|deleteDoc|runTransaction|writeBatch)\b/);
    assert.doesNotMatch(view, /@\/lib\/shopping\/(add-items|tick|tick-firestore|item-transactions|item-writes|live)'/);
    assert.match(view, /runAction\(\{ capability: 'shopping\.tick'/);
    assert.match(view, /runAction\(\{ capability: 'shopping\.add'/);
    assert.match(view, /tabletListener<Snapshot>\(/);
    assert.doesNotMatch(read('src/components/devices/tablet-views.tsx'), /read-only on wall tablets/);
    // The Pantry view and the Use soon chips' sheet (SH3-1, SH3-9) read the view's own pantry listener and write through device actions only.
    const pantry = read('src/components/devices/tablet-pantry.tsx');
    assert.doesNotMatch(pantry, /\b(setDoc|updateDoc|addDoc|deleteDoc|runTransaction|writeBatch)\b/);
    assert.match(view, /<TabletPantryView/);
    assert.match(view, /<PantryActionSheet/);
  });
});

describe('the pantry from a tablet scan (BL-20, BL-21)', () => {
  it('Used up and Restock are face actions with their Undo proven; the points PIN never applies; they queue', () => {
    for (const capability of ['pantry.useUp', 'pantry.useUp.undo', 'pantry.restock', 'pantry.restock.undo'] as const) {
      assert.ok(UNDO_PROVEN.has(capability), capability);
      assert.ok(SENDABLE_CAPABILITIES.has(capability), capability);
      assert.equal(DEVICE_ACTION_POLICY[capability].section, 'shopping', capability);
      assert.deepEqual(DEVICE_ACTION_POLICY[capability].permissions, ['shopping.edit'], capability);
    }
    for (const pointsPin of ['off', 'kids', 'everyone'] as const) {
      for (const actorRole of ['member', 'child'] as const) {
        assert.equal(requiredLevel('pantry.useUp', { pointsPin, actorRole }), 'face');
        assert.equal(queueAllowed('pantry.restock', { pointsPin, actorRole }), true);
      }
    }
    assert.equal(UNDO_CAPABILITY_OF['pantry.useUp'], 'pantry.useUp.undo');
    assert.equal(UNDO_CAPABILITY_OF['pantry.restock'], 'pantry.restock.undo');
    assert.deepEqual(UNDO_OF['pantry.useUp.undo'], ['pantry.useUp']);
  });

  it('a queued Used up that took the last package says so when it syncs; nothing else does (D-8)', () => {
    assert.equal(queuedFollowUp('pantry.useUp', ok({ result: { status: 'used', name: 'Beans', remaining: 0, askAddToList: true } })),
      'That was the last Beans. Add it to the shopping list if you need more.');
    assert.equal(queuedFollowUp('pantry.useUp', ok({ result: { status: 'used', name: 'Beans', remaining: 1, askAddToList: false } })), null);
    assert.equal(queuedFollowUp('pantry.useUp', ok({ result: { status: 'not_stocked', name: 'Beans' } })), null);
    assert.equal(queuedFollowUp('pantry.useUp', { ok: false, code: 'conflict' }), null);
    assert.equal(queuedFollowUp('pantry.restock', ok({ result: { status: 'restocked', name: 'Beans', askAddToList: true } })), null);
  });

  it('answers: one package used (the last one says so), restocked, and the no-ops say why without Undo', () => {
    assert.deepEqual(choreAnswerMeaning('pantry.useUp', { result: { status: 'used', name: 'Beans', remaining: 2 } }, 'Beans'), { undoable: true, message: 'Used one Beans. 2 left.' });
    assert.deepEqual(choreAnswerMeaning('pantry.useUp', { result: { status: 'used', name: 'Beans', remaining: 0 } }, 'Beans'), { undoable: true, message: 'Used the last Beans.' });
    assert.deepEqual(choreAnswerMeaning('pantry.restock', { result: { status: 'restocked', name: 'Beans', created: true } }, 'Beans'), { undoable: true, message: 'Beans is in the pantry (1).' });
    assert.deepEqual(choreAnswerMeaning('pantry.useUp', { result: { status: 'not_stocked', name: 'Beans' } }, 'Beans'), { undoable: false, notice: true, message: 'Beans is not in the pantry.' });
    assert.deepEqual(queuedSendResult('pantry.useUp', ok({ result: { status: 'used' } })), { ok: true });
    assert.deepEqual(queuedSendResult('pantry.useUp', ok({ result: { status: 'not_stocked', name: 'Beans' } })), { ok: false, code: 'invalid_input', reason: 'beans is not in the pantry.' });
    assert.deepEqual(queuedSendResult('pantry.restock.undo', ok({ status: 'undone' })), { ok: true });
    assert.deepEqual(queuedSendResult('pantry.restock.undo', ok({ status: 'other' })), { ok: false, code: 'changed_since' });
  });
});

describe('the cart and the item sheet (SH3-7, SH3-8)', () => {
  const item = (id: string, fields: Record<string, unknown> = {}) => kitchenItems([{ id, name: id, quantity: 1, category: 'Dairy', status: 'purchased', ...fields }])[0];

  it('the cart lists the purchased items by name, each waiting to be put away or already in the pantry', () => {
    const rows = cartRows([
      item('Milk', { purchaseOpId: 'p-milk', purchasedAt: { toMillis: () => 1_000 } }),
      item('Bread', { status: 'needed' }),
      item('Apples', { purchaseOpId: 'p-apples' }),
      item('Eggs', { purchaseOpId: 'p-eggs', purchasedAt: { toMillis: () => 1_000 }, pantryCreditedAt: { toMillis: () => 2_000 } }),
    ], new Set(['p-apples']));
    assert.deepEqual(rows.map((row) => [row.item.name, row.state]), [['Apples', 'in_pantry'], ['Eggs', 'in_pantry'], ['Milk', 'waiting']]);
  });

  it('the item sheet sends only the changed fields: a name as stored, a whole quantity from 1 to 999, another aisle', () => {
    const base = itemDraft({ name: 'Milk', quantity: 2, category: 'Dairy' });
    assert.deepEqual(itemEditChanges(base, base), {});
    assert.deepEqual(itemEditChanges(base, { ...base, name: '  oat   milk ' }), { name: 'Oat milk' });
    assert.deepEqual(itemEditChanges(base, { ...base, name: '   ' }), {}, 'an empty name is not a change');
    assert.deepEqual(itemEditChanges(base, { ...base, quantity: 3, category: 'Drinks' }), { quantity: 3, category: 'Drinks' });
    assert.deepEqual(itemEditChanges(base, { ...base, category: 'dairy' }), {});
    assert.equal(stepQuantity(1, -1), 1);
    assert.equal(stepQuantity(999, 1), 999);
    assert.equal(stepQuantity(2, 1), 3);
  });

  it('answers: Not bought, a save and Remove offer Undo; nothing changed is a notice; a put-away says what it did', () => {
    assert.deepEqual(choreAnswerMeaning('shopping.untick', { result: { status: 'unticked', name: 'Milk' } }, 'Milk'), { undoable: true, message: 'Milk is back on the list.' });
    assert.deepEqual(choreAnswerMeaning('shopping.editItem', { result: { status: 'saved', name: 'Oat milk' } }, 'Milk'), { undoable: true, message: 'Oat milk saved.' });
    assert.deepEqual(choreAnswerMeaning('shopping.remove', { result: { status: 'removed', name: 'Milk' } }, 'Milk'), { undoable: true, message: 'Milk removed.' });
    assert.equal(choreAnswerMeaning('shopping.untick', { result: { status: 'not_purchased' } }, 'Milk').message, 'That item is not in the cart any more.');
    assert.equal(choreAnswerMeaning('shopping.editItem', { result: { status: 'gone' } }, 'Milk').message, 'That item was bought or removed meanwhile.');
    const trip = { applied: true, credited: 2, cleared: ['a', 'b', 'c'], skipped: [{ itemId: 'd' }], deferred: [] };
    assert.deepEqual(choreAnswerMeaning('shopping.putAway', { result: { status: 'applied', trip } }, 'Put away'), {
      undoable: true, message: 'Put away 2 items and cleared 3 items from the list. 1 item changed meanwhile and stayed.',
    });
    assert.equal(putAwayMessage({ credited: 0, cleared: ['a'] }), 'Nothing new for the pantry and cleared 1 item from the list.');
    assert.equal(choreAnswerMeaning('shopping.putAway', { result: { status: 'applied', trip: { applied: false } } }, 'Put away').undoable, false);
    assert.equal(choreAnswerMeaning('shopping.putAway', { result: { status: 'refused', code: 'list_missing' } }, 'Put away').message, 'That list was removed meanwhile.');
  });

  it('a queued Not bought, edit or Remove that changed nothing is dropped with why; their Undo answers leave nothing to do', () => {
    assert.deepEqual(queuedSendResult('shopping.untick', ok({ result: { status: 'unticked' } })), { ok: true });
    assert.deepEqual(queuedSendResult('shopping.remove', ok({ result: { status: 'gone' } })), { ok: false, code: 'invalid_input', reason: 'that item was removed meanwhile.' });
    // A queued edit of an item bought meanwhile is not a success (Codex P2 on #354).
    assert.deepEqual(queuedSendResult('shopping.editItem', ok({ result: { status: 'gone' } })), { ok: false, code: 'invalid_input', reason: 'that item was bought or removed meanwhile.' });
    for (const capability of ['shopping.untick.undo', 'shopping.editItem.undo', 'shopping.remove.undo', 'shopping.putAway.undo'] as const) {
      assert.deepEqual(queuedSendResult(capability, ok({ status: 'undone' })), { ok: true }, capability);
    }
    const entry = createQueuedAction({
      opId: '00000000-0000-4000-8000-000000000002', kind: 'action', householdId: 'H', deviceId: 'D'.repeat(20), generation: 1,
      capability: 'shopping.remove', actorUid: 'sam', actorName: 'Sam', intent: { listId: 'l', itemId: 'i' },
    }, new Date('2026-12-06T10:00:00Z'));
    assert.equal(dropNotice([{ entry, code: 'forbidden' }]), "1 change from this tablet couldn't be saved: Sam can no longer remove shopping items here.");
  });

  it('non-food from the Household aisle starts unticked in the put-away dialog (cleared without inventory)', () => {
    assert.equal(startsOnShelf({ category: 'Household' }), false);
    assert.equal(startsOnShelf({ category: ' household ' }), false);
    assert.equal(startsOnShelf({ category: 'Dairy' }), true);
  });

  it('the cart writes only through device actions, with the one-time read of the trips that credited its purchases', () => {
    const cart = readFileSync('src/components/devices/tablet-cart.tsx', 'utf8');
    assert.doesNotMatch(cart, /\b(setDoc|updateDoc|addDoc|deleteDoc|runTransaction|writeBatch|onSnapshot)\b/);
    assert.match(cart, /purchasesAlreadyPutAway\(householdId/);
    for (const capability of ['shopping.untick', 'shopping.putAway', 'shopping.editItem', 'shopping.remove']) {
      assert.match(cart, new RegExp(`runAction\\(\\{\\s*capability: '${capability.replace('.', '\\.')}'`), capability);
    }
    assert.match(cart, /opId: tripId/);
    const view = readFileSync('src/components/devices/tablet-shopping.tsx', 'utf8');
    assert.match(view, /<TabletCart /);
    assert.match(view, /<TabletItemSheet/);
  });
});
