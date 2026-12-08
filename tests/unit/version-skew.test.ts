import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error';
import {
  SKEW_RELOAD_MIN_GAP_MS,
  SOFT_BUSY_REASONS,
  decideSkewReload,
  tabletAbandoned,
  installVersionSkewDetector,
  isServerActionRequest,
  isVersionSkewError,
  isVersionSkewResponse,
  noteIfVersionSkew,
  onVersionSkew,
  parseSkewReloadAt,
  reportVersionSkew,
  resetVersionSkewForTests,
  skewReloadWaitMs,
  versionSkewDetected,
} from '../../src/lib/shell/version-skew';
import { memoryStore, withNamedLock } from '../../src/lib/devices/device-store';
import { createQueuedAction, enqueue, neverSent, syncQueue, type QueuedDeviceAction, type SendResult } from '../../src/lib/devices/offline-queue';
import {
  MAX_ANSWERED_FAILURES,
  createPageOnlyHold,
  createScannerIntent,
  enqueueIntent,
  neverSent as scannerNeverSent,
  syncScannerQueue,
  type QueuedScannerIntent,
  type SendResult as ScannerSendResult,
} from '../../src/lib/scanner/personal-queue';
import { performAction, runUndo, type PerformDeps } from '../../src/lib/devices/undo-flow';
import type { UndoJournalEntry } from '../../src/lib/devices/undo-journal';
import { isEditingNow } from '../../src/components/shell/skew-recovery';
import { createSavedRelease, noteTyped, releaseTyped } from '../../src/lib/shell/drafts';
import { isShellBusy, markBusy, resetShellBusyForTests, shellBusyReasons } from '../../src/lib/shell/busy';

// EH-2: deploy version skew. A page loaded before a deploy calls server actions the new server
// does not know: Next answers 409 with x-nextjs-action-not-found: 1 before running anything, and
// the client rejects with UnrecognizedActionError. Skew is classified, never counted as a real
// refusal, queued work is kept untouched, and the page reloads when safe, at most once per gap.

// What Next 16.4's client throws for that answer (server-action-reducer.js).
const nextSkewError = () => new UnrecognizedActionError('Server Action "400890264cccb043c44512ec4c6c632c21f790d011" was not found on the server. \nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action');

afterEach(() => resetVersionSkewForTests());

describe('version skew: classification', () => {
  it('recognizes Next\'s UnrecognizedActionError, by name or message', () => {
    assert.equal(isVersionSkewError(nextSkewError()), true);
    const renamed = new Error('Server Action "abc" was not found on the server. \nRead more: ...');
    assert.equal(isVersionSkewError(renamed), true, 'message alone (a bundle that lost the class name)');
    const named = new Error('x');
    named.name = 'UnrecognizedActionError';
    assert.equal(isVersionSkewError(named), true);
  });

  it('is not fooled by other failures', () => {
    for (const other of [new Error('Failed to fetch'), new TypeError('NetworkError when attempting to fetch resource.'), new Error('scanner-session-changed'), { message: 'An unexpected response was received from the server.' }, null, undefined, 'Server Action', 409]) {
      assert.equal(isVersionSkewError(other), false, String(other));
    }
  });

  it('a skew answer is 409 with Next\'s header; a server action call carries Next-Action', () => {
    const response = (status: number, header: string | null) => ({ status, headers: { get: (name: string) => (name === 'x-nextjs-action-not-found' ? header : null) } });
    assert.equal(isVersionSkewResponse(response(409, '1')), true);
    assert.equal(isVersionSkewResponse(response(409, null)), false, 'another conflict');
    assert.equal(isVersionSkewResponse(response(400, '1')), false, 'a malformed id is not skew');
    assert.equal(isVersionSkewResponse(response(200, null)), false);
    assert.equal(isServerActionRequest({ method: 'POST', headers: { Accept: 'text/x-component', 'next-action': 'abc' } }), true);
    assert.equal(isServerActionRequest({ method: 'POST', headers: new Headers({ 'Next-Action': 'abc' }) }), true);
    assert.equal(isServerActionRequest({ method: 'POST', headers: [['Next-Action', 'abc']] }), true);
    assert.equal(isServerActionRequest({ method: 'POST', headers: { 'content-type': 'application/json' } }), false);
    assert.equal(isServerActionRequest({ method: 'GET', headers: { 'next-action': 'abc' } }), false);
    assert.equal(isServerActionRequest(undefined), false);
  });
});

