import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ANSWERED_GRACE_MS,
  addBaselineOf,
  withAddBaseline,
  queuedOpsOf,
  isPendingRow,
  opFromQueued,
  opShown,
  overlayItems,
  pendingRowId,
  rendersWhileLeaving,
  reconcileOps,
  undoOpFromQueued,
  type PendingItemOp,
  type TrackedOp,
} from '../../src/lib/shopping/pending-ops';
import { addBatches, entryResults, foldAddEntries, saveTargetOf, typedEntriesOf, undoRequestsOf } from '../../src/lib/shopping/typed-add';
import { parseAddEntries, parseAddEntriesIndexed } from '../../src/lib/shopping/add-entries';
import { itemIntentOf, retryAfterTargetChanged, settledOf } from '../../src/lib/shopping/item-intents';
import { readFileSync } from 'node:fs';
import { parseItemUndos } from '../../src/lib/dashboard/quick-add-undo';
import { createScannerIntent, SCANNER_UNDO_OF, isShoppingAddKind } from '../../src/lib/scanner/personal-queue';
import { waitingScanNames } from '../../src/lib/scanner/waiting';
import { lateAnswerNotice, lateAddsToCategorize } from '../../src/lib/scanner/late-notices';
import type { ShoppingListItem } from '../../src/lib/types';

// EH-23: the Shopping page's own writes on a phone go through the personal queue to the
// server; the pending overlay shows them at once and honestly (`pendingSync`) until the live
// listener has the server's write.

const LIST = 'groceries';
const NOW = new Date('2026-12-01T12:00:00Z');
const item = (id: string, fields: Partial<ShoppingListItem> = {}): ShoppingListItem => ({
  id, name: id[0].toUpperCase() + id.slice(1), nameKey: id, quantity: 1, category: 'Dairy', createdAt: NOW, status: 'needed', ...fields,
});
const tracked = (op: PendingItemOp, phase: TrackedOp['phase'] = 'queued', answeredAt?: number): TrackedOp => ({ op, phase, ...(answeredAt !== undefined ? { answeredAt } : {}) });
const OP = '6f9619ff-8b86-4d01-b42d-00cf4fc964ff';
const OP2 = '7a9619ff-8b86-4d01-b42d-00cf4fc964ff';

