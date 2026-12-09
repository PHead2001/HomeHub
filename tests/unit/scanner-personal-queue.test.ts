import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { memoryStore, withNamedLock } from '../../src/lib/devices/device-store';
import {
  LIVE_SEND_MS,
  MAX_ANSWERED_FAILURES,
  RETRY_CAP_MS,
  belongsToSession,
  classifySyncResult,
  createScannerIntent,
  enqueueIntent,
  forgetIntents,
  neverSent,
  removeIfNeverSent,
  retryDelay,
  SCANNER_OWN_WRITES_PENDING,
  SCANNER_SEND_TIMEOUT,
  prepareSend,
  waitsForOwnWrites,
  SCANNER_STOPPED,
  stoppableSend,
  createChangeHub,
  createStopSignal,
  scannerDropNotice,
  sendsAsQueued,
  settlesWithin,
  syncOrder,
  syncScannerQueue,
  undoKey,
  withSendFields,
  type QueuedScannerIntent,
  type ScannerSender,
  type SendResult,
} from '../../src/lib/scanner/personal-queue';
import { lateAddsToCategorize, lateAnswerNotice } from '../../src/lib/scanner/late-notices';
import { waitingScanNames } from '../../src/lib/scanner/waiting';
import { KEEP_PAGE_OPEN, scannerRefusalCopy, scannerUndoCopy } from '../../src/lib/scanner/copy';
import { ScannerAddError, addScannedProduct, scannedAddOutcomes, scannerAddIntent, type ScannedAddAnswer } from '../../src/lib/shopping/scan-add';
import { addAnswerCopy, restockAnswerLine, usedUpAnswerLine } from '../../src/lib/barcode/station';

const SAM = { uid: 'sam', householdId: 'h1' };
const ALEX = { uid: 'alex', householdId: 'h1' };
const T0 = new Date('2026-12-07T10:00:00.000Z');
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const lock = <R,>(work: () => Promise<R>) => withNamedLock('test-personal-queue', work, null);

const add = (n: number, session = SAM, at = T0, name = 'Milk') => createScannerIntent({
  opId: uuid(n), kind: 'action', capability: 'shopping.add', ...session,
  intent: { listId: 'groceries', entries: [{ name, quantity: 1 }] },
}, at);

/**
 * A fake server with the op ledger's idempotency: the same opId applies once and replays
 * its first answer; it counts what it applied per list item name.
 */
function fakeServer() {
  const ledger = new Map<string, SendResult>();
  const quantities = new Map<string, number>();
  const sent: Array<{ serverOpId: string; uid: string; queued: boolean; capability: string }> = [];
  let failNext: 'throw-after-apply' | 'unavailable' | null = null;
  const send: ScannerSender = async (entry, options) => {
    sent.push({ serverOpId: entry.serverOpId, uid: entry.uid, queued: options.queued, capability: entry.capability });
    if (failNext === 'unavailable') {
      failNext = null;
      return { ok: false, code: 'unavailable' };
    }
    const key = `${entry.capability}:${entry.serverOpId}`;
    let answer = ledger.get(key);
    if (!answer) {
      if (entry.capability === 'shopping.add') {
        const name = (entry.intent.entries as Array<{ name: string }>)[0].name;
        quantities.set(name, (quantities.get(name) ?? 0) + 1);
      }
      answer = { ok: true, data: { status: 'added' } };
      ledger.set(key, answer);
    }
    if (failNext === 'throw-after-apply') {
      failNext = null;
      throw new Error('the connection dropped before the answer');
    }
    return answer;
  };
  return { send, sent, quantities, fail: (how: typeof failNext) => { failNext = how; } };
}