describe('version skew: the page-wide signal', () => {
  it('is reported once; late listeners hear it at once; noteIfVersionSkew reports only skew', () => {
    const heard: string[] = [];
    onVersionSkew(() => heard.push('early'));
    assert.equal(noteIfVersionSkew(new Error('Failed to fetch')), false);
    assert.equal(versionSkewDetected(), false);
    assert.equal(noteIfVersionSkew(nextSkewError()), true);
    reportVersionSkew();
    assert.equal(versionSkewDetected(), true);
    onVersionSkew(() => heard.push('late'));
    assert.deepEqual(heard, ['early', 'late']);
  });

  it('the fetch detector reports a 409 skew answer to a server action, and passes everything through untouched', async () => {
    const answers: Response[] = [
      new Response('ok', { status: 200 }),
      new Response('Server Action unavailable.', { status: 409, headers: { 'x-nextjs-action-not-found': '1' } }),
      new Response('Server Action unavailable.', { status: 409, headers: { 'x-nextjs-action-not-found': '1' } }),
    ];
    const calls: unknown[] = [];
    const target = { fetch: async (input: RequestInfo | URL, init?: RequestInit) => { calls.push([input, init]); return answers.shift()!; } };
    installVersionSkewDetector(target);
    installVersionSkewDetector(target);
    const first = await target.fetch('', { method: 'POST', headers: { 'next-action': 'abc' }, body: '[]' });
    assert.equal(first.status, 200);
    assert.equal(versionSkewDetected(), false);
    // A 409 to something that is not a server action is not skew.
    const other = await target.fetch('/api/thing', { method: 'POST', headers: { 'content-type': 'application/json' } });
    assert.equal(other.status, 409);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(versionSkewDetected(), false);
    const skewed = await target.fetch('', { method: 'POST', headers: { 'next-action': 'abc' }, body: '[]' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(versionSkewDetected(), true);
    assert.equal(await skewed.text(), 'Server Action unavailable.', 'the body is left for the caller');
    assert.equal(calls.length, 3, 'wrapped once, each call sent once');
  });
});

describe('version skew: the reload guard', () => {
  const NOW = Date.parse('2026-12-08T01:36:28Z');
  const base = { skew: true, lastReloadAt: null, now: NOW, busy: false, editing: false, resting: true, online: true, recentCrashes: 0 };

  it('reloads when skew is seen and it is safe', () => {
    assert.equal(decideSkewReload(base), 'reload');
    assert.equal(decideSkewReload({ ...base, skew: false }), 'none');
  });

  it('waits while busy, typing or a dialog is open, not resting (tablet), or offline', () => {
    assert.equal(decideSkewReload({ ...base, busy: true }), 'wait');
    assert.equal(decideSkewReload({ ...base, editing: true }), 'wait');
    assert.equal(decideSkewReload({ ...base, resting: false }), 'wait');
    assert.equal(decideSkewReload({ ...base, online: false }), 'wait');
  });

  it('at most one skew reload per gap, kept across reloads: never a loop', () => {
    const justReloaded = NOW - 5_000;
    assert.equal(decideSkewReload({ ...base, lastReloadAt: justReloaded }), 'none');
    assert.equal(decideSkewReload({ ...base, lastReloadAt: NOW - SKEW_RELOAD_MIN_GAP_MS + 1 }), 'none');
    assert.equal(decideSkewReload({ ...base, lastReloadAt: NOW - SKEW_RELOAD_MIN_GAP_MS }), 'reload');
    assert.equal(skewReloadWaitMs(justReloaded, NOW), SKEW_RELOAD_MIN_GAP_MS - 5_000);
    assert.equal(skewReloadWaitMs(null, NOW), 0);
    // A stored time far in the future is a clock that went back: it no longer holds.
    assert.equal(skewReloadWaitMs(NOW + 2 * SKEW_RELOAD_MIN_GAP_MS, NOW), 0);
    assert.equal(decideSkewReload({ ...base, lastReloadAt: NOW + 60_000 }), 'none', 'a little ahead still counts');
  });

  it('never after repeated crashes in this tab', () => {
    assert.equal(decideSkewReload({ ...base, recentCrashes: 2 }), 'none');
    assert.equal(decideSkewReload({ ...base, recentCrashes: 1 }), 'reload');
  });

  it('reads the stored time strictly', () => {
    assert.equal(parseSkewReloadAt(String(NOW)), NOW);
    for (const bad of [null, undefined, '', 'yesterday', '-5', '1e12', '12.5', '9'.repeat(20)]) assert.equal(parseSkewReloadAt(bad), null, String(bad));
  });
});

// ---------------------------------------------------------------------------
// The queues: skew keeps the entry exactly as it was, and the resend after reload applies once.
// ---------------------------------------------------------------------------

const T0 = Date.parse('2026-12-08T01:30:00Z');
const SESSION = { householdId: 'H', deviceId: 'D'.repeat(20), generation: 2 };
const noLock = <R,>(work: () => Promise<R>) => work();

/** A server with the op ledger: an opId applies once; `skew` answers like a newer deployment. */
function deviceServer() {
  const applied = new Map<string, number>();
  let skew = true;
  const sent: string[] = [];
  return {
    applied,
    sent,
    deploy: () => { skew = false; },
    send: async (entry: QueuedDeviceAction): Promise<SendResult> => {
      sent.push(entry.opId);
      if (skew) throw nextSkewError();
      applied.set(entry.opId, (applied.get(entry.opId) ?? 0) + 1);
      return { ok: true };
    },
  };
}

describe('tablet queue: version skew (EH-2)', () => {
  it('keeps the entry exactly as before the send, stops, and sends it once after the reload', async () => {
    const store = memoryStore<QueuedDeviceAction>();
    const make = (n: number) => createQueuedAction({ opId: randomUUID(), kind: 'action', ...SESSION, capability: 'chores.complete', actorUid: 'mia', actorName: 'Mia', intent: { choreId: `c${n}` } }, new Date(T0 + n));
    const first = make(1);
    const second = make(2);
    await enqueue(store, first, noLock);
    await enqueue(store, second, noLock);
    const server = deviceServer();
    const results: string[] = [];
    const report = await syncQueue({ store, session: SESSION, now: () => T0 + 60_000, lock: noLock, send: server.send, onResult: (_entry, outcome) => { results.push(outcome); } });
    assert.equal(report.skew, true);
    assert.deepEqual(report.dropped, [], 'never dropped');
    assert.equal(report.waiting, 2);
    assert.deepEqual(server.sent, [first.opId], 'later entries never overtake it, and nothing more is sent');
    assert.deepEqual(results, [], 'no outcome: not an answer');
    assert.deepEqual(await store.get(first.opId), first, 'put back exactly: still never sent, no attempt, no backoff');
    assert.equal(neverSent((await store.get(first.opId))!), true);
    assert.equal(versionSkewDetected(), true, 'the page is told');
    // Many skew rounds change nothing (no attempts, no backoff growth, nothing dropped).
    for (let round = 0; round < 10; round += 1) await syncQueue({ store, session: SESSION, now: () => T0 + 61_000 + round, lock: noLock, send: server.send });
    assert.deepEqual(await store.get(first.opId), first);
    // After the reload onto the new build: each sent once, applied once.
    server.deploy();
    const after = await syncQueue({ store, session: SESSION, now: () => T0 + 120_000, lock: noLock, send: server.send });
    assert.equal(after.skew, false);
    assert.equal(after.deleted, 2);
    assert.deepEqual([...server.applied.values()], [1, 1]);
    assert.deepEqual(await store.all(), []);
  });

  it('an entry already uncertain (an earlier send without an answer) stays uncertain', async () => {
    const store = memoryStore<QueuedDeviceAction>();
    const entry = createQueuedAction({ opId: randomUUID(), kind: 'action', ...SESSION, capability: 'pets.feed', actorUid: 'mia', actorName: 'Mia', intent: {} }, new Date(T0));
    const uncertain = { ...entry, attempts: 1, sendState: 'uncertain' as const, lastError: 'failed' as const, nextAttemptAt: T0 + 5_000 };
    await store.put(uncertain);
    const server = deviceServer();
    await syncQueue({ store, session: SESSION, now: () => T0 + 60_000, lock: noLock, send: server.send });
    assert.deepEqual(await store.get(entry.opId), uncertain);
  });
});

const lock = <R,>(work: () => Promise<R>) => withNamedLock('test-version-skew', work, null);
const SAM = { uid: 'sam', householdId: 'h1' };

describe('personal scanner queue: version skew (EH-2)', () => {
  it('is never counted toward MAX_ANSWERED_FAILURES or dropped, and the entry stays never sent', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const entry = createScannerIntent({ opId: randomUUID(), kind: 'action', capability: 'shopping.add', ...SAM, intent: { listId: 'groceries', entries: [{ name: 'Milk', quantity: 1 }] } }, new Date(T0));
    await enqueueIntent(store, entry, lock);
    let skew = true;
    let applied = 0;
    const send = async (): Promise<ScannerSendResult> => {
      if (skew) throw nextSkewError();
      applied += 1;
      return { ok: true, data: { added: 1 } };
    };
    for (let round = 0; round < MAX_ANSWERED_FAILURES * 3; round += 1) {
      const report = await syncScannerQueue({ store, send, session: SAM, now: () => T0 + 1_000 * (round + 1), lock });
      assert.equal(report.skew, true);
      assert.deepEqual(report.dropped, []);
      assert.equal(report.results.size, 0, 'not an answer');
    }
    const kept = (await store.get(entry.opId))!;
    assert.deepEqual(kept, entry, 'exactly as stored: no attempts, no answered failures, no backoff');
    assert.equal(scannerNeverSent(kept), true, 'Undo can still remove it locally');
    skew = false;
    const after = await syncScannerQueue({ store, send, session: SAM, now: () => T0 + 60_000, lock });
    assert.equal(after.results.get(entry.opId)?.outcome, 'delete');
    assert.equal(applied, 1, 'sent once after recovery');
    assert.deepEqual(await store.all(), []);
  });
});

describe('a live tablet action refused for version skew (EH-2)', () => {
  const deps = (over: Partial<PerformDeps>, log: string[]): PerformDeps => ({
    entry: { opId: randomUUID(), householdId: 'H', deviceId: 'D'.repeat(20), generation: 2, capability: 'chores.complete', actorUid: 'mia', label: 'Dishes' },
    undoable: true,
    record: async () => { log.push('record'); },
    step: async (event) => { log.push(`step:${event.type}${'queued' in event ? `:${event.queued}` : ''}`); },
    queueRefusal: null,
    enqueue: async (sent) => { log.push(`enqueue:${sent}`); },
    send: async () => { throw nextSkewError(); },
    undoableAnswer: () => true,
    online: true,
    now: () => T0,
    ...over,
  });

  it('waits in the queue never sent (not an unknown outcome) when it may queue', async () => {
    const log: string[] = [];
    const result = await performAction(deps({}, log));
    assert.deepEqual(result, { kind: 'queued', sent: false, skew: true });
    assert.ok(log.includes('enqueue:false'), log.join());
    assert.ok(!log.includes('enqueue:true'), 'never stored as possibly sent');
    assert.equal(versionSkewDetected(), true);
  });

  it('is journaled as queued never sent, so an Undo before the reload removes it locally', async () => {
    const recorded: UndoJournalEntry[] = [];
    const result = await performAction(deps({ record: async (entry) => { recorded.push(entry); } }, []));
    assert.equal(result.kind, 'queued');
    const last = recorded.at(-1)!;
    assert.equal(last.state, 'queued-unsent');
    let removed = 0;
    let sent = 0;
    const undo = await runUndo(last, {
      removeIfNeverSent: async () => { removed += 1; return true; },
      step: async () => undefined,
      enqueueUndo: async () => { sent += 1; },
      queueRefusal: null,
      authorize: async () => ({ actorUid: 'mia' }),
      send: async () => { sent += 1; return { ok: true, data: null } as never; },
      online: true,
      now: T0 + 1_000,
    });
    assert.deepEqual(undo, { kind: 'undone-locally' });
    assert.equal(removed, 1);
    assert.equal(sent, 0, 'neither the action nor its Undo is sent');
  });

  it('is refused with "try again" (nothing applied) when it can\'t queue', async () => {
    const log: string[] = [];
    const result = await performAction(deps({ queueRefusal: 'needs-pin' }, log));
    assert.deepEqual(result, { kind: 'refused', code: 'busy' });
    assert.ok(log.includes('step:refused'), log.join());
    assert.ok(!log.some((line) => line.startsWith('enqueue')));
  });

  it('a network failure is still an unknown outcome (unchanged)', async () => {
    const log: string[] = [];
    const result = await performAction(deps({ send: async () => { throw new TypeError('Failed to fetch'); } }, log));
    assert.deepEqual(result, { kind: 'queued', sent: true });
    assert.equal(versionSkewDetected(), false);
  });
});


describe('a reload waits for unsaved input (EH-2)', () => {
  const doc = (active: Partial<HTMLElement> | null, dialogOpen = false) => ({
    activeElement: active,
    querySelector: () => (dialogOpen ? {} : null),
  }) as unknown as Document;
  type Field = { tagName: string; type: string; isConnected: boolean; isContentEditable: boolean; textContent: string; value: string };
  const field = (over: Partial<Field> = {}): Field => ({ tagName: 'INPUT', type: 'text', isConnected: true, isContentEditable: false, textContent: '', value: '', ...over });
  /** Types `text` into `target` the way the input listener sees it. */
  const type = (typed: Map<never, string>, target: Field, text: string) => {
    if (target.isContentEditable) target.textContent = text;
    else target.value = text;
    noteTyped(target as never, typed as never);
  };
  const none = () => new Map() as never;

  it('holds while a field is focused or a dialog is open', () => {
    assert.equal(isEditingNow(doc({ tagName: 'TEXTAREA' } as never), none()), true);
    assert.equal(isEditingNow(doc({ tagName: 'INPUT', type: 'search' } as never), none()), true);
    assert.equal(isEditingNow(doc({ tagName: 'BUTTON' } as never), none()), false);
    assert.equal(isEditingNow(doc(null, true), none()), true);
  });

  it('holds while a typed draft stays in a field that lost focus (keyboard dismissed)', () => {
    const typed = new Map<never, string>();
    type(typed, field(), 'Buy milk');
    assert.equal(isEditingNow(doc({ tagName: 'BODY' } as never), typed as never), true);
    const notes = new Map<never, string>();
    type(notes, field({ tagName: 'TEXTAREA' }), 'a note');
    assert.equal(isEditingNow(doc(null), notes as never), true);
    const editable = new Map<never, string>();
    type(editable, field({ tagName: 'DIV', isContentEditable: true }), 'draft');
    assert.equal(isEditingNow(doc(null), editable as never), true);
  });

  it('lets go once the draft is cleared, the field leaves the page, or it is not a text field', () => {
    const typed = new Map<never, string>();
    const input = field();
    type(typed, input, 'Buy milk');
    type(typed, input, '   ');
    assert.equal(isEditingNow(doc(null), typed as never), false);
    const gone = field();
    type(typed, gone, 'Buy milk');
    gone.isConnected = false;
    assert.equal(isEditingNow(doc(null), typed as never), false);
    assert.equal(typed.size, 0, 'a field gone from the page is forgotten');
    type(typed, field({ type: 'checkbox' }), 'on');
    assert.equal(typed.size, 0, 'a checkbox is never a draft');
  });

  it('never lets go on a keypress or a submit attempt alone (Enter in a field without Enter-to-save)', () => {
    const typed = new Map<never, string>();
    const productName = field();
    type(typed, productName, 'Oat milk');
    // Enter, then focus moves away: the name is still unsaved and still holds the reload.
    assert.equal(isEditingNow(doc({ tagName: 'BODY' } as never), typed as never), true);
  });

  it('lets go once the form reports its input saved, even when the saved values stay in the fields (a profile save)', () => {
    const typed = new Map<never, string>();
    const name = field();
    const nickname = field();
    const elsewhere = field();
    type(typed, name, 'Sam');
    type(typed, nickname, 'S');
    type(typed, elsewhere, 'unsaved');
    const form = { contains: (node: unknown) => node === name || node === nickname };
    const saved = createSavedRelease((scope) => releaseTyped(scope, typed as never));
    saved(false, form as never);
    assert.equal(typed.size, 3, 'clean from the start: nothing was saved');
    saved(true, form as never);
    assert.equal(typed.size, 3, 'dirty: still unsaved');
    saved(false, form as never);
    assert.equal(name.value, 'Sam', 'still shown after the save');
    assert.equal(typed.size, 1, 'the saved form\'s fields are released');
    assert.equal(isEditingNow(doc(null), typed as never), true, 'a draft in another form still holds');
  });

  it('without a scope, a form turning clean releases nothing', () => {
    let released = 0;
    const saved = createSavedRelease(() => { released += 1; });
    saved(true, null);
    saved(false, null);
    assert.equal(released, 0);
  });

  it('lets go when the page replaces what was typed (saved and reset, cleared after a save)', () => {
    const typed = new Map<never, string>();
    const input = field();
    type(typed, input, 'Sam ');
    input.value = 'Sam';
    assert.equal(isEditingNow(doc(null), typed as never), false);
  });
});

describe('scans held only in memory hold an automatic reload (EH-2)', () => {
  afterEach(() => resetShellBusyForTests());

  it('keeps the shell busy while a page-only queue has entries, and lets go once it is empty', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    assert.equal(store.durable, false);
    const hold = createPageOnlyHold({ store, mark: markBusy });
    await hold.check();
    assert.equal(isShellBusy(), false, 'an empty queue holds nothing');
    const entry = createScannerIntent({ opId: randomUUID(), kind: 'action', uid: 'sam', householdId: 'H', capability: 'shopping.add', intent: { items: ['Milk'] } }, new Date(T0));
    await enqueueIntent(store, entry, (work) => work());
    await hold.check();
    await hold.check();
    assert.deepEqual(shellBusyReasons(), ['page-only-scan'], 'one mark, however often it checks');
    assert.equal(decideSkewReload({ skew: true, lastReloadAt: null, now: T0, busy: isShellBusy(), editing: false, resting: true, online: true, recentCrashes: 0 }), 'wait');
    await store.delete(entry.opId);
    await hold.check();
    assert.equal(isShellBusy(), false);
  });

  it('never holds for a durable queue (it survives the reload)', async () => {
    const store = { ...memoryStore<QueuedScannerIntent>(), durable: true };
    const entry = createScannerIntent({ opId: randomUUID(), kind: 'action', uid: 'sam', householdId: 'H', capability: 'shopping.add', intent: { items: ['Milk'] } }, new Date(T0));
    await store.put(entry);
    const hold = createPageOnlyHold({ store, mark: markBusy });
    await hold.check();
    assert.equal(isShellBusy(), false);
  });
});