describe('the pending overlay', () => {
  test('a tick shows in the cart at once, marked pending, with its opId as the purchase; once the listener has it, the live item shows', () => {
    const live = [item('milk'), item('eggs')];
    const ops = [tracked({ kind: 'tick', key: OP, listId: LIST, itemId: 'milk', uid: 'sam' }, 'storing')];
    const shown = overlayItems(live, ops, LIST, NOW);
    const milk = shown.find((entry) => entry.id === 'milk')!;
    assert.deepEqual([milk.status, milk.purchaseOpId, milk.purchasedByUid, milk.pendingSync], ['purchased', OP, 'sam', true]);
    assert.equal(shown.find((entry) => entry.id === 'eggs')!.pendingSync, undefined);
    const applied = [item('milk', { status: 'purchased', purchaseOpId: OP, purchasedByUid: 'sam' }), item('eggs')];
    assert.equal(opShown(ops[0].op, applied), true);
    assert.equal(overlayItems(applied, ops, LIST, NOW).find((entry) => entry.id === 'milk')!.pendingSync, undefined, 'never applied twice');
  });

  test('ops of another list are left out, and an item gone meanwhile is never brought back', () => {
    const ops = [tracked({ kind: 'tick', key: OP, listId: 'other', itemId: 'milk', uid: 'sam' })];
    assert.equal(overlayItems([item('milk')], ops, LIST, NOW)[0].status, 'needed');
    const gone = [tracked({ kind: 'edit', key: OP, listId: LIST, itemId: 'milk', status: 'needed', changes: { quantity: 3 } })];
    assert.deepEqual(overlayItems([item('eggs')], gone, LIST, NOW).map((entry) => entry.id), ['eggs']);
  });

  test('Not bought, an edit and a remove show at once; each is done once the listener shows it', () => {
    const bought = item('milk', { status: 'purchased', purchaseOpId: 'p1', purchasedByUid: 'sam' });
    const untick: PendingItemOp = { kind: 'untick', key: OP, listId: LIST, itemId: 'milk' };
    assert.equal(overlayItems([bought], [tracked(untick)], LIST, NOW)[0].status, 'needed');
    assert.equal(opShown(untick, [item('milk')]), true);

    const edit: PendingItemOp = { kind: 'edit', key: OP, listId: LIST, itemId: 'milk', status: 'needed', changes: { name: '  oat milk ', quantity: 3, category: 'Drinks' } };
    const edited = overlayItems([item('milk')], [tracked(edit)], LIST, NOW)[0];
    assert.deepEqual([edited.name, edited.quantity, edited.category, edited.categorySource, edited.pendingSync], ['Oat milk', 3, 'Drinks', 'manual', true]);
    assert.equal(opShown(edit, [item('milk', { name: 'Oat milk', quantity: 3, category: 'drinks' })]), true);
    assert.equal(opShown(edit, [item('milk', { name: 'Oat milk', quantity: 2, category: 'Drinks' })]), false);
    assert.equal(opShown(edit, [item('milk', { status: 'purchased' })]), true, 'bought meanwhile: the server does not apply it');

    const remove: PendingItemOp = { kind: 'remove', key: OP, listId: LIST, itemId: 'milk' };
    assert.deepEqual(overlayItems([item('milk'), item('eggs')], [tracked(remove)], LIST, NOW).map((entry) => entry.id), ['eggs']);
    assert.equal(opShown(remove, [item('eggs')]), true);
  });

  test('an Undo of a tick puts the item back only while it is still that tick\'s purchase; an undone remove brings the item back pending', () => {
    const undo: PendingItemOp = { kind: 'undoTick', key: `undo:${OP}`, listId: LIST, itemId: 'milk', opId: OP };
    const mine = item('milk', { status: 'purchased', purchaseOpId: OP });
    assert.deepEqual([overlayItems([mine], [tracked(undo)], LIST, NOW)[0].status, overlayItems([mine], [tracked(undo)], LIST, NOW)[0].undoOpId], ['needed', OP]);
    const theirs = item('milk', { status: 'purchased', purchaseOpId: 'theirs' });
    assert.equal(opShown(undo, [theirs]), true);
    assert.equal(overlayItems([theirs], [tracked(undo)], LIST, NOW)[0].status, 'purchased', 'someone else\'s purchase stays');

    const restore: PendingItemOp = { kind: 'undoRemove', key: `undo:${OP}`, listId: LIST, itemId: 'milk', opId: OP, item: item('milk') };
    const back = overlayItems([], [tracked(restore)], LIST, NOW);
    assert.deepEqual([back.length, back[0].pendingSync], [1, true]);
    assert.equal(opShown(restore, [item('milk')]), true);
  });

  test('an operation and its Undo both pending cancel out; an Undo of an applied operation shows on its own', () => {
    const tick: PendingItemOp = { kind: 'tick', key: OP, listId: LIST, itemId: 'milk', uid: 'sam' };
    const undoTick: PendingItemOp = { kind: 'undoTick', key: `undo:${OP}`, listId: LIST, itemId: 'milk', opId: OP };
    const both = overlayItems([item('milk')], [tracked(tick), tracked(undoTick)], LIST, NOW)[0];
    assert.deepEqual([both.status, both.pendingSync], ['needed', undefined]);
    const ticked = item('milk', { status: 'purchased', purchaseOpId: OP });
    assert.equal(overlayItems([ticked], [tracked(tick), tracked(undoTick)], LIST, NOW)[0].status, 'needed');
    assert.equal(opShown(undoTick, [item('milk', { undoOpId: OP })]), true);

    const remove: PendingItemOp = { kind: 'remove', key: OP2, listId: LIST, itemId: 'eggs' };
    const undoRemove: PendingItemOp = { kind: 'undoRemove', key: `undo:${OP2}`, listId: LIST, itemId: 'eggs', opId: OP2, item: item('eggs') };
    assert.deepEqual(overlayItems([item('eggs')], [tracked(remove), tracked(undoRemove)], LIST, NOW).map((entry) => [entry.id, entry.pendingSync]), [['eggs', undefined]]);
    assert.deepEqual(overlayItems([], [tracked(remove), tracked(undoRemove)], LIST, NOW).map((entry) => [entry.id, entry.pendingSync]), [['eggs', true]]);
  });

  test('a typed add: a new pending row that cannot be ticked yet, or a raised quantity on the needed item of that name; never added twice', () => {
    const add: PendingItemOp = { kind: 'add', key: OP, listId: LIST, uid: 'sam', entries: [{ name: 'bread', quantity: 2, category: 'Bakery' }, { name: 'Milk', quantity: 1, category: 'Dairy' }] };
    const live = [item('milk', { quantity: 2 })];
    const shown = overlayItems(live, [tracked(add, 'storing')], LIST, NOW);
    const bread = shown.find((entry) => entry.id === pendingRowId(OP, 0))!;
    assert.deepEqual([bread.name, bread.quantity, bread.category, bread.status, bread.pendingSync, bread.addedByUid, isPendingRow(bread)], ['Bread', 2, 'Bakery', 'needed', true, 'sam', true]);
    assert.equal(shown.find((entry) => entry.id === 'milk')!.quantity, 3);
    assert.equal(shown.length, 2);
    // Answered: once the listener shows the created item and the raised quantity, the overlay stops.
    const answered: PendingItemOp = { ...add, created: ['bread-1'], raised: [{ itemId: 'milk', after: 3 }] };
    const after = [item('milk', { quantity: 3 }), item('bread-1', { name: 'Bread', quantity: 2 })];
    assert.equal(opShown(answered, after), true);
    assert.deepEqual(overlayItems(after, [tracked(answered, 'answered', 0)], LIST, NOW).map((entry) => [entry.id, entry.quantity]), [['milk', 3], ['bread-1', 2]]);
    assert.equal(opShown(answered, [item('milk', { quantity: 2 }), item('bread-1')]), false, 'the raise has not arrived yet');
  });

  test('an add\'s choices: "Add as a new item" never merges; a chosen item is raised even under another name', () => {
    const live = [item('milk'), item('oat', { name: 'Oat drink' })];
    const forced: PendingItemOp = { kind: 'add', key: OP, listId: LIST, uid: 'sam', entries: [{ name: 'Milk', quantity: 1, category: 'Dairy', forceNew: true }] };
    assert.equal(overlayItems(live, [tracked(forced)], LIST, NOW).length, 3);
    const chosen: PendingItemOp = { kind: 'add', key: OP, listId: LIST, uid: 'sam', entries: [{ name: 'oat milk', quantity: 2, category: 'Dairy', mergeInto: 'oat' }] };
    assert.equal(overlayItems(live, [tracked(chosen)], LIST, NOW).find((entry) => entry.id === 'oat')!.quantity, 3);
  });
});

describe('the pending ops after a queue read', () => {
  const tick: PendingItemOp = { kind: 'tick', key: OP, listId: LIST, itemId: 'milk', uid: 'sam' };

  test('an op made here is kept while it is stored; one in the queue is waiting; one that left the queue is answered and leaves after the grace', () => {
    assert.deepEqual(reconcileOps([tracked(tick, 'storing')], [], 1_000), [tracked(tick, 'storing')]);
    assert.deepEqual(reconcileOps([tracked(tick, 'storing')], [tick], 1_000), [tracked(tick, 'queued')]);
    const left = reconcileOps([tracked(tick, 'queued')], [], 1_000);
    assert.deepEqual(left, [tracked(tick, 'answered', 1_000)]);
    assert.deepEqual(reconcileOps(left, [], 1_000 + ANSWERED_GRACE_MS - 1), left);
    assert.deepEqual(reconcileOps(left, [], 1_000 + ANSWERED_GRACE_MS), [], 'a refusal told by the outbox: the row comes back');
  });

  test('an answered op leaves as soon as the listener shows it', () => {
    const live = { listId: LIST, items: [item('milk', { status: 'purchased', purchaseOpId: OP })] };
    assert.deepEqual(reconcileOps([tracked(tick, 'answered', 1_000)], [], 1_500, live), []);
    assert.deepEqual(reconcileOps([tracked(tick, 'answered', 1_000)], [], 1_500, { listId: LIST, items: [item('milk')] }), [tracked(tick, 'answered', 1_000)]);
  });

  test('after a reload the queue alone rebuilds them (another tab\'s too)', () => {
    assert.deepEqual(reconcileOps([], [tick], 0), [tracked(tick, 'queued')]);
  });
});