describe('personal scanner queue: entries', () => {
  test('an entry is bound to its account and household, frozen, and keyed by opId (an Undo by undo:<opId>)', () => {
    const entry = add(1);
    assert.equal(entry.opId, uuid(1));
    assert.equal(entry.serverOpId, uuid(1));
    assert.equal(Object.isFrozen(entry.intent), true);
    assert.throws(() => { (entry.intent as Record<string, unknown>).listId = 'other'; });
    assert.equal(neverSent(entry), true);
    const undo = createScannerIntent({ opId: uuid(1).toUpperCase(), kind: 'undo', capability: 'shopping.add.undo', ...SAM }, T0);
    assert.equal(undo.opId, undoKey(uuid(1)));
    assert.equal(undo.serverOpId, uuid(1));
    assert.throws(() => createScannerIntent({ opId: 'not-a-uuid', kind: 'action', capability: 'shopping.add', ...SAM }, T0));
    assert.throws(() => createScannerIntent({ opId: uuid(2), kind: 'undo', capability: 'shopping.add', ...SAM }, T0));
    assert.throws(() => createScannerIntent({ opId: uuid(2), kind: 'action', capability: 'chores.complete' as never, ...SAM }, T0));
    assert.throws(() => createScannerIntent({ opId: uuid(2), kind: 'action', capability: 'shopping.add', uid: '', householdId: 'h1' }, T0));
  });

  test('only the send fields change', () => {
    const entry = add(1);
    const next = withSendFields(entry, { attempts: 2, sendState: 'uncertain', lastError: 'failed', nextAttemptAt: 5, ...({ uid: 'mallory' } as object) });
    assert.equal(next.uid, 'sam');
    assert.deepEqual([next.attempts, next.sendState, next.lastError, next.nextAttemptAt], [2, 'uncertain', 'failed', 5]);
  });

  test('sync order: oldest first; an action before its own Undo made in the same millisecond', () => {
    const action = add(2);
    const undo = createScannerIntent({ opId: uuid(2), kind: 'undo', capability: 'shopping.add.undo', ...SAM }, T0);
    const older = add(9, SAM, new Date(T0.getTime() - 1000));
    assert.deepEqual(syncOrder([undo, action, older]).map((entry) => entry.opId), [uuid(9), uuid(2), undoKey(uuid(2))]);
  });

  test('a first send right after the scan is live; a resend or one that waited is a queued replay', () => {
    const entry = withSendFields(add(1), { attempts: 1 });
    assert.equal(sendsAsQueued(entry, T0.getTime() + 1000), false);
    assert.equal(sendsAsQueued(entry, T0.getTime() + LIVE_SEND_MS + 1), true);
    assert.equal(sendsAsQueued(withSendFields(entry, { attempts: 2 }), T0.getTime() + 1000), true);
  });

  test('answers: applied and already-undone delete; a refused sign-in halts; outages retry; the rest drop', () => {
    assert.equal(classifySyncResult({ ok: true, data: {} }), 'delete');
    assert.equal(classifySyncResult({ ok: false, code: 'already_undone' }), 'delete');
    assert.equal(classifySyncResult({ ok: false, code: 'unauthenticated' }), 'halt');
    assert.equal(classifySyncResult({ ok: false, code: 'unavailable' }), 'retry');
    assert.equal(classifySyncResult({ ok: false, code: 'failed' }), 'retry');
    for (const code of ['forbidden', 'wrong_account', 'stale_intent', 'conflict', 'invalid', 'changed_since', 'undo_expired', 'not_undoable'] as const) {
      assert.equal(classifySyncResult({ ok: false, code }), 'drop', code);
    }
    assert.equal(retryDelay(1), 5_000);
    assert.equal(retryDelay(20), 300_000);
  });
});

