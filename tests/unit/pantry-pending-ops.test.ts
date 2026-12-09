import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  ANSWERED_GRACE_MS,
  addAheadOf,
  addBaselineOf,
  emptiedChangesOf,
  takenChangesOf,
  inParts,
  withSendsSince,
  stillSavingAmong,
  overlayBatches,
  pantryOpFromQueued,
  pantryOpShown,
  pendingBatchId,
  reconcilePantryOps,
  type CountChange,
  type PantryPendingOp,
  type TrackedPantryOp,
} from '../../src/lib/shopping/pantry-pending-ops';
import { readPantryBatch, type PantryBatch } from '../../src/lib/shopping/pantry-batches';
import { lateAnswerNotice } from '../../src/lib/scanner/late-notices';
import type { ScannerCapability } from '../../src/lib/scanner/personal-queue';

// EH-23: the Pantry page's pending overlay (src/lib/shopping/pantry-pending-ops.ts).

const batch = (id: string, packages: number, extra: Record<string, unknown> = {}): PantryBatch => ({
  ...readPantryBatch(id, {
    name: 'Beans', nameKey: 'beans', location: 'Pantry', unit: 'cans', packages, packageSize: null, expiryDate: null, quantity: packages, schemaVersion: 2,
  }),
  updatedAtMs: 1_000,
  ...extra,
});
const tracked = (op: PantryPendingOp, phase: TrackedPantryOp['phase'] = 'queued'): TrackedPantryOp => ({ op, phase });
const packagesOf = (batches: readonly PantryBatch[], id: string) => batches.find((entry) => entry.id === id)?.packages;

describe('count changes (Used one, One more, Out of this)', () => {
  test('a tap shows at once and is marked pending', () => {
    const shown = overlayBatches([batch('b', 5)], [tracked({ kind: 'count', key: 'k1', changes: [{ itemId: 'b', delta: -1, base: 5 }] })]);
    assert.equal(packagesOf(shown, 'b'), 4);
    assert.equal(shown[0].pendingSync, true);
  });

  test('the listener showing the server\'s write before the answer never counts it twice', () => {
    const ops = [tracked({ kind: 'count', key: 'k1', changes: [{ itemId: 'b', delta: -1, base: 5 }] }, 'storing')];
    const shown = overlayBatches([batch('b', 4)], ops);
    assert.equal(packagesOf(shown, 'b'), 4, 'never 3');
    assert.equal(shown[0].pendingSync, undefined);
  });

  test('two taps: n-1 then n-2, and each lands once', () => {
    const ops = [
      tracked({ kind: 'count', key: 'k1', changes: [{ itemId: 'b', delta: -1, base: 5 }] }),
      tracked({ kind: 'count', key: 'k2', changes: [{ itemId: 'b', delta: -1, base: 4 }] }),
    ];
    assert.equal(packagesOf(overlayBatches([batch('b', 5)], ops), 'b'), 3, 'nothing landed');
    assert.equal(packagesOf(overlayBatches([batch('b', 4)], ops), 'b'), 3, 'the first landed');
    assert.equal(packagesOf(overlayBatches([batch('b', 3)], ops), 'b'), 3, 'both landed: never 1');
  });

  test('Out of this empties every batch; a change and its Undo both unapplied cancel out', () => {
    const out: PantryPendingOp = { kind: 'count', key: 'k1', changes: [{ itemId: 'a', delta: -2, base: 2 }, { itemId: 'b', delta: -3, base: 3 }] };
    const live = [batch('a', 2), batch('b', 3)];
    const shown = overlayBatches(live, [tracked(out)]);
    assert.deepEqual([packagesOf(shown, 'a'), packagesOf(shown, 'b')], [0, 0]);
    const undo: PantryPendingOp = { kind: 'count', key: 'undo:k1', reverses: 'k1', changes: [{ itemId: 'a', delta: 2, base: 0 }, { itemId: 'b', delta: 3, base: 0 }] };
    const both = overlayBatches(live, [tracked(out), tracked(undo)]);
    assert.deepEqual([packagesOf(both, 'a'), packagesOf(both, 'b')], [2, 3]);
    // The change landed, the Undo not yet: the Undo shows on top of the server's count.
    const landed = overlayBatches([batch('a', 0), batch('b', 0)], [tracked(out, 'answered'), tracked(undo)]);
    assert.deepEqual([packagesOf(landed, 'a'), packagesOf(landed, 'b')], [2, 3]);
  });
});