describe('queued entries as overlay ops', () => {
  const at = new Date('2026-12-01T12:00:00Z');
  const entry = (capability: Parameters<typeof createScannerIntent>[0]['capability'], intent: Record<string, unknown>, kind: 'action' | 'undo' = 'action', opId = OP) =>
    createScannerIntent({ opId, kind, uid: 'sam', householdId: 'h', capability, intent }, at);

  test('each Shopping kind has its op; a scan or a pantry change has none', () => {
    assert.deepEqual(opFromQueued(entry('shopping.tick', { listId: LIST, itemId: 'milk' })), { kind: 'tick', key: OP, listId: LIST, itemId: 'milk', uid: 'sam' });
    assert.deepEqual(opFromQueued(entry('shopping.untick', { listId: LIST, itemId: 'milk' })), { kind: 'untick', key: OP, listId: LIST, itemId: 'milk' });
    assert.deepEqual(opFromQueued(entry('shopping.remove', { listId: LIST, itemId: 'milk' })), { kind: 'remove', key: OP, listId: LIST, itemId: 'milk' });
    assert.deepEqual(opFromQueued(entry('shopping.editItem', { listId: LIST, itemId: 'milk', quantity: 4 })), { kind: 'edit', key: OP, listId: LIST, itemId: 'milk', status: 'needed', changes: { quantity: 4 } });
    assert.deepEqual(opFromQueued(entry('list.add', { listId: LIST, entries: [{ name: 'Bread', quantity: 1, forceNew: true }], categorize: 'later' }), () => 'Bakery'),
      { kind: 'add', key: OP, listId: LIST, uid: 'sam', entries: [{ name: 'Bread', quantity: 1, category: 'Bakery', forceNew: true }] });
    assert.equal(opFromQueued(entry('shopping.add', { listId: LIST, entries: [{ name: 'Bread', quantity: 1 }] })), null, 'a scan add shows on the waiting line instead');
    assert.equal(opFromQueued(entry('pantry.useUp', { barcode: '1', name: 'Beans' })), null);
  });

  test('a queued Undo of a tick takes its item from the tick', () => {
    const tickEntry = entry('shopping.tick', { listId: LIST, itemId: 'milk' });
    const undo = entry('shopping.tick.undo', {}, 'undo');
    assert.deepEqual(undoOpFromQueued(undo, opFromQueued(tickEntry)!), { kind: 'undoTick', key: `undo:${OP}`, listId: LIST, itemId: 'milk', opId: OP });
    assert.equal(undoOpFromQueued(undo, undefined), null);
    const removeEntry = entry('shopping.remove', { listId: LIST, itemId: 'eggs' }, 'action', OP2);
    assert.deepEqual(undoOpFromQueued(entry('shopping.remove.undo', {}, 'undo', OP2), opFromQueued(removeEntry)!), { kind: 'undoRemove', key: `undo:${OP2}`, listId: LIST, itemId: 'eggs', opId: OP2 });
  });

  test('the queue knows the new kinds: a typed add is a shopping add with its Undo, and is not on the scans\' waiting line', () => {
    assert.equal(SCANNER_UNDO_OF['list.add'], 'shopping.add.undo');
    assert.equal(SCANNER_UNDO_OF['shopping.tick'], 'shopping.tick.undo');
    assert.equal(SCANNER_UNDO_OF['shopping.remove'], 'shopping.remove.undo');
    assert.equal(SCANNER_UNDO_OF['shopping.untick'], undefined, 'Not bought has no Undo on a phone');
    assert.equal(isShoppingAddKind('list.add'), true);
    const typed = entry('list.add', { listId: LIST, entries: [{ name: 'Bread', quantity: 1 }] });
    const scanned = entry('shopping.add', { listId: LIST, entries: [{ name: 'Beans', quantity: 2 }] }, 'action', OP2);
    assert.deepEqual(waitingScanNames([typed, scanned], LIST), ['Beans ×2']);
  });

  test('late answers: a tick someone else made first, a tick of a removed item, an edit of an item bought meanwhile; a late typed add is categorised', () => {
    assert.equal(lateAnswerNotice({ capability: 'shopping.tick', intent: {} }, { status: 'already', name: 'Milk', byName: 'Max' }), 'Milk was already bought by Max.');
    assert.match(lateAnswerNotice({ capability: 'shopping.tick', intent: {} }, { status: 'gone' })!, /was not applied/);
    assert.equal(lateAnswerNotice({ capability: 'shopping.tick', intent: {} }, { status: 'ticked', name: 'Milk' }), null);
    assert.match(lateAnswerNotice({ capability: 'shopping.editItem', intent: {} }, { status: 'gone' })!, /bought or removed/);
    assert.match(lateAnswerNotice({ capability: 'list.add', intent: { entries: [{ name: 'Bread' }] } }, { status: 'gone' })!, /^Bread was not added/);
    const typed = entry('list.add', { listId: LIST, entries: [{ name: 'Quinoa', quantity: 1 }] });
    const late = lateAddsToCategorize(new Map([[OP, { entry: typed, outcome: 'delete', result: { ok: true, data: { status: 'added', listId: LIST, items: [{ itemId: 'q1', name: 'Quinoa', created: true, pendingCategory: true }] } } }]]), new Set());
    assert.deepEqual(late, [{ uid: 'sam', householdId: 'h', listId: LIST, items: [{ itemId: 'q1', name: 'Quinoa' }] }]);
  });
});

describe('a typed add as the server takes and answers it', () => {
  test('a confirmed item is mergeInto with its alias, "Add as a new item" is forceNew, the automatic merge sends neither', () => {
    assert.deepEqual(typedEntriesOf([
      { name: 'Oat milk', quantity: 2, mergeTargetId: 'oat' },
      { name: 'Milk', quantity: 1, mergeTargetId: null },
      { name: 'Eggs', quantity: 12, size: 1, sizeUnit: 'dozen' },
    ]), [
      { name: 'Oat milk', quantity: 2, mergeInto: 'oat', rememberAlias: true },
      { name: 'Milk', quantity: 1, forceNew: true },
      { name: 'Eggs', quantity: 12, size: 1, sizeUnit: 'dozen' },
    ]);
  });

  test('each entry finds where it went: its created item, the chosen item, or the raised item of its name', () => {
    const results = entryResults(
      [{ name: 'Bread', quantity: 1 }, { name: 'milk', quantity: 1 }, { name: 'Oat milk', quantity: 1, mergeTargetId: 'oat' }],
      [
        { itemId: 'b1', name: 'Bread', quantity: 1, created: true, category: 'Bakery' },
        { itemId: 'oat', name: 'Oat drink', quantity: 1, created: false, before: 1, after: 2 },
        { itemId: 'm1', name: 'Milk', quantity: 1, created: false, before: 1, after: 2 },
      ],
    );
    assert.deepEqual(results.map((result) => result?.itemId), ['b1', 'm1', 'oat']);
  });
});