describe('personal scanner queue: sync', () => {
  test('a scan made offline is stored, then sent once when online, with the same opId', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    await enqueueIntent(store, add(1), lock);
    // Offline: nothing is sent; the entry waits, never sent.
    assert.equal((await store.all()).length, 1);
    assert.equal(neverSent((await store.get(uuid(1)))!), true);
    const report = await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 60_000, lock });
    assert.equal(report.sent, 1);
    assert.equal(report.results.get(uuid(1))?.outcome, 'delete');
    assert.deepEqual(server.sent.map((sent) => [sent.serverOpId, sent.queued]), [[uuid(1), true]]);
    assert.equal(server.quantities.get('Milk'), 1);
    assert.equal((await store.all()).length, 0);
    // Online again: nothing more is sent.
    await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 120_000, lock });
    assert.equal(server.sent.length, 1);
  });

  test('each entry is reported in flight, already stored as sent, before the server is called (EH-23 overlay)', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    await enqueueIntent(store, add(1), lock);
    const order: string[] = [];
    const send: typeof server.send = (entry, options) => { order.push(`send ${entry.opId}`); return server.send(entry, options); };
    await syncScannerQueue({
      store, send, session: SAM, now: () => T0.getTime() + 60_000, lock,
      onInflight: (entry) => { order.push(`inflight ${entry.opId}`); assert.equal(neverSent(entry), false); },
    });
    assert.deepEqual(order, [`inflight ${uuid(1)}`, `send ${uuid(1)}`]);
  });

  test('a send whose answer never came is resent with the same opId and applies once', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    await enqueueIntent(store, add(1), lock);
    server.fail('throw-after-apply');
    const first = await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 1000, lock });
    assert.equal(first.results.get(uuid(1))?.outcome, 'retry');
    const waiting = (await store.get(uuid(1)))!;
    assert.deepEqual([waiting.sendState, waiting.attempts, waiting.lastError, waiting.nextAttemptAt], ['uncertain', 1, 'failed', T0.getTime() + 1000 + 5_000]);
    // Still in backoff: not sent.
    await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 2000, lock });
    assert.equal(server.sent.length, 1);
    const second = await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 10_000, lock });
    assert.equal(second.results.get(uuid(1))?.outcome, 'delete');
    assert.deepEqual(server.sent.map((sent) => [sent.serverOpId, sent.queued]), [[uuid(1), false], [uuid(1), true]]);
    assert.equal(server.quantities.get('Milk'), 1);
  });

  test('the same scan stored twice is refused; two real scans of the same product add two', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    const scan = add(1);
    await enqueueIntent(store, scan, lock);
    await assert.rejects(enqueueIntent(store, scan, lock), /already queued/);
    await enqueueIntent(store, add(2), lock);
    await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 1000, lock });
    assert.equal(server.quantities.get('Milk'), 2);
    // Two pages syncing the same queue at once (two tabs): each entry is sent once.
    const again = memoryStore<QueuedScannerIntent>();
    const twice = fakeServer();
    await enqueueIntent(again, add(3), lock);
    await Promise.all([
      syncScannerQueue({ store: again, send: twice.send, session: SAM, now: () => T0.getTime() + 1000, lock }),
      syncScannerQueue({ store: again, send: twice.send, session: SAM, now: () => T0.getTime() + 1000, lock }),
    ]);
    assert.equal(twice.sent.length, 1);
    assert.equal(twice.quantities.get('Milk'), 1);
  });

  test('another account signed in on this device never sends the first account\'s entries', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    await enqueueIntent(store, add(1, SAM), lock);
    const report = await syncScannerQueue({ store, send: server.send, session: ALEX, now: () => T0.getTime() + 60_000, lock });
    assert.equal(report.sent, 0);
    assert.equal(report.otherSession, 1);
    assert.equal(server.sent.length, 0);
    assert.equal(belongsToSession(add(1, SAM), ALEX), false);
    // Signing out forgets every household's entries; nothing is left to replay.
    assert.equal(await forgetIntents(store, null, lock), 1);
    await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 60_000, lock });
    assert.equal(server.sent.length, 0);
  });

  test('another household shown is never sent this household\'s entries; forgetting a household removes only its own', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    await enqueueIntent(store, add(1, SAM), lock);
    await enqueueIntent(store, add(2, { uid: 'sam', householdId: 'h2' }), lock);
    const report = await syncScannerQueue({ store, send: server.send, session: { uid: 'sam', householdId: 'h2' }, now: () => T0.getTime() + 60_000, lock });
    assert.deepEqual(server.sent.map((sent) => sent.serverOpId), [uuid(2)]);
    assert.equal(report.otherSession, 1);
    assert.equal(await forgetIntents(store, 'h1', lock), 1);
    assert.equal((await store.all()).length, 0);
  });

  test('an outage stops the queue: later entries never overtake the waiting one', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    await enqueueIntent(store, add(1, SAM, T0, 'Milk'), lock);
    await enqueueIntent(store, add(2, SAM, new Date(T0.getTime() + 1), 'Bread'), lock);
    server.fail('unavailable');
    const report = await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 1000, lock });
    assert.equal(report.sent, 1);
    assert.equal(report.waiting, 2);
    assert.equal(server.quantities.has('Bread'), false);
  });

  test('a backoff further ahead than the longest one (a clock that went back) is due now', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    await store.put(withSendFields(add(1), { attempts: 1, sendState: 'uncertain', lastError: 'failed', nextAttemptAt: T0.getTime() + 60 * 60_000 }));
    await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime(), lock });
    assert.equal(server.sent.length, 1);
  });

  test('a server that keeps answering "failed" drops the entry after five answers; sends without an answer never count', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    await enqueueIntent(store, add(1), lock);
    let clock = T0.getTime();
    const thrown = async () => { throw new Error('no answer'); };
    for (let round = 0; round < 7; round += 1) {
      clock += RETRY_CAP_MS + 1;
      await syncScannerQueue({ store, send: thrown, session: SAM, now: () => clock, lock });
    }
    assert.equal((await store.get(uuid(1)))?.answeredFailures ?? 0, 0);
    let report;
    for (let round = 0; round < MAX_ANSWERED_FAILURES; round += 1) {
      clock += RETRY_CAP_MS + 1;
      report = await syncScannerQueue({ store, send: async () => ({ ok: false, code: 'failed' }), session: SAM, now: () => clock, lock });
    }
    assert.equal((await store.all()).length, 0);
    assert.deepEqual(report?.dropped.map(({ code }) => code), ['failed']);
  });

  test('a refused sign-in halts sync and keeps the entry for a fresh sign-in', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    await enqueueIntent(store, add(1), lock);
    const report = await syncScannerQueue({ store, send: async () => ({ ok: false, code: 'unauthenticated' }), session: SAM, now: () => T0.getTime(), lock });
    assert.equal(report.halted, true);
    assert.equal((await store.get(uuid(1)))?.nextAttemptAt, null);
  });

  test('a refusal drops the entry with one plain notice', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    await enqueueIntent(store, add(1), lock);
    const report = await syncScannerQueue({ store, send: async () => ({ ok: false, code: 'forbidden' }), session: SAM, now: () => T0.getTime(), lock });
    assert.equal((await store.all()).length, 0);
    assert.equal(scannerDropNotice(report.dropped), "An addition to the shopping list from this device couldn't be saved: you no longer have shopping access in this household.");
    assert.equal(scannerDropNotice([]), null);
  });

  test('Undo: a never-sent entry is removed locally; a sent one is not (it needs an Undo intent)', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    await enqueueIntent(store, add(1), lock);
    assert.equal(await removeIfNeverSent(store, uuid(1), lock), true);
    assert.equal(server.sent.length, 0);
    await enqueueIntent(store, add(2), lock);
    server.fail('throw-after-apply');
    await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 1000, lock });
    assert.equal(await removeIfNeverSent(store, uuid(2), lock), false);
    // The Undo intent waits behind its action and is sent after it, by the action's opId.
    await enqueueIntent(store, createScannerIntent({ opId: uuid(2), kind: 'undo', capability: 'shopping.add.undo', ...SAM }, new Date(T0.getTime() + 2000)), lock);
    await syncScannerQueue({ store, send: server.send, session: SAM, now: () => T0.getTime() + 20_000, lock });
    assert.deepEqual(server.sent.map((sent) => [sent.capability, sent.serverOpId]), [
      ['shopping.add', uuid(2)], ['shopping.add', uuid(2)], ['shopping.add.undo', uuid(2)],
    ]);
  });
});