describe('moves, deletes, edits and adds', () => {
  test('a move shows on the new shelf until the listener has it; a delete hides the batches', () => {
    const move: PantryPendingOp = { kind: 'move', key: 'm', itemIds: ['b'], location: 'Fridge' };
    assert.equal(overlayBatches([batch('b', 2)], [tracked(move)])[0].location, 'Fridge');
    assert.equal(pantryOpShown(move, [batch('b', 2, { location: 'Fridge' })]), true);
    assert.deepEqual(overlayBatches([batch('a', 1), batch('b', 2)], [tracked({ kind: 'delete', key: 'd', itemIds: ['b'] })]).map((entry) => entry.id), ['a']);
  });

  test('an edit applies until the listener holds its own fields', () => {
    const edit: PantryPendingOp = {
      kind: 'edit', key: 'e', itemId: 'b', baseUpdatedAtMs: 1_000,
      input: { name: 'Black beans', location: 'Pantry', unit: 'cans', packages: 4, packageSize: null, expiryDate: null, barcode: null },
    };
    const shown = overlayBatches([batch('b', 2)], [tracked(edit)]);
    assert.equal(shown[0].name, 'Black beans');
    assert.equal(shown[0].packages, 4);
    assert.equal(pantryOpShown(edit, [batch('b', 4, { name: 'Black beans', nameKey: 'black beans', updatedAtMs: 2_000 })]), true);
    // Another member's write to the batch is not this edit.
    assert.equal(pantryOpShown(edit, [batch('b', 4, { updatedAtMs: 2_000 })]), false);
  });

  test('an add shows a pending batch until the server\'s batches arrive (or, unanswered, a new batch of it)', () => {
    const input = { name: 'Beans', location: 'Pantry' as const, unit: 'cans' as const, packages: 2, packageSize: null, expiryDate: null, barcode: null };
    const live = [batch('a', 1)];
    const add: PantryPendingOp = { kind: 'add', key: 'n', input, baseline: addBaselineOf(live, input) };
    const shown = overlayBatches(live, [tracked(add)]);
    const pending = shown.find((entry) => entry.id === pendingBatchId('n'));
    assert.equal(pending?.pendingRow, true);
    assert.equal(pending?.packages, 2);
    assert.equal(pantryOpShown(add, live), false);
    assert.equal(pantryOpShown(add, [batch('a', 3)]), true, 'merged into a');
    assert.equal(pantryOpShown(add, [batch('a', 1), batch('c', 2)]), true, 'a new batch');
    assert.equal(pantryOpShown({ ...add, itemIds: ['c'] }, [batch('a', 3)]), false, 'the answer names c');
  });
});