describe('an add shown by the listener without its answer (baseline)', () => {
  const base = [item('milk', { quantity: 1 }), item('eggs', { quantity: 2 })];
  const add = (fields: Partial<Extract<PendingItemOp, { kind: 'add' }>> = {}): Extract<PendingItemOp, { kind: 'add' }> => ({
    kind: 'add', key: OP, listId: LIST, uid: 'sam', entries: [{ name: 'Milk', quantity: 2, category: 'Dairy' }, { name: 'Bread', quantity: 1, category: 'Bakery' }],
    baseline: addBaselineOf(base), ...fields,
  });

  test('a queued add that synced later (answered with no created items) is not laid over the server\'s items again', () => {
    const synced = [item('milk', { quantity: 3 }), item('eggs', { quantity: 2 }), item('srv-bread', { name: 'Bread', nameKey: 'bread' })];
    const ops = [tracked(add(), 'answered', NOW.getTime())];
    assert.equal(opShown(ops[0].op, synced), true);
    const shown = overlayItems(synced, ops, LIST, NOW);
    assert.deepEqual(shown.map((entry) => [entry.id, entry.quantity, entry.pendingSync]), [['milk', 3, undefined], ['eggs', 2, undefined], ['srv-bread', 1, undefined]]);
    // Before it syncs: shown once, as pending.
    const before = overlayItems(base, ops, LIST, NOW);
    assert.equal(before.find((entry) => entry.id === 'milk')!.quantity, 3);
    assert.equal(before.filter((entry) => entry.name === 'Bread').length, 1);
  });

  test('a listener snapshot that arrives before the action\'s answer shows it once, never doubled', () => {
    const snapshot = [item('milk', { quantity: 3 }), item('eggs', { quantity: 2 }), item('srv-bread', { name: 'Bread', nameKey: 'bread' })];
    const shown = overlayItems(snapshot, [tracked(add(), 'storing')], LIST, NOW);
    assert.equal(shown.find((entry) => entry.id === 'milk')!.quantity, 3);
    assert.equal(shown.filter((entry) => entry.name === 'Bread').length, 1);
  });

  test('half applied (only the new item so far) is still pending; a merge target bought meanwhile counts as done', () => {
    const half = [item('milk', { quantity: 1 }), item('eggs', { quantity: 2 }), item('srv-bread', { name: 'Bread', nameKey: 'bread' })];
    assert.equal(opShown(add(), half), false);
    const bought = [item('milk', { status: 'purchased' }), item('eggs', { quantity: 2 }), item('srv-bread', { name: 'Bread', nameKey: 'bread' }), item('srv-milk', { name: 'Milk', nameKey: 'milk', quantity: 2 })];
    assert.equal(opShown(add(), bought), true);
    // A chosen target (mergeInto) and "Add as a new item".
    assert.equal(opShown(add({ entries: [{ name: 'Oat drink', quantity: 1, category: 'Dairy', mergeInto: 'eggs' }] }), [item('milk'), item('eggs', { quantity: 3 })]), true);
    assert.equal(opShown(add({ entries: [{ name: 'Milk', quantity: 1, category: 'Dairy', forceNew: true }] }), [item('milk', { quantity: 2 }), item('eggs', { quantity: 2 })]), false);
  });
});

describe('an edit keeps the state it was made in', () => {
  test('an edit made in the cart applies to the purchased item; it is shown once the item leaves that state', () => {
    const live = [item('milk', { status: 'purchased', purchaseOpId: OP2 })];
    const op: PendingItemOp = { kind: 'edit', key: OP, listId: LIST, itemId: 'milk', status: 'purchased', changes: { quantity: 4 } };
    assert.equal(overlayItems(live, [tracked(op)], LIST, NOW)[0].quantity, 4);
    assert.equal(opShown(op, [item('milk')]), true);
    assert.equal(opFromQueued({ opId: OP, serverOpId: OP, kind: 'action', uid: 'sam', capability: 'shopping.editItem', intent: { listId: LIST, itemId: 'milk', status: 'purchased', quantity: 4 } })?.kind, 'edit');
  });
});

describe('an add rebuilt from the queue takes its baseline only from a loaded list', () => {
  test('while the list is loading (no items yet) it gets none and is not shown by an existing item of its name', () => {
    const op: PendingItemOp = { kind: 'add', key: OP, listId: LIST, uid: 'sam', entries: [{ name: 'Milk', quantity: 1, category: 'Dairy' }] };
    const loading = withAddBaseline(op, { listId: LIST, items: [], ready: false });
    assert.equal(loading.kind === 'add' && loading.baseline, undefined);
    const loaded = [item('milk', { quantity: 2 })];
    assert.equal(opShown(loading, loaded), false);
    // Once loaded, the existing Milk is in the baseline: the add shows as a raised quantity until the server raises it.
    const ready = withAddBaseline(loading, { listId: LIST, items: loaded, ready: true });
    assert.equal(opShown(ready, loaded), false);
    assert.equal(overlayItems(loaded, [tracked(ready)], LIST, NOW)[0].quantity, 3);
    assert.equal(opShown(ready, [item('milk', { quantity: 3 })]), true);
    // Another list's items are never its baseline.
    assert.equal(withAddBaseline(op, { listId: 'other', items: loaded, ready: true }), op);
  });
});