describe('personal scanner queue: words', () => {
  test('late answers that did nothing are told; applied ones are not', () => {
    const use = { capability: 'pantry.useUp' as const, intent: { barcode: '1', name: 'Beans' } };
    assert.equal(lateAnswerNotice(use, { status: 'not_stocked', name: 'Beans' }), 'Your Used up of Beans synced, but it was not in the pantry any more.');
    assert.match(lateAnswerNotice(use, { status: 'needs_phone', name: 'Beans' }) ?? '', /Pantry page/);
    assert.equal(lateAnswerNotice(use, { status: 'used', name: 'Beans' }), null);
    const list = { capability: 'shopping.add' as const, intent: { listId: 'l', entries: [{ name: 'Milk', quantity: 1 }] } };
    assert.equal(lateAnswerNotice(list, { status: 'gone', listId: 'l' }), 'Milk was not added: that list was removed before it synced.');
    assert.equal(lateAnswerNotice(list, { status: 'added', items: [] }), null);
    assert.equal(lateAnswerNotice({ capability: 'library.save', intent: {} }, { status: 'exists' }), null);
  });

  test('waiting additions are listed per list', () => {
    const entries = [add(1, SAM, T0, 'Milk'), add(2, SAM, T0, 'Bread'), createScannerIntent({ opId: uuid(3), kind: 'action', capability: 'shopping.add', ...SAM, intent: { listId: 'party', entries: [{ name: 'Ice', quantity: 3 }] } }, T0)];
    assert.deepEqual(waitingScanNames(entries, 'groceries'), ['Milk', 'Bread']);
    assert.deepEqual(waitingScanNames(entries, 'party'), ['Ice ×3']);
  });

  test('refusal and Undo copy', () => {
    assert.match(scannerRefusalCopy('forbidden'), /shopping access/);
    assert.match(scannerRefusalCopy('changed_since'), /changed since/);
    assert.equal(scannerUndoCopy({ state: 'removed' }), null);
    assert.equal(scannerUndoCopy({ state: 'saved', data: { status: 'undone' } }), null);
    assert.deepEqual(scannerUndoCopy({ state: 'refused', code: 'changed_since' }), { title: 'Not undone', description: 'It changed since, so it was not undone.' });
    assert.equal(scannerUndoCopy({ state: 'queued' })?.title, 'Undo saved on this device');
  });
});