describe('reconciling with the queue', () => {
  test('an answered op leaves once the listener shows it, or after the grace', () => {
    const op: PantryPendingOp = { kind: 'count', key: 'k1', changes: [{ itemId: 'b', delta: -1, base: 5 }] };
    const answered: TrackedPantryOp = { op, phase: 'answered', answeredAt: 0 };
    assert.equal(reconcilePantryOps([answered], [], 10, [batch('b', 5)]).length, 1);
    assert.equal(reconcilePantryOps([answered], [], 10, [batch('b', 4)]).length, 0);
    assert.equal(reconcilePantryOps([answered], [], ANSWERED_GRACE_MS, [batch('b', 5)]).length, 0);
  });

  test('after a reload the ops are rebuilt from the queue with the bases kept on this device', () => {
    const entry = { opId: 'k1', serverOpId: 'k1', kind: 'action' as const, capability: 'pantry.useOne', intent: { itemId: 'b' }, meta: { name: 'Beans', changes: [{ itemId: 'b', delta: -1, base: 5 }] } };
    const op = pantryOpFromQueued(entry);
    assert.deepEqual(op, { kind: 'count', key: 'k1', changes: [{ itemId: 'b', delta: -1, base: 5 }] });
    const ops = reconcilePantryOps([], [op!], 0);
    assert.equal(packagesOf(overlayBatches([batch('b', 5)], ops), 'b'), 4);
    const undo = pantryOpFromQueued({ ...entry, opId: 'undo:k1', kind: 'undo', capability: 'pantry.useUp.undo', meta: { name: 'Beans', changes: [{ itemId: 'b', delta: 1, base: 4 }] } });
    assert.equal(undo?.kind === 'count' && undo.reverses, 'k1');
    // Out of this keeps "empty all" when read back from the queue (4862778210).
    const out = pantryOpFromQueued({ ...entry, capability: 'pantry.outOf' });
    assert.equal(out?.kind === 'count' && out.empty, true);
    assert.equal(op?.kind === 'count' && op.empty, undefined);
    // A scan station's Undo (no bases kept) shows nothing.
    assert.equal(pantryOpFromQueued({ ...entry, kind: 'undo', capability: 'pantry.useUp.undo', meta: undefined }), null);
    assert.deepEqual(pantryOpFromQueued({ ...entry, capability: 'pantry.move', intent: { itemIds: ['b'], location: 'Freezer' } }), { kind: 'move', key: 'k1', itemIds: ['b'], location: 'Freezer' });
  });

  test('bulk actions are sent in parts the server accepts', () => {
    assert.deepEqual(inParts([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.deepEqual(inParts([], 50), []);
  });
});

describe('Codex review of #364', () => {
  test('a pending add\'s row cannot be deleted: the delete is refused, not reported as done', () => {
    const input = { name: 'Beans', location: 'Pantry' as const, unit: 'cans' as const, packages: 2, packageSize: null, expiryDate: null, barcode: null };
    const live = [batch('a', 1)];
    const shown = overlayBatches(live, [tracked({ kind: 'add', key: 'n', input, baseline: addBaselineOf(live, input) })]);
    assert.deepEqual(stillSavingAmong(['a', pendingBatchId('n')], shown), [pendingBatchId('n')]);
    assert.deepEqual(stillSavingAmong(['a', 'gone-meanwhile'], shown), []);
    const client = readFileSync('src/components/pantry-inventory-client.tsx', 'utf8');
    const del = client.slice(client.indexOf('const deleteThrough'), client.indexOf('let outcome', client.indexOf('const deleteThrough')));
    assert.match(del, /if \(stillSavingAmong\(ids, batchesRef\.current\)\.length > 0\) \{\s*toast\(\{ variant: 'destructive', title: 'Not deleted', description: STILL_SAVING_MESSAGE \}\);\s*return 'failed';/);
  });

  test('One more\'s overflow keeps an unresolved package: in the intent, the pending row and after a reload', () => {
    const input = { name: 'Cups', location: 'Pantry' as const, unit: 'items' as const, packages: 1, packageSize: null, expiryDate: null, barcode: null, packageText: '100 cups' };
    const shown = overlayBatches([], [tracked({ kind: 'add', key: 'n', input, baseline: [] })]);
    assert.equal(shown[0].packageText, '100 cups');
    const entry = { opId: 'n', serverOpId: 'n', kind: 'action' as const, capability: 'pantry.add', intent: { ...input }, meta: { name: 'Cups', baseline: [] } };
    const op = pantryOpFromQueued(entry);
    assert.equal(op?.kind === 'add' && op.input.packageText, '100 cups');
    const ops = readFileSync('src/lib/shopping/personal-pantry-ops.ts', 'utf8');
    assert.match(ops, /\.\.\.\(input\.packageText \? \{ packageText: input\.packageText \} : \{\}\)/);
  });
});

describe('Codex review of PR 364, second round', () => {
  test('an add the server merged leaves the overlay only once the listener shows the higher count', () => {
    const input = { name: 'Beans', location: 'Pantry' as const, unit: 'cans' as const, packages: 2, packageSize: null, expiryDate: null, barcode: null };
    const live = [batch('a', 3)];
    const add: PantryPendingOp = { kind: 'add', key: 'n', input, baseline: addBaselineOf(live, input), itemIds: ['a'] };
    assert.equal(pantryOpShown(add, live), false, 'the answer came before the listener');
    const shown = overlayBatches(live, [tracked(add, 'answered')]);
    assert.equal(shown.reduce((sum, entry) => sum + entry.packages, 0), 5, 'the stock never drops back after "Item Saved"');
    assert.equal(reconcilePantryOps([{ op: add, phase: 'answered', answeredAt: 0 }], [], 10, live).length, 1);
    assert.equal(pantryOpShown(add, [batch('a', 5)]), true);
    assert.equal(pantryOpShown({ ...add, itemIds: ['a', 'b'] }, [batch('a', 5)]), false, 'an overflow batch not there yet');
  });

  test('a product with stock still being saved cannot be moved yet', () => {
    const client = readFileSync('src/components/pantry-inventory-client.tsx', 'utf8');
    const move = client.slice(client.indexOf('const moveItem'), client.indexOf('const ids = realIds', client.indexOf('const moveItem')));
    assert.match(move, /if \(stillSavingAmong\(product\.batches\.map\(\(batch\) => batch\.id\), batchesRef\.current\)\.length > 0\) \{\s*toast\(\{ variant: 'destructive', title: 'Not moved', description: STILL_SAVING_MESSAGE \}\);\s*return;/);
  });
});

describe('Codex review of PR 364, third round', () => {
  const input = { name: 'Beans', location: 'Pantry' as const, unit: 'cans' as const, packages: 2, packageSize: null, expiryDate: null, barcode: null };
  const total = (batches: readonly PantryBatch[]) => batches.reduce((sum, entry) => sum + entry.packages, 0);

  test('two queued adds against one baseline: the first one\'s growth never counts for the second', () => {
    const live = [batch('a', 1)];
    const first: PantryPendingOp = { kind: 'add', key: 'n1', input, baseline: addBaselineOf(live, input), ahead: addAheadOf([], live, input) };
    const second: PantryPendingOp = { kind: 'add', key: 'n2', input, baseline: addBaselineOf(live, input), ahead: addAheadOf([tracked(first)], live, input) };
    assert.equal(second.kind === 'add' && second.ahead, 2);
    const ops = [tracked(first), tracked(second)];
    assert.equal(total(overlayBatches(live, ops)), 5, 'nothing synced');
    const firstSynced = [batch('a', 3)];
    assert.equal(pantryOpShown(first, firstSynced), true);
    assert.equal(pantryOpShown(second, firstSynced), false, 'the second is still queued');
    const shown = overlayBatches(firstSynced, ops);
    assert.equal(total(shown), 5, 'never 3 while the second is pending');
    assert.ok(shown.some((entry) => entry.pendingRow), 'the second still shows "Not synced yet"');
    assert.equal(total(overlayBatches([batch('a', 5)], ops)), 5, 'both synced: never 7');
    // An earlier add the listener already shows is not ahead of a new one.
    assert.equal(addAheadOf([tracked(first, 'answered')], firstSynced, input), 0);
    // After a reload `ahead` comes back from the device-only meta.
    const entry = { opId: 'n2', serverOpId: 'n2', kind: 'action' as const, capability: 'pantry.add', intent: { ...input }, meta: { name: 'Beans', baseline: [{ id: 'a', packages: 1 }], ahead: 2 } };
    const reloaded = pantryOpFromQueued(entry);
    assert.equal(reloaded?.kind === 'add' && reloaded.ahead, 2);
  });

  test('Out of this refused after some parts went through is not announced as the whole product', () => {
    const client = readFileSync('src/components/pantry-inventory-client.tsx', 'utf8');
    const apply = client.slice(client.indexOf('const applyServerChanges'), client.indexOf('const applyChanges'));
    assert.match(apply, /const complete = sent\.length === parts\.length;/);
    assert.match(apply, /complete \? title : `\$\{title\}: only partly`, complete \? description : PARTLY_CHANGED_MESSAGE\)/);
    assert.match(apply, /if \(complete && reachedZero && request === promptRequestRef\.current\) setAskAdd\(/);
    // Undo still covers the parts that went through.
    assert.match(apply, /undoServerChanges\(kind, sent, name, token\)/);
  });
});

describe('Codex review of PR 364, fourth round: what the queue knows was never sent is applied as what it does', () => {
  // A small simulator: the server's batches, this device's queue (with send states), a listener
  // that lags (or skips snapshots) and the overlay the page shows. After each step the screen
  // must equal the server's stock plus whatever the server has not applied yet.
  const beans = { name: 'Beans', location: 'Pantry' as const, unit: 'cans' as const, packageSize: null, expiryDate: null, barcode: null };
  const totalOf = (batches: readonly PantryBatch[]) => batches.reduce((sum, entry) => sum + entry.packages, 0);
  const sim = (start: Record<string, number>) => {
    let server = new Map(Object.entries(start).map(([id, packages]) => [id, batch(id, packages, { updatedAtMs: 1_000 })]));
    let listener = [...server.values()];
    let ops: TrackedPantryOp[] = [];
    let clock = 2_000;
    const queue = new Map<string, { op: PantryPendingOp; unsent: boolean }>();
    const read = () => {
      const queued = [...queue.values()].map(({ op }) => ops.find((t) => t.op.key === op.key)?.op ?? op);
      const unsent = new Set([...queue].filter(([, entry]) => entry.unsent).map(([key]) => key));
      ops = reconcilePantryOps(ops, queued, clock, listener, unsent);
    };
    const shown = () => overlayBatches(listener, ops, new Date(clock));
    return {
      get ops() { return ops; },
      shown,
      total: () => totalOf(shown()),
      queue(op: PantryPendingOp) { ops = [...ops, { op, phase: 'storing' }]; queue.set(op.key, { op, unsent: true }); read(); },
      cancel(key: string) { queue.delete(key); ops = ops.filter((t) => t.op.key !== key); read(); },
      /** The server applies the op (a count's delta, an add's packages, an edit's fields), at `clock`. */
      apply(key: string, write: (server: Map<string, PantryBatch>, at: number) => void) {
        clock += 1_000;
        const entry = queue.get(key)!;
        entry.unsent = false;
        write(server, clock);
        server = new Map(server);
        queue.delete(key);
      },
      foreign(write: (server: Map<string, PantryBatch>, at: number) => void) { clock += 1_000; write(server, clock); server = new Map(server); },
      markSent(key: string) { queue.get(key)!.unsent = false; read(); },
      deliver() { listener = [...server.values()]; read(); },
      answer(key: string, patch: Partial<PantryPendingOp> = {}) {
        ops = ops.map((t) => (t.op.key === key ? { op: { ...t.op, ...patch } as PantryPendingOp, phase: 'answered', answeredAt: clock } : t));
        read();
      },
      tick(ms: number) { clock += ms; read(); },
    };
  };
  const setCount = (id: string, delta: number) => (server: Map<string, PantryBatch>, at: number) => {
    const current = server.get(id)!;
    server.set(id, { ...current, packages: current.packages + delta, updatedAtMs: at });
  };
  const useOne = (key: string, id: string, base: number): PantryPendingOp => ({ kind: 'count', key, changes: [{ itemId: id, delta: -1, base }] });

  test('another member\'s restock before a queued Used one is sent never hides it (4862138113)', () => {
    const s = sim({ b: 5 });
    s.queue(useOne('u1', 'b', 5));
    assert.equal(s.total(), 4);
    s.foreign(setCount('b', +1));
    s.deliver();
    assert.equal(s.total(), 5, 'six on the server, one Used one still to come');
    assert.ok(s.shown()[0].pendingSync, 'still marked "Not synced yet"');
    // Rebased while unsent: sent now, it is recognised against the count it applies to (6).
    s.markSent('u1');
    assert.equal(s.total(), 5);
    s.apply('u1', setCount('b', -1));
    assert.equal(s.total(), 5, 'answer not here yet, listener behind');
    s.deliver();
    assert.equal(s.total(), 5, 'the server has it: never counted twice');
  });

  test('two queued Used one, the first cancelled: the second still shows and still counts (4861686464)', () => {
    const s = sim({ b: 5 });
    s.queue(useOne('u1', 'b', 5));
    s.queue(useOne('u2', 'b', 4));
    assert.equal(s.total(), 3);
    s.cancel('u1');
    assert.equal(s.total(), 4);
    assert.ok(s.shown()[0].pendingSync);
    assert.equal(s.ops.find((t) => t.op.key === 'u2')?.op.kind === 'count' && (s.ops.find((t) => t.op.key === 'u2')!.op as { changes: CountChange[] }).changes[0].base, 5, 'rebased');
    s.markSent('u2');
    s.apply('u2', setCount('b', -1));
    s.deliver();
    assert.equal(s.total(), 4);
  });

  test('a second queued edit stays shown after the first lands (4862138103)', () => {
    const s = sim({ b: 2 });
    const editTo = (key: string, name: string): PantryPendingOp => ({ kind: 'edit', key, itemId: 'b', baseUpdatedAtMs: 1_000, input: { ...beans, name, packages: 2 } });
    s.queue(editTo('e1', 'Black beans'));
    s.queue(editTo('e2', 'Pinto beans'));
    assert.equal(s.shown()[0].name, 'Pinto beans');
    s.markSent('e1');
    s.apply('e1', (server, at) => server.set('b', { ...server.get('b')!, name: 'Black beans', nameKey: 'black beans', updatedAtMs: at }));
    s.deliver();
    assert.equal(s.shown()[0].name, 'Pinto beans', 'the second is still queued');
    assert.ok(s.shown()[0].pendingSync);
  });

  test('an offline edit of an older count above 10,000 keeps every package (4861686441)', () => {
    const s = sim({});
    s.foreign((server, at) => server.set('old', { ...batch('old', 25_000), legacy: true, updatedAtMs: at }));
    s.deliver();
    s.queue({ kind: 'edit', key: 'e', itemId: 'old', baseUpdatedAtMs: null, input: { ...beans, name: 'Kidney beans', packages: 25_000 } });
    assert.equal(s.total(), 25_000);
    assert.equal(s.shown().filter((entry) => entry.pendingRow).length, 2, 'the overflow batches, pending');
  });

  test('an answered add followed by a Used one in the same snapshot is not shown twice (4861686452)', () => {
    const s = sim({ b: 1 });
    const input = { ...beans, packages: 2 };
    s.queue({ kind: 'add', key: 'n', input, baseline: [{ id: 'b', packages: 1 }] });
    assert.equal(s.total(), 3);
    s.markSent('n');
    let at = 0;
    s.apply('n', (server, now) => { at = now; setCount('b', +2)(server, now); });
    s.answer('n', { itemIds: ['b'], at });
    s.foreign(setCount('b', -1));
    s.deliver();
    assert.equal(s.total(), 2, 'never 4: the batch was written after the add');
    assert.equal(s.shown().some((entry) => entry.pendingRow), false);
  });

  test('earlier rounds still hold in the simulator: listener before the answer, two adds on one baseline', () => {
    const s = sim({ b: 5 });
    s.queue(useOne('u1', 'b', 5));
    s.markSent('u1');
    s.apply('u1', setCount('b', -1));
    s.deliver();
    assert.equal(s.total(), 4, 'never 3');
    const a = sim({ b: 1 });
    const input = { ...beans, packages: 2 };
    a.queue({ kind: 'add', key: 'n1', input, baseline: [{ id: 'b', packages: 1 }] });
    a.queue({ kind: 'add', key: 'n2', input, baseline: [{ id: 'b', packages: 1 }] });
    assert.equal(a.total(), 5);
    a.markSent('n1');
    a.apply('n1', setCount('b', +2));
    a.deliver();
    assert.equal(a.total(), 5, 'never 3 or 7');
    a.markSent('n2');
    a.apply('n2', setCount('b', +2));
    a.deliver();
    assert.equal(a.total(), 5);
  });

  test('an op this tab marks in flight stops counting as never sent before the next queue read', () => {
    const ops: TrackedPantryOp[] = [{ op: useOne('u1', 'b', 5), phase: 'queued', unsent: true }];
    assert.equal(withSendsSince(ops, (key) => key === 'u1')[0].unsent, false);
    assert.equal(totalOf(overlayBatches([batch('b', 4)], withSendsSince(ops, (key) => key === 'u1'))), 4, 'the listener has it: not taken twice');
  });
  test('an answered edit followed by another member\'s Used one shows their Used one (4862778197)', () => {
    const before = { name: 'Beans', location: 'Pantry' as const, unit: 'cans' as const, packageSize: null, expiryDate: null };
    const rename: PantryPendingOp = { kind: 'edit', key: 'e1', itemId: 'b', baseUpdatedAtMs: 1_000, before, input: { ...beans, name: 'Black beans', packages: 5 } };
    const renameAt = (server: Map<string, PantryBatch>, at: number) => server.set('b', { ...server.get('b')!, name: 'Black beans', nameKey: 'black beans', updatedAtMs: at });
    // Answered: recognised by the server's own stamp of the edit.
    const s = sim({ b: 5 });
    s.queue(rename);
    s.markSent('e1');
    s.apply('e1', renameAt);
    const at = 3_000;
    s.foreign(setCount('b', -1));
    s.answer('e1', { at });
    s.deliver();
    assert.equal(s.total(), 4, 'never back to 5');
    assert.equal(s.shown()[0].name, 'Black beans');
    assert.equal(s.shown()[0].pendingSync, undefined);
    // Sent, not answered yet: its other fields show it, whatever the count since.
    const u = sim({ b: 5 });
    u.queue(rename);
    u.markSent('e1');
    u.apply('e1', renameAt);
    u.foreign(setCount('b', -1));
    u.deliver();
    assert.equal(u.total(), 4, 'never back to 5');
    // Not on the server yet: still shown, with the edit's count.
    const w = sim({ b: 5 });
    w.queue(rename);
    w.markSent('e1');
    w.foreign(setCount('b', -1));
    w.deliver();
    assert.equal(w.shown()[0].name, 'Black beans');
    assert.ok(w.shown()[0].pendingSync);
  });

  test('a count-only edit made on top of a pending rename keeps its count once the rename lands (4862778197)', () => {
    const s = sim({ b: 5 });
    const named = { name: 'Black beans', location: 'Pantry' as const, unit: 'cans' as const, packageSize: null, expiryDate: null };
    s.queue({ kind: 'edit', key: 'e1', itemId: 'b', baseUpdatedAtMs: 1_000, before: { ...named, name: 'Beans' }, input: { ...beans, name: 'Black beans', packages: 5 } });
    // The second edit is made on the batch as shown: already Black beans.
    s.queue({ kind: 'edit', key: 'e2', itemId: 'b', baseUpdatedAtMs: 1_000, before: named, input: { ...beans, name: 'Black beans', packages: 2 } });
    s.markSent('e1');
    s.markSent('e2');
    s.apply('e1', (server, at) => server.set('b', { ...server.get('b')!, name: 'Black beans', nameKey: 'black beans', updatedAtMs: at }));
    s.deliver();
    assert.equal(s.total(), 2, 'the count edit is still on its way');
    assert.ok(s.shown()[0].pendingSync);
  });

  test('a queued Out of this empties the batch whatever was restocked before it syncs (4862778210)', () => {
    const s = sim({ b: 5 });
    s.queue({ kind: 'count', key: 'o1', changes: [{ itemId: 'b', delta: -5, base: 5 }], empty: true });
    assert.equal(s.total(), 0);
    s.foreign(setCount('b', +5));
    s.deliver();
    assert.equal(s.total(), 0, 'the server sets 0: never 5 left');
    assert.ok(s.shown()[0].pendingSync);
    const op = s.ops.find((entry) => entry.op.key === 'o1')!.op;
    assert.deepEqual(op.kind === 'count' && op.changes, [{ itemId: 'b', delta: -10, base: 10 }], 'rebased: what it takes now');
    s.markSent('o1');
    assert.equal(s.total(), 0);
    s.apply('o1', (server, at) => server.set('b', { ...server.get('b')!, packages: 0, updatedAtMs: at }));
    s.deliver();
    assert.equal(s.total(), 0);
    assert.equal(s.shown()[0].pendingSync, undefined);
  });
  test('Undo of Out of this takes back what the server emptied, not what the screen showed (4863419571)', () => {
    // Shown at 5, restocked to 10 by someone else before it ran: the server emptied 10.
    const made: CountChange[] = [{ itemId: 'b', delta: -5, base: 5 }, { itemId: 'c', delta: -2, base: 2 }];
    const answered = { opId: 'o1', changes: emptiedChangesOf([{ itemId: 'b', before: 10 }]), answered: true };
    assert.deepEqual(answered.changes, [{ itemId: 'b', delta: -10, base: 10 }], 'c was already empty: nothing of it to put back');
    assert.deepEqual(takenChangesOf(answered, [tracked({ kind: 'count', key: 'o1', changes: made, empty: true })]), answered.changes, 'the answer wins');
    // Queued, no answer yet: the pending op, rebased on the count while it waited.
    const s = sim({ b: 5 });
    s.queue({ kind: 'count', key: 'o1', changes: [{ itemId: 'b', delta: -5, base: 5 }], empty: true });
    s.foreign(setCount('b', +5));
    s.deliver();
    assert.deepEqual(takenChangesOf({ opId: 'o1', changes: [{ itemId: 'b', delta: -5, base: 5 }] }, s.ops), [{ itemId: 'b', delta: -10, base: 10 }]);
    // Neither known: as made.
    assert.deepEqual(takenChangesOf({ opId: 'gone', changes: made }, []), made);
  });
});

describe('late notices for the Pantry page\'s queued changes', () => {
  const late = (capability: ScannerCapability, status: string) => lateAnswerNotice({ capability, intent: {}, meta: { name: 'Beans' } }, { status });
  test('a change that found the batch changed or gone is told once; one that applied says nothing', () => {
    assert.equal(late('pantry.useOne', 'not_stocked'), 'Your Used one of Beans synced, but there was none left.');
    assert.equal(late('pantry.addOne', 'gone'), 'Your One more of Beans was not applied: it was removed before it synced.');
    assert.equal(late('pantry.outOf', 'needs_phone'), 'Your Out of this of Beans was not applied: change it again on the Pantry page.');
    assert.equal(late('pantry.edit', 'gone'), 'Your edit of Beans was not saved: it was removed before it synced.');
    assert.equal(late('pantry.move', 'gone'), 'Your move of Beans was not applied: it was removed before it synced.');
    assert.equal(late('shopping.clear', 'gone'), 'Your Clear purchased was not applied: that list was removed before it synced.');
    assert.equal(late('pantry.useOne', 'used'), null);
    assert.equal(late('shopping.clear', 'cleared'), null);
  });
});

describe('the Pantry page writes through the server operations (EH-23)', () => {
  const client = readFileSync('src/components/pantry-inventory-client.tsx', 'utf8');
  test('no direct writes for v2 stock: the form, moves and deletes go through the queue', () => {
    assert.doesNotMatch(client, /saveBatch|moveBatches\(|deleteBatches\(/);
    assert.match(client, /addPantryStock\(session, input, baseline, opId, ahead\)/);
    assert.match(client, /editPantryBatch\(session, \{ itemId: id, batch: input, baseUpdatedAtMs, before \}, opId\)/);
    assert.match(client, /const before = editBeforeOf\(batches\.find\(\(batch\) => batch\.id === id\) \?\? live\)/);
    assert.match(client, /pendingOps\.settle\(opId, 'saved', \{ at: answer\.data\.at \}\)/);
    assert.match(client, /kind === 'pantry\.outOf' \? \{ empty: true as const \}/);
    assert.match(client, /const changes = takenChangesOf\(part, pendingOpsRef\.current\)/);
    assert.match(client, /if \(answer\.data\.status === 'emptied'\) Object\.assign\(done, \{ changes: emptiedChangesOf\(answer\.data\.batches\), answered: true \}\)/);
    assert.match(client, /answer\.later\?\.then\(\(late\) => \{\s+if \(late\.state === 'saved' && late\.data\.status === 'emptied'\) Object\.assign\(done, \{ changes: emptiedChangesOf\(late\.data\.batches\), answered: true \}\)/);
    assert.match(client, /moveBatchesTo\(session,/);
    assert.match(client, /deleteBatchesFor\(session,/);
    assert.match(client, /const batches = useMemo\(\(\) => overlayBatches\(liveBatches, withSendsSince\(pendingOps\.ops, wasSentHere\)\)/);
  });
});