describe('Codex review of #358', () => {
  test('an edit sends only the fields it changes; the shown name stays on this device for the late notice', () => {
    const quantityOnly = itemIntentOf({ listId: LIST, itemId: 'milk', name: 'Milk', status: 'needed' }, { quantity: 3 });
    assert.deepEqual(quantityOnly.intent, { listId: LIST, itemId: 'milk', status: 'needed', quantity: 3 });
    assert.deepEqual(quantityOnly.meta, { name: 'Milk' });
    assert.equal(itemIntentOf({ listId: LIST, itemId: 'milk', name: 'Milk' }, { name: 'Oat milk' }).intent.name, 'Oat milk');
    assert.deepEqual(itemIntentOf({ listId: LIST, itemId: 'milk', name: 'Milk' }).intent, { listId: LIST, itemId: 'milk' });
    assert.equal(lateAnswerNotice({ capability: 'shopping.editItem', intent: quantityOnly.intent, meta: quantityOnly.meta }, { status: 'gone' }), 'Your edit of Milk was not saved: it was bought or removed before it synced.');
    // Rebuilt from the queue: a quantity edit is not a rename.
    const op = opFromQueued({ opId: OP, serverOpId: OP, kind: 'action', uid: 'sam', capability: 'shopping.editItem', intent: quantityOnly.intent, meta: quantityOnly.meta });
    assert.deepEqual(op?.kind === 'edit' && op.changes, { quantity: 3 });
  });

  test('later changes to the same item are never skipped because the old snapshot matches them', () => {
    const live = [item('milk', { quantity: 1 })];
    const edits = [
      tracked({ kind: 'edit', key: OP, listId: LIST, itemId: 'milk', status: 'needed', changes: { quantity: 2 } }),
      tracked({ kind: 'edit', key: OP2, listId: LIST, itemId: 'milk', status: 'needed', changes: { quantity: 1 } }),
    ];
    assert.equal(overlayItems(live, edits, LIST, NOW)[0].quantity, 1);
    const bought = [item('eggs', { status: 'purchased', purchaseOpId: 'old', purchasedByUid: 'max' })];
    const notBoughtThenTick = [
      tracked({ kind: 'untick', key: OP, listId: LIST, itemId: 'eggs' }),
      tracked({ kind: 'tick', key: OP2, listId: LIST, itemId: 'eggs', uid: 'sam' }),
    ];
    const eggs = overlayItems(bought, notBoughtThenTick, LIST, NOW)[0];
    assert.deepEqual([eggs.status, eggs.purchaseOpId], ['purchased', OP2]);
    // Both answered, the listener still at the first: the later one is kept while the earlier is.
    const answered = edits.map((t) => ({ ...t, phase: 'answered' as const, answeredAt: NOW.getTime() }));
    const kept = reconcileOps(answered, [], NOW.getTime() + 100, { listId: LIST, items: live });
    assert.deepEqual(kept.map((t) => t.op.key), [OP, OP2]);
    assert.equal(overlayItems(live, kept, LIST, NOW)[0].quantity, 1);
  });

  test('a pending row has its own marker: a saved item whose id begins with "pending-" is an ordinary row', () => {
    assert.equal(isPendingRow(item('pending-order-x1y2', { name: 'Pending order' })), false);
    const shown = overlayItems([], [tracked({ kind: 'add', key: OP, listId: LIST, uid: 'sam', entries: [{ name: 'Tea', quantity: 1, category: 'Drinks' }] })], LIST, NOW);
    assert.equal(isPendingRow(shown[0]), true);
  });

  test('after target_changed only the changed choices are cleared; the others and "Add as a new item" stay', () => {
    const entries = [
      { name: 'Oat milk', quantity: 1, mergeTargetId: 'oat-drink' },
      { name: 'Eggs', quantity: 1, mergeTargetId: 'eggs-bought' },
      { name: 'Milk', quantity: 1, mergeTargetId: null },
    ];
    assert.deepEqual(retryAfterTargetChanged(entries, ['eggs-bought']).map((e) => e.mergeTargetId), ['oat-drink', undefined, null]);
  });

  test('an answer held only by this page that did nothing (list deleted, item bought) settles as failed', async () => {
    const added = (data: { status: string }) => data.status === 'added';
    const queued = (late: unknown) => ({ state: 'queued' as const, opId: OP, durable: false, final: Promise.resolve(late as never) });
    assert.equal(await settledOf(queued({ state: 'saved', opId: OP, data: { status: 'gone' } }), added), 'failed');
    assert.equal(await settledOf(queued({ state: 'saved', opId: OP, data: { status: 'added' } }), added), 'saved');
    assert.equal(await settledOf(queued({ state: 'refused', opId: OP, code: 'forbidden' }), added), 'failed');
    assert.equal(await settledOf({ state: 'saved', opId: OP, data: { status: 'gone' } }, added), 'failed');
  });

  test('an Undo whose operation is gone from the queue is rebuilt from what it kept on this device', () => {
    const tickUndo = { opId: `undo:${OP}`, serverOpId: OP, kind: 'undo' as const, uid: 'sam', capability: 'shopping.tick.undo', intent: {}, meta: { listId: LIST, itemId: 'milk' } };
    assert.deepEqual(undoOpFromQueued(tickUndo, undefined), { kind: 'undoTick', key: `undo:${OP}`, listId: LIST, itemId: 'milk', opId: OP });
    const removed = item('milk', { quantity: 2 });
    const removeUndo = { ...tickUndo, capability: 'shopping.remove.undo', meta: { listId: LIST, itemId: 'milk', item: removed } };
    const op = undoOpFromQueued(removeUndo, undefined);
    assert.equal(op?.kind === 'undoRemove' && op.item?.quantity, 2);
    // The cached item shows as needed again (tick Undo), the removed one back (remove Undo).
    const shown = overlayItems([item('milk', { status: 'purchased', purchaseOpId: OP })], [tracked(undoOpFromQueued(tickUndo, undefined)!)], LIST, NOW);
    assert.equal(shown[0].status, 'needed');
    assert.equal(overlayItems([], [tracked(op!)], LIST, NOW)[0].quantity, 2);
    assert.equal(undoOpFromQueued({ ...tickUndo, meta: undefined }, undefined), null);
  });

  test('a queued tick settles when a sync on this page answers it: the dashboard row can tick again, the trip can finish', () => {
    const root = new URL('../../', import.meta.url);
    const client = readFileSync(new URL('src/lib/scanner/scanner-client.ts', root), 'utf8');
    assert.match(client, /later\?: Promise<ScannerAnswer<T>>/);
    assert.match(client, /watchers\.get\(key\)/);
    const dashboard = readFileSync(new URL('src/components/dashboard/shopping-tick.tsx', root), 'utf8');
    assert.match(dashboard, /answer\.later\?\.then\(\(late\) => \{\s*if \(late\.state === 'refused'\) \{[\s\S]*?set\(key, 'failed'\)/);
    const page = readFileSync(new URL('src/components/shopping-list-client.tsx', root), 'utf8');
    assert.match(page, /answer\.later\?\.then\(\(late\) => \{[\s\S]*?void checkTripComplete\(householdId, list\.id\)/);
  });
});

describe('Codex review of #358 (second round)', () => {
  test('two adds made against the same baseline: one raise on the listener shows the first only', () => {
    const base = [item('milk', { quantity: 1 })];
    const add = (key: string): PendingItemOp => ({ kind: 'add', key, listId: LIST, uid: 'sam', entries: [{ name: 'Milk', quantity: 1, category: 'Dairy' }], baseline: addBaselineOf(base) });
    const ops = [tracked(add(OP)), tracked(add(OP2))];
    const half = [item('milk', { quantity: 2 })];
    const shown = overlayItems(half, ops, LIST, NOW)[0];
    assert.deepEqual([shown.quantity, shown.pendingSync], [3, true]);
    assert.equal(overlayItems([item('milk', { quantity: 3 })], ops, LIST, NOW)[0].pendingSync, undefined);
    // Two new rows of one name: one on the listener leaves the second pending.
    const newAdd = (key: string): PendingItemOp => ({ kind: 'add', key, listId: LIST, uid: 'sam', entries: [{ name: 'Tea', quantity: 1, category: 'Drinks', forceNew: true }], baseline: addBaselineOf(base) });
    const teas = overlayItems([...base, item('tea-1', { name: 'Tea', nameKey: 'tea' })], [tracked(newAdd(OP)), tracked(newAdd(OP2))], LIST, NOW).filter((entry) => entry.name === 'Tea');
    assert.equal(teas.length, 2);
    // Answered while both still kept: the second is not dropped as shown by the first's raise.
    const answered = ops.map((t) => ({ ...t, phase: 'answered' as const, answeredAt: NOW.getTime() }));
    assert.deepEqual(reconcileOps(answered, [], NOW.getTime() + 100, { listId: LIST, items: half }).map((t) => t.op.key), [OP2]);
    // The first answered and gone, the second still queued: it still shows on top of the raise.
    const rest = reconcileOps([{ ...answered[0] }, tracked(add(OP2))], [add(OP2)], NOW.getTime() + 100, { listId: LIST, items: half });
    assert.deepEqual(rest.map((t) => t.op.key), [OP2]);
    assert.equal(overlayItems(half, rest, LIST, NOW)[0].quantity, 3);
    assert.equal(overlayItems([item('milk', { quantity: 3 })], rest, LIST, NOW)[0].pendingSync, undefined);
  });

  test('a baseline taken by a later queue read is kept on the tracked add', () => {
    const op: PendingItemOp = { kind: 'add', key: OP, listId: LIST, uid: 'sam', entries: [{ name: 'Milk', quantity: 1, category: 'Dairy' }] };
    const withBase = withAddBaseline(op, { listId: LIST, items: [item('milk')], ready: true });
    const next = reconcileOps([tracked(op)], [withBase], NOW.getTime());
    assert.deepEqual(next[0].op.kind === 'add' && next[0].op.baseline, [{ id: 'milk', quantity: 1 }]);
  });

  test('the queue is rebuilt in its own order: an edit after a remove Undo stays after it', () => {
    const removed = item('milk', { quantity: 1 });
    const entries = [
      { opId: `undo:${OP}`, serverOpId: OP, kind: 'undo' as const, uid: 'sam', capability: 'shopping.remove.undo', intent: {}, meta: { listId: LIST, itemId: 'milk', item: removed } },
      { opId: OP2, serverOpId: OP2, kind: 'action' as const, uid: 'sam', capability: 'shopping.editItem', intent: { listId: LIST, itemId: 'milk', status: 'needed', quantity: 3 } },
    ];
    const ops = queuedOpsOf(entries, []);
    assert.deepEqual(ops.map((op) => op.kind), ['undoRemove', 'edit']);
    assert.equal(overlayItems([], ops.map((op) => tracked(op)), LIST, NOW)[0].quantity, 3);
  });

  test('a queued last tick refused later closes the receipt it opened, as an immediate refusal does', () => {
    const page = readFileSync(new URL('../../src/components/shopping-list-client.tsx', import.meta.url), 'utf8');
    assert.match(page, /answer\.later\?\.then\(\(late\) => \{\s*if \(late\.state === 'refused'\) \{[\s\S]*?failToggle\(late\.code\)/);
  });
});

// EH-23: the command palette's quick add and the share target add through the same server add
// as the Shopping page, and the palette keeps its own Undo (QA-9) from the server's answer.
describe('the command palette and the share target add through the server', () => {
  test('where an entry went, as the palette\'s Undo takes it: a created item, or a merge with the version the add read', () => {
    assert.deepEqual(saveTargetOf({ itemId: 'oat-milk-x1', name: 'Oat milk', quantity: 1, created: true, category: 'Dairy' }), { itemId: 'oat-milk-x1', merged: false, quantity: 1 });
    assert.deepEqual(saveTargetOf({ itemId: 'milk', name: 'Milk', quantity: 2, created: false, before: 1, after: 3, mergeStamp: '1763542800.123000000||t1' }),
      { itemId: 'milk', merged: true, editStamp: '1763542800.123000000||t1', quantity: 2 });
    // An item that was never edited, restored or ticked has no stamp: the Undo compares null.
    assert.deepEqual(saveTargetOf({ itemId: 'milk', name: 'Milk', quantity: 1, created: false, before: 1, after: 2 }), { itemId: 'milk', merged: true, editStamp: null, quantity: 1 });
    assert.equal(saveTargetOf(null), null);
  });

  test('neither writes items with the client SDK any more: both send one list.add through the personal queue', () => {
    const root = new URL('../../', import.meta.url);
    const palette = readFileSync(new URL('src/components/command/quick-add-actions.ts', root), 'utf8');
    const share = readFileSync(new URL('src/components/share-target-client.tsx', root), 'utf8');
    for (const [name, source] of [['palette', palette], ['share target', share]] as const) {
      assert.doesNotMatch(source, /addItemsToList|mergeIntoNeededItem|buildShoppingListItem/, `${name} still writes items itself`);
      assert.match(source, /await addEntriesThroughServer\(\{[\s\S]*?session: \{ uid, householdId \}[\s\S]*?opId: crypto\.randomUUID\(\)/, `${name} does not add through the server`);
    }
    // The share target always creates, with its saved link.
    assert.match(share, /entries: \[\{ name: trimmedName, quantity: shareQuantity\(quantity\), mergeTargetId: null \}\]/);
    assert.match(share, /sourceUrl: saveLink \? shared\.url : undefined/);
    // The palette's own Undo (QA-9) is fed by the server's answer, a merge with its version.
    assert.match(palette, /editStamp: entry\.editStamp \?\? null/);
    const ops = readFileSync(new URL('src/lib/shopping/personal-item-ops.ts', root), 'utf8');
    assert.match(ops, /editStamp: result\.mergeStamp \?\? null/);
    assert.match(ops, /saveTarget: late\.then\(\(results\) => saveTargetOf\(results\?\.\[index\] \?\? null\)\)/);
  });
});

// Codex review of #363: the palette's preview can hold the same name twice (Split "Mac and
// cheese" beside "Cheese") and more than the server's 20 entries (Split has no limit).
describe('Codex review of #363: the palette submission as the server takes it', () => {
  test('entries of one name fold only within one package size (QA3-4 review)', () => {
    const { folded, groupOf } = foldAddEntries([
      { name: 'Chicken', quantity: 1, size: 2, sizeUnit: 'lb' }, { name: 'chicken', quantity: 1, size: 3, sizeUnit: 'lb' },
      { name: 'Chicken', quantity: 2, size: 2, sizeUnit: 'LB' }, { name: 'Chicken', quantity: 1 },
    ]);
    assert.deepEqual(folded.map((entry) => [entry.quantity, entry.size ?? null]), [[3, 2], [1, 3], [1, null]]);
    assert.deepEqual(groupOf, [0, 1, 0, 2]);
  });

  test('entries of one name are folded as the server folds them, so the Undo takes back the whole quantity', () => {
    const entries = [{ name: 'Mac', quantity: 1 }, { name: 'Cheese', quantity: 1 }, { name: 'cheese', quantity: 1 }, { name: 'Milk', quantity: 1, mergeTargetId: 'whole-milk' }, { name: 'Milk', quantity: 2, mergeTargetId: null }];
    const { folded, groupOf } = foldAddEntries(entries);
    assert.deepEqual(folded.map((entry) => [entry.name, entry.quantity]), [['Mac', 1], ['Cheese', 2], ['Milk', 1], ['Milk', 2]]);
    assert.deepEqual(groupOf, [0, 1, 1, 2, 3]);
    // The server folds nothing further: one entry per folded entry, same quantities.
    const parsed = parseAddEntries(typedEntriesOf(folded));
    assert.deepEqual(parsed?.map((entry) => entry.quantity), [1, 2, 1, 2]);
    // The server's one Cheese item (quantity 2) goes to the folded entry, whose quantity the Undo sends.
    const answer = [
      { itemId: 'mac-1', name: 'Mac', quantity: 1, created: true as const, category: 'Pantry' },
      { itemId: 'cheese-1', name: 'Cheese', quantity: 2, created: true as const, category: 'Dairy' },
      { itemId: 'whole-milk', name: 'Whole milk', quantity: 1, created: false as const, before: 1, after: 2 },
      { itemId: 'milk-1', name: 'Milk', quantity: 2, created: true as const, category: 'Dairy' },
    ];
    const results = entryResults(folded, answer);
    assert.deepEqual(results.map((result) => result?.itemId), ['mac-1', 'cheese-1', 'whole-milk', 'milk-1']);
    assert.equal(folded[1].quantity, results[1]?.quantity);
    // Repeats add up to the server's cap.
    assert.equal(foldAddEntries([{ name: 'Eggs', quantity: 998 }, { name: 'eggs', quantity: 5 }]).folded[0].quantity, 999);
  });

  test('a preview longer than the server\'s 20 entries is sent in batches of 20, in order, none lost', () => {
    const entries = Array.from({ length: 21 }, (_, index) => ({ name: `Item ${index}`, quantity: 1 }));
    const batches = addBatches(entries);
    assert.deepEqual(batches.map((batch) => batch.length), [20, 1]);
    assert.deepEqual(batches.flat(), entries);
    for (const batch of batches) assert.ok(parseAddEntries(typedEntriesOf(batch)), 'each batch is accepted by the server');
    assert.equal(parseAddEntries(typedEntriesOf(entries)), null, 'the whole preview would be refused');
    assert.deepEqual(addBatches([]), []);
  });

  test('the palette folds before it sends, sends one add per batch, and builds its Undo from the folded entries', () => {
    const palette = readFileSync(new URL('../../src/components/command/quick-add-actions.ts', import.meta.url), 'utf8');
    assert.match(palette, /const \{ folded, groupOf \} = foldAddEntries\(items\);[\s\S]*?for \(const \[batchIndex, batch\] of addBatches\(folded\)\.entries\(\)\) \{[\s\S]*?entries: batch,[\s\S]*?opId: crypto\.randomUUID\(\)/);
    assert.match(palette, /const confirmed = foldedOutcomes\.filter/);
    assert.match(palette, /const outcomes = items\.map\(\(_, index\) => foldedOutcomes\[groupOf\[index\]\]\)/);
  });
});

describe('Codex review of #363 (second round): each entry\'s item comes from the server', () => {
  test('the server parses each submitted entry to the entry it became', () => {
    const parsed = parseAddEntriesIndexed([{ name: 'Eggs', quantity: 1 }, { name: 'Milk', quantity: 1, forceNew: true }, { name: 'eggs', quantity: 2 }, { name: 'Bananas', quantity: 1 }]);
    assert.deepEqual(parsed?.entries.map((entry) => [entry.name, entry.quantity]), [['Eggs', 3], ['Milk', 1], ['Bananas', 1]]);
    assert.deepEqual(parsed?.entryOf, [0, 1, 0, 2]);
    assert.equal(parseAddEntriesIndexed([]), null);
  });

  test('an automatic match under another name ("Eggs" raising "Egg") gets its own item, not the first merge', () => {
    const entries = [{ name: 'Eggs', quantity: 1 }, { name: 'Bananas', quantity: 1 }];
    const items = [
      { itemId: 'egg', name: 'Egg', quantity: 1, created: false as const, before: 5, after: 6 },
      { itemId: 'banana', name: 'Banana', quantity: 1, created: false as const, before: 5, after: 6 },
    ];
    assert.deepEqual(entryResults(entries, items, ['egg', 'banana']).map((result) => result?.itemId), ['egg', 'banana']);
    assert.deepEqual(entryResults(entries, items, ['egg', 'banana']).map((result) => saveTargetOf(result)), [
      { itemId: 'egg', merged: true, editStamp: null, quantity: 1 }, { itemId: 'banana', merged: true, editStamp: null, quantity: 1 },
    ]);
    // An older stored answer without them is still matched by name (and a count that does not match is not trusted).
    assert.deepEqual(entryResults(entries, items, ['egg']).map((result) => result?.itemId), ['egg', 'egg']);
    const ops = readFileSync(new URL('../../src/lib/shopping/personal-item-ops.ts', import.meta.url), 'utf8');
    assert.match(ops, /entryResults\(entries, answer\.data\.items, answer\.data\.entryItemIds\)/);
    assert.match(ops, /entryResults\(entries, final\.data\.items, final\.data\.entryItemIds\)/);
  });
});

describe('Codex review of #363 (fourth round): the palette Undo takes back what the add put on', () => {
  test('a merge capped at the quantity ceiling takes back only the increase applied; one that raised nothing offers no Undo', () => {
    const capped = saveTargetOf({ itemId: 'rice', name: 'Rice', quantity: 2, created: false, before: 99_999, after: 100_000 });
    assert.deepEqual(capped, { itemId: 'rice', merged: true, editStamp: null, quantity: 1 });
    const full = saveTargetOf({ itemId: 'salt', name: 'Salt', quantity: 3, created: false, before: 100_000, after: 100_000 });
    assert.equal(full?.quantity, 0);
    assert.deepEqual(undoRequestsOf([{ target: capped, fallback: 2 }, { target: full, fallback: 3 }]), [{ itemId: 'rice', merged: true, quantity: 1, editStamp: null }]);
  });

  test('one request per item, however many entries went into it, for the item\'s whole increase', () => {
    const merged = saveTargetOf({ itemId: 'milk', name: 'Milk', quantity: 3, created: false, before: 1, after: 4, mergeStamp: 's1' });
    const created = saveTargetOf({ itemId: 'tea-1', name: 'Tea', quantity: 2, created: true, category: 'Drinks' });
    assert.deepEqual(undoRequestsOf([{ target: merged, fallback: 1 }, { target: merged, fallback: 2 }, { target: created, fallback: 2 }, { target: null, fallback: 1 }]), [
      { itemId: 'milk', merged: true, quantity: 3, editStamp: 's1' },
      { itemId: 'tea-1', merged: false, quantity: 2 },
    ]);
    // A target without the server's amount falls back to the entry's.
    assert.deepEqual(undoRequestsOf([{ target: { itemId: 'egg', merged: false }, fallback: 4 }]), [{ itemId: 'egg', merged: false, quantity: 4 }]);
  });

  test('the palette builds its immediate and late Undo with undoRequestsOf, never from the asked quantity', () => {
    const palette = readFileSync(new URL('../../src/components/command/quick-add-actions.ts', import.meta.url), 'utf8');
    assert.match(palette, /const undo = undoRequestsOf\(/);
    assert.match(palette, /undo: undoRequestsOf\(late\.flatMap/);
    assert.doesNotMatch(palette, /quantity: entry\.entry\.quantity/);
    assert.doesNotMatch(palette, /quantity: entryOutcome\.entry\.quantity/);
  });
});

describe('Codex review of #363 (fifth round): Undo across batches and above 999', () => {
  test('what separate adds put on one item adds up; within one add an item counts once', () => {
    const first = saveTargetOf({ itemId: 'egg', name: 'Egg', quantity: 1, created: false, before: 5, after: 6 });
    const second = saveTargetOf({ itemId: 'egg', name: 'Egg', quantity: 1, created: false, before: 6, after: 7 });
    assert.deepEqual(undoRequestsOf([{ target: first, fallback: 1, op: 0 }, { target: second, fallback: 1, op: 1 }]), [{ itemId: 'egg', merged: true, quantity: 2, editStamp: null }]);
    assert.deepEqual(undoRequestsOf([{ target: first, fallback: 1, op: 0 }, { target: first, fallback: 1, op: 0 }]), [{ itemId: 'egg', merged: true, quantity: 1, editStamp: null }]);
  });

  test('an item created by one add and raised by a later one: the raise is taken back first, then the creation (which may delete it)', () => {
    const created = saveTargetOf({ itemId: 'tea-1', name: 'Tea', quantity: 1, created: true, category: 'Drinks' });
    const raised = saveTargetOf({ itemId: 'tea-1', name: 'Tea', quantity: 2, created: false, before: 1, after: 3 });
    assert.deepEqual(undoRequestsOf([{ target: created, fallback: 1, op: 0 }, { target: raised, fallback: 2, op: 1 }]), [
      { itemId: 'tea-1', merged: true, quantity: 2, editStamp: null },
      { itemId: 'tea-1', merged: false, quantity: 1 },
    ]);
  });

  test('an increase above 999 is split into requests the Undo action accepts', () => {
    const big = saveTargetOf({ itemId: 'egg', name: 'Egg', quantity: 1998, created: false, before: 5, after: 2003 });
    const requests = undoRequestsOf([{ target: big, fallback: 1998, op: 0 }, { target: saveTargetOf({ itemId: 'rice', name: 'Rice', quantity: 1, created: false, before: 1, after: 2 }), fallback: 1, op: 0 }]);
    assert.deepEqual(requests.map((request) => [request.itemId, request.quantity]), [['egg', 999], ['egg', 999], ['rice', 1]]);
    assert.deepEqual(parseItemUndos(requests)?.length, 3, 'the whole batch is accepted');
    assert.equal(parseItemUndos([{ itemId: 'egg', merged: true, quantity: 1998, editStamp: null }]), null, 'one request of 1998 would be refused');
  });

  test('the palette names the add (batch) each target came from', () => {
    const palette = readFileSync(new URL('../../src/components/command/quick-add-actions.ts', import.meta.url), 'utf8');
    assert.match(palette, /batchOf\.push\(\.\.\.outcomes\.map\(\(\) => batchIndex\)\)/);
    assert.match(palette, /op: batchOf\[foldedOutcomes\.indexOf\(entry\)\]/);
    assert.match(palette, /op: batchOf\[group\]/);
  });
});

describe('queue reads that overlap (CI: a typed add shown twice in trip mode)', () => {
  test('only the latest queue read started is applied, on the Shopping and the Pantry page', () => {
    for (const path of ['src/components/shopping/use-pending-item-ops.ts', 'src/components/shopping/use-pending-pantry-ops.ts']) {
      const source = readFileSync(path, 'utf8');
      const read = source.slice(source.indexOf('const readQueue = useCallback'), source.indexOf('}, [uid, householdId, update]);', source.indexOf('const readQueue = useCallback')));
      // An older read can hold an entry answered since: applied after the answer it would put the op back as waiting.
      assert.match(read, /const seq = \+\+readSeqRef\.current;\s+const entries = await waitingScannerIntents\(\{ uid, householdId \}\);\s+if \(seq !== readSeqRef\.current\) return;/, path);
    }
  });
});

describe('a pending row never shows beside the saved row (CI: trip mode showed "E2E tm kiwi" twice)', () => {
  test('a row AnimatePresence still holds after it left renders only when it is an item\'s, never a pending row', () => {
    assert.equal(rendersWhileLeaving({ pendingRow: true }, false), false, 'a pending row that left is gone at once');
    assert.equal(rendersWhileLeaving({ pendingRow: true }, true), true);
    assert.equal(rendersWhileLeaving({}, false), true, 'an item\'s row keeps its exit animation');
    assert.equal(rendersWhileLeaving({}, true), true);
  });

  test('every list of rows renders the row component, which asks its presence before rendering', () => {
    const row = readFileSync('src/components/shopping/shopping-item-row.tsx', 'utf8');
    assert.match(row, /const present = useIsPresent\(\);/);
    assert.match(row, /if \(!rendersWhileLeaving\(item, present\)\) return null;\s+return \(\s+<motion\.div/);
    // No hook after the early return.
    const after = row.slice(row.indexOf('if (!rendersWhileLeaving(item, present)) return null;'));
    assert.doesNotMatch(after.slice(0, after.indexOf('</motion.div>')), /\buse[A-Z]\w*\(/);
  });
});