describe('scanner answers on screen', () => {
  const milk = [{ name: 'Milk', quantity: 1 }];

  test('a scan add the server applied is saved (created or merged); one waiting is "Saved, will sync"; a refusal fails', async () => {
    let saved: unknown = null;
    const [created] = scannedAddOutcomes(milk, { state: 'saved', data: { status: 'added', listId: 'l', items: [{ itemId: 'i1', name: 'Milk', created: true, category: 'Dairy', pendingCategory: true }] } }, { onSaved: (items) => { saved = items; } });
    assert.deepEqual([created.state, created.merged, created.itemId, created.category], ['saved', false, 'i1', 'Dairy']);
    assert.equal(await created.settled, 'saved');
    assert.ok(saved);
    const [merged] = scannedAddOutcomes(milk, { state: 'saved', data: { status: 'added', listId: 'l', items: [{ itemId: 'i0', name: 'milk', created: false }] } });
    assert.deepEqual([merged.state, merged.merged, merged.name], ['saved', true, 'milk']);
    const [queued] = scannedAddOutcomes(milk, { state: 'queued' });
    assert.equal(queued.state, 'stored-locally');
    const [refused] = scannedAddOutcomes(milk, { state: 'refused', code: 'forbidden' });
    assert.equal(refused.state, 'failed');
    assert.ok(refused.error instanceof ScannerAddError);
    const [gone] = scannedAddOutcomes(milk, { state: 'saved', data: { status: 'gone', listId: 'l' } });
    assert.equal(gone.state, 'failed');
    assert.match((gone.error as Error).message, /removed/);
  });

  test('the station lines and toasts follow the server answer', () => {
    assert.equal(usedUpAnswerLine({ status: 'used', name: 'Beans', remaining: 2, askAddToList: false }), 'Used one Beans. 2 left.');
    assert.equal(usedUpAnswerLine({ status: 'used', name: 'Beans', remaining: 0, askAddToList: true }), 'Used the last Beans.');
    assert.equal(usedUpAnswerLine({ status: 'not_stocked', name: 'Beans' }), 'Beans is not in the pantry.');
    assert.match(usedUpAnswerLine({ status: 'needs_phone', name: 'Beans' }), /Pantry page/);
    assert.equal(restockAnswerLine({ status: 'restocked', name: 'Beans', created: false }), 'One more Beans in the pantry.');
    assert.equal(restockAnswerLine({ status: 'restocked', name: 'Beans', created: true }), 'Beans is in the pantry (1).');
    assert.equal(addAnswerCopy('Milk', 'Groceries', { state: 'saved', data: { status: 'added', items: [{ name: 'Milk', created: true }] } }).description, 'Milk is on Groceries.');
    assert.equal(addAnswerCopy('Milk', 'Groceries', { state: 'saved', data: { status: 'added', items: [{ name: 'milk', created: false }] } }).description, 'milk was already on Groceries; it now needs 1 more.');
    assert.equal(addAnswerCopy('Milk', 'Groceries', { state: 'saved', data: { status: 'gone' } }).title, 'Not added');
    assert.equal(addAnswerCopy('Milk', 'Groceries', { state: 'queued' }).title, 'Saved, will sync');
  });
});