describe('a wall tablet left alone recovers within its idle interval, draft or not (EH-2)', () => {
  const IDLE_MS = 120_000; // the default idle return (idle.homeAfterSec 120)
  const lastInputAt = T0;
  const base = { skew: true, lastReloadAt: null, online: true, recentCrashes: 0 };
  // An abandoned draft in quick add: a typed field (editing), its unsaved-input mark (busy), and
  // the quick add panel still open (not resting).
  const reasons = ['unsaved-input'];
  const at = (now: number) => decideSkewReload({
    ...base,
    now,
    busy: reasons.length > 0,
    editing: true,
    resting: false,
    abandoned: tabletAbandoned(lastInputAt, now, IDLE_MS),
    hardBusy: reasons.some((reason) => !SOFT_BUSY_REASONS.has(reason)),
  });

  it('waits while someone may still be using it, then reloads once its idle interval has passed', () => {
    assert.equal(at(T0 + 1_000), 'wait');
    assert.equal(at(T0 + IDLE_MS - 1), 'wait');
    assert.equal(at(T0 + IDLE_MS), 'reload');
  });

  it('still never reloads over a save in flight, offline, inside the guard or after repeated crashes', () => {
    const abandoned = { ...base, now: T0 + IDLE_MS, busy: true, editing: true, resting: false, abandoned: true };
    assert.equal(decideSkewReload({ ...abandoned, hardBusy: true }), 'wait', 'a save in flight');
    assert.equal(decideSkewReload({ ...abandoned, hardBusy: false, online: false }), 'wait');
    assert.equal(decideSkewReload({ ...abandoned, hardBusy: false, lastReloadAt: T0 + IDLE_MS - 1_000 }), 'none');
    assert.equal(decideSkewReload({ ...abandoned, hardBusy: false, recentCrashes: 2 }), 'none');
  });

  it('a touch, a key or typing starts the idle interval again', () => {
    assert.equal(tabletAbandoned(T0 + 100_000, T0 + IDLE_MS, IDLE_MS), false);
    assert.equal(tabletAbandoned(T0, T0 + IDLE_MS, IDLE_MS), true);
  });

  it('only an Undo toast and unsaved input are overridden; a save and page-only work are not', () => {
    assert.deepEqual([...SOFT_BUSY_REASONS].sort(), ['undo', 'unsaved-input']);
    assert.equal(SOFT_BUSY_REASONS.has('save'), false);
    assert.equal(SOFT_BUSY_REASONS.has('page-only-scan'), false);
  });
});