describe('scanner queue: review fixes (EH-23)', () => {
  const never = new Promise<never>(() => undefined);

  test('an addition waiting on this device\'s own unsettled writes (a list still on its way) is not sent: it stays queued, never sent, and goes once they settle', async () => {
    assert.equal(await settlesWithin(Promise.resolve(), 50), true);
    assert.equal(await settlesWithin(Promise.reject(new Error('cleared')), 50), true, 'a rejected wait is settled');
    assert.equal(await settlesWithin(never, 10), false);
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    let ownWrites: Promise<unknown> = never;
    // As scanner-client's send: the list must reach the server before the addition.
    const send: ScannerSender = async (entry, options) => {
      if (!(await settlesWithin(ownWrites, 10))) throw new Error('scanner-own-writes-pending');
      return server.send(entry, options);
    };
    await enqueueIntent(store, add(1), lock);
    const first = await syncScannerQueue({ store, send, session: SAM, now: () => T0.getTime() + 1000, lock });
    assert.equal(first.results.get(uuid(1))?.outcome, 'retry');
    assert.equal(server.sent.length, 0, 'the server never answered "gone" for it');
    assert.equal((await store.all()).length, 1, 'still queued');
    ownWrites = Promise.resolve();
    const second = await syncScannerQueue({ store, send, session: SAM, now: () => T0.getTime() + 60_000, lock });
    assert.equal(second.results.get(uuid(1))?.outcome, 'delete');
    assert.equal(server.quantities.get('Milk'), 1);
  });

  test('sign-out stops a hung send at once: the lock is free, the purge removes everything and nothing comes back', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const signal = createStopSignal();
    await enqueueIntent(store, add(1), lock);
    await enqueueIntent(store, add(2, SAM, new Date(T0.getTime() + 1)), lock);
    let calls = 0;
    const since = signal.generation();
    const sync = syncScannerQueue({
      store,
      send: async () => { calls += 1; return signal.race(never, since); },
      session: SAM,
      now: () => T0.getTime() + 1000,
      lock,
      stopped: () => signal.stoppedSince(since),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    signal.stop();
    const started = Date.now();
    const purged = await forgetIntents(store, null, lock);
    assert.ok(Date.now() - started < 1000, 'the purge did not wait for the request limit');
    const report = await sync;
    assert.equal(calls, 1, 'the next entry was not sent after the stop');
    assert.equal(report.results.has(uuid(1)), false, 'a forgotten scan\'s answer is not reported');
    assert.equal(purged, 2);
    assert.equal((await store.all()).length, 0, 'the stopped send did not put its entry back');
    await assert.rejects(signal.race(Promise.resolve(1), since), new RegExp(SCANNER_STOPPED));
    assert.equal(await signal.race(Promise.resolve(1), signal.generation()), 1, 'a sync started after the stop runs normally');
  });

  test('a queue change in one tab is told to the other tabs once (no echo back)', () => {
    type Listener = () => void;
    const tabs: Array<{ listeners: Listener[]; posted: number }> = [{ listeners: [], posted: 0 }, { listeners: [], posted: 0 }];
    const channelOf = (index: number) => ({
      postMessage: () => { tabs[index].posted += 1; tabs.forEach((tab, other) => { if (other !== index) tab.listeners.forEach((listener) => listener()); }); },
      addEventListener: (_type: 'message', listener: Listener) => { tabs[index].listeners.push(listener); },
    });
    const a = createChangeHub(channelOf(0));
    const b = createChangeHub(channelOf(1));
    let seenA = 0;
    let seenB = 0;
    a.subscribe(() => { seenA += 1; });
    const stop = b.subscribe(() => { seenB += 1; });
    a.emit();
    assert.deepEqual([seenA, seenB, tabs[0].posted, tabs[1].posted], [1, 1, 1, 0]);
    stop();
    a.emit();
    assert.equal(seenB, 1);
    const alone = createChangeHub(null);
    let seen = 0;
    alone.subscribe(() => { seen += 1; });
    alone.emit();
    assert.equal(seen, 1);
  });

  test('an addition answered late (or synced later) with items under Other is categorised; one answered in time or refused is not', () => {
    const entry = add(1);
    const added = { ok: true, data: { status: 'added', listId: 'groceries', items: [
      { itemId: 'i1', name: 'Quinoa', created: true, pendingCategory: true },
      { itemId: 'i2', name: 'Milk', created: true, category: 'Dairy' },
      { itemId: 'i3', name: 'Bread', created: false },
    ] } };
    const results = new Map([
      [uuid(1), { entry, outcome: 'delete', result: added }],
      [uuid(2), { entry: add(2), outcome: 'delete', result: added }],
      [uuid(3), { entry: add(3), outcome: 'drop', result: { ok: false } }],
      [uuid(4), { entry: add(4), outcome: 'delete', result: { ok: true, data: { status: 'gone', listId: 'groceries' } } }],
    ]);
    assert.deepEqual(lateAddsToCategorize(results, new Set([uuid(2)])), [
      { uid: 'sam', householdId: 'h1', listId: 'groceries', items: [{ itemId: 'i1', name: 'Quinoa' }] },
    ]);
  });

  test('a scan held only by this page (no IndexedDB) stays pending with the keep-open warning until its answer comes', async () => {
    const milk = [{ name: 'Milk', quantity: 1 }];
    let answer!: (value: ScannedAddAnswer) => void;
    const final = new Promise<ScannedAddAnswer>((resolve) => { answer = resolve; });
    const [held] = scannedAddOutcomes(milk, { state: 'queued', durable: false, final });
    assert.equal(held.state, 'sending', 'never "Saved, will sync"');
    assert.equal(held.note, KEEP_PAGE_OPEN);
    const [stored] = scannedAddOutcomes(milk, { state: 'queued', durable: true });
    assert.equal(stored.state, 'stored-locally');

    const pending: string[] = [];
    const reported: string[] = [];
    const run = addScannedProduct({ name: 'Milk', quantity: 1 }, { barcode: '5000000000001' }, {
      add: async () => scannedAddOutcomes(milk, { state: 'queued', durable: false, final }),
      report: (outcomes) => outcomes.forEach((outcome) => reported.push(outcome.state)),
      fail: () => assert.fail('not a failure'),
      pending: (status) => pending.push(status),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(reported.length, 0, 'not reported saved while only this page holds it');
    assert.match(pending[0], /Still sending/);
    assert.ok(pending[0].endsWith(KEEP_PAGE_OPEN));
    answer({ state: 'saved', data: { status: 'added', listId: 'l', items: [{ itemId: 'i1', name: 'Milk', created: true }] } });
    assert.equal(await run, 'saved');
    assert.deepEqual(reported, ['saved']);

    const [refusedLater] = scannedAddOutcomes(milk, { state: 'queued', durable: false, final: Promise.resolve({ state: 'refused', code: 'forbidden' }) });
    assert.equal(await refusedLater.settled, 'failed');
    assert.equal(addAnswerCopy('Milk', 'Groceries', { state: 'queued', durable: false }).title, 'Waiting to send');
    assert.match(addAnswerCopy('Milk', 'Groceries', { state: 'queued', durable: false }).description, /Keep this page open/);
    assert.equal(addAnswerCopy('Milk', 'Groceries', { state: 'queued', durable: true }).title, 'Saved, will sync');
    assert.equal(scannerUndoCopy({ state: 'queued', durable: false })?.title, 'Undo waiting to send');
  });

  test('a saved product with a legacy photo is still added, without a photo the server would refuse', () => {
    const entries = [{ name: 'Milk', quantity: 1, size: 1, sizeUnit: 'l' as const }];
    const legacy = scannerAddIntent({ householdId: 'h1', listId: 'groceries', entries, barcode: '5000000000001', imageUrl: 'https://example.com/old-photo.jpg', selectedCategory: 'Dairy' });
    assert.deepEqual(legacy, { listId: 'groceries', entries: [{ name: 'Milk', quantity: 1, size: 1, sizeUnit: 'l' }], barcode: '5000000000001', selectedCategory: 'Dairy', categorize: 'later' });
    const off = 'https://images.openfoodfacts.org/images/products/500/0000/000001/front.jpg';
    assert.equal(scannerAddIntent({ householdId: 'h1', listId: 'groceries', entries, imageUrl: off }).imageUrl, off);
    assert.equal('imageUrl' in scannerAddIntent({ householdId: 'h1', listId: 'groceries', entries, imageUrl: null }), false);
  });
});

describe('scanner sends: the token step is stoppable too (EH-23)', () => {
  const later = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  };

  test('a sign-out while the sign-in token is still coming ends the send at once, and the action is never called, even when the token arrives', async () => {
    const signal = createStopSignal();
    const token = later<string>();
    let invoked = 0;
    const since = signal.generation();
    const sending = stoppableSend(signal, since, 20_000, () => token.promise, async () => { invoked += 1; return 'sent'; });
    signal.stop();
    await assert.rejects(sending, new RegExp(SCANNER_STOPPED));
    token.resolve('a-still-valid-token');
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(invoked, 0);
  });

  test('a token that never comes is a send without an answer at the limit; the action is never called', async () => {
    const signal = createStopSignal();
    let invoked = 0;
    await assert.rejects(
      stoppableSend(signal, signal.generation(), 10, () => new Promise<string>(() => undefined), async () => { invoked += 1; return 'sent'; }),
      new RegExp(SCANNER_SEND_TIMEOUT),
    );
    assert.equal(invoked, 0);
  });

  test('a send started after a stop prepares nothing; one not stopped calls the action once with the token', async () => {
    const signal = createStopSignal();
    const before = signal.generation();
    signal.stop();
    let prepared = 0;
    await assert.rejects(stoppableSend(signal, before, 1000, async () => { prepared += 1; return 't'; }, async () => 'sent'), new RegExp(SCANNER_STOPPED));
    assert.equal(prepared, 0);
    const tokens: string[] = [];
    assert.equal(await stoppableSend(signal, signal.generation(), 1000, async () => 't2', async (token) => { tokens.push(token); return 'sent'; }), 'sent');
    assert.deepEqual(tokens, ['t2']);
  });

  test('sign-out during a pending token refresh: the queue is free at once, the purge removes the scan and nothing reaches the server', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const signal = createStopSignal();
    const token = later<string>();
    await enqueueIntent(store, add(1), lock);
    const reached: string[] = [];
    const since = signal.generation();
    const sync = syncScannerQueue({
      store,
      send: (entry) => stoppableSend(signal, since, 20_000, () => token.promise, async () => { reached.push(entry.serverOpId); return { ok: true, data: { status: 'added' } } as SendResult; }),
      session: SAM,
      now: () => T0.getTime() + 1000,
      lock,
      stopped: () => signal.stoppedSince(since),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    signal.stop();
    const started = Date.now();
    assert.equal(await forgetIntents(store, null, lock), 1);
    assert.ok(Date.now() - started < 1000, 'the purge did not wait for the token');
    await sync;
    token.resolve('a-still-valid-token');
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(reached, [], 'the forgotten scan never reached the server');
    assert.equal((await store.all()).length, 0);
  });
});

describe('scanner sends: every operation waits for this device\'s own writes (EH-23)', () => {
  test('a Used up queued after offline Pantry edits is not sent before those edits reach the server; it stays queued and goes once they have', async () => {
    for (const capability of ['shopping.add', 'shopping.add.undo', 'pantry.useUp', 'pantry.useUp.undo', 'pantry.restock', 'pantry.restock.undo', 'library.save'] as const) {
      assert.equal(waitsForOwnWrites(capability), true, capability);
    }
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    const used = createScannerIntent({ opId: uuid(7), kind: 'action', capability: 'pantry.useUp', ...SAM, intent: { barcode: '5000000000001', name: 'Beans' } }, T0);
    await enqueueIntent(store, used, lock);
    // The Pantry page's batch write (saveBatch / changePackagesTogether) is still queued.
    let pantryWrites: Promise<unknown> = new Promise(() => undefined);
    let tokens = 0;
    const send: ScannerSender = async (entry, options) => {
      await prepareSend(entry.capability, { ownWrites: () => pantryWrites, token: async () => { tokens += 1; return 't'; }, waitMs: 10 });
      return server.send(entry, options);
    };
    const first = await syncScannerQueue({ store, send, session: SAM, now: () => T0.getTime() + 1000, lock });
    assert.equal(first.results.get(uuid(7))?.outcome, 'retry');
    assert.deepEqual([server.sent.length, tokens], [0, 0], 'the server never read the older pantry for it');
    assert.equal((await store.all()).length, 1, 'kept, not recorded as "not stocked" and dropped');
    await assert.rejects(prepareSend('pantry.restock', { ownWrites: () => new Promise(() => undefined), token: async () => 't', waitMs: 10 }), new RegExp(SCANNER_OWN_WRITES_PENDING));
    pantryWrites = Promise.resolve();
    const second = await syncScannerQueue({ store, send, session: SAM, now: () => T0.getTime() + 60_000, lock });
    assert.equal(second.results.get(uuid(7))?.outcome, 'delete');
    assert.deepEqual(server.sent.map((sent) => sent.capability), ['pantry.useUp']);
  });
});

describe('scanner queue: storing never waits for sending (EH-23)', () => {
  const later = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  };
  const quickly = async <T,>(work: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} waited for the send`)), 500); })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  test('a new scan is stored at once while a slow send is in flight, and the next sync sends it', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const answer = later<SendResult>();
    const sent: string[] = [];
    await enqueueIntent(store, add(1), lock);
    const sync = syncScannerQueue({
      store,
      send: async (entry) => { sent.push(entry.serverOpId); return entry.serverOpId === uuid(1) ? answer.promise : { ok: true, data: { status: 'added' } }; },
      session: SAM,
      now: () => T0.getTime() + 1000,
      lock,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(sent, [uuid(1)], 'the first send is in flight');
    await quickly(enqueueIntent(store, add(2, SAM, new Date(T0.getTime() + 1)), lock), 'storing a new scan');
    assert.ok(await store.get(uuid(2)), 'the new scan is stored (it survives a reload)');
    // Never sent yet: its Undo still removes it locally, without waiting either.
    await quickly(enqueueIntent(store, add(3, SAM, new Date(T0.getTime() + 2)), lock), 'storing another');
    assert.equal(await quickly(removeIfNeverSent(store, uuid(3), lock), 'removing a never-sent scan'), true);
    answer.resolve({ ok: true, data: { status: 'added' } });
    const report = await sync;
    // Left to the sync of the page that stored it (its answer goes to that page).
    assert.deepEqual(sent, [uuid(1)]);
    assert.equal(report.sent, 1);
    assert.equal(report.results.has(uuid(2)), false);
    assert.equal(report.waiting, 1);
    const next = await syncScannerQueue({ store, send: async (entry) => { sent.push(entry.serverOpId); return { ok: true, data: { status: 'added' } }; }, session: SAM, now: () => T0.getTime() + 1000, lock });
    assert.equal(next.results.get(uuid(2))?.outcome, 'delete');
    assert.deepEqual(sent, [uuid(1), uuid(2)]);
    assert.equal((await store.all()).length, 0);
  });

  test('forgetting during a slow send does not wait for it, and the send\'s outcome never puts the entry back', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const answer = later<SendResult>();
    await enqueueIntent(store, add(1), lock);
    const sync = syncScannerQueue({ store, send: () => answer.promise, session: SAM, now: () => T0.getTime() + 1000, lock });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(await quickly(forgetIntents(store, null, lock), 'forgetting'), 1);
    answer.resolve({ ok: false, code: 'unavailable' });
    const report = await sync;
    assert.equal((await store.all()).length, 0, 'not put back for a retry');
    assert.equal(report.results.size, 0);
  });

  test('storing the same scan again during its send is refused and leaves it in flight (its Undo is not a local removal)', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const answer = later<SendResult>();
    await enqueueIntent(store, add(1), lock);
    const sync = syncScannerQueue({ store, send: () => answer.promise, session: SAM, now: () => T0.getTime() + 1000, lock });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(quickly(enqueueIntent(store, add(1), lock), 'storing it again'));
    assert.equal((await store.get(uuid(1)))?.sendState, 'inflight');
    assert.equal(await removeIfNeverSent(store, uuid(1), lock), false);
    answer.resolve({ ok: true, data: { status: 'added' } });
    assert.equal((await sync).results.get(uuid(1))?.outcome, 'delete');
  });

  test('two syncs never send at once; each entry once', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const server = fakeServer();
    let inFlight = 0;
    let most = 0;
    const send: ScannerSender = async (entry, options) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return server.send(entry, options);
    };
    for (const n of [1, 2, 3]) await enqueueIntent(store, add(n, SAM, new Date(T0.getTime() + n)), lock);
    await Promise.all([1, 2].map(() => syncScannerQueue({ store, send, session: SAM, now: () => T0.getTime() + 1000, lock })));
    assert.equal(most, 1);
    assert.deepEqual(server.sent.map((sent) => sent.serverOpId), [uuid(1), uuid(2), uuid(3)]);
  });
});
