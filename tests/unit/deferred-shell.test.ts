import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { LOAD_RETRY_FIRST_MS, LOAD_RETRY_MAX_MS, loadWhenOnline, type LoadRetryEnvironment } from '../../src/lib/load-when-online';

/** A fake page: `online` listeners, the browser's onLine flag and timers fired by hand. */
const fakePage = (online: boolean) => {
  const listeners = new Set<() => void>();
  const timers = new Map<number, { run: () => void; ms: number }>();
  let next = 1;
  const environment: LoadRetryEnvironment = {
    events: {
      addEventListener: (_type: string, listener: () => void) => { listeners.add(listener); },
      removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener); },
    } as unknown as LoadRetryEnvironment['events'],
    online: () => page.online,
    setTimer: (run, ms) => { const id = next++; timers.set(id, { run, ms }); return id; },
    clearTimer: (id) => { timers.delete(id as number); },
  };
  const page = { online, listeners, timers, environment };
  return page;
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// CI on PR 362: a deferred shell piece (the toast viewport, the outbox) whose code fails to load
// because the connection dropped right after the page loaded waits for the connection and loads
// then, instead of failing the render and taking the page down.
describe('deferred shell pieces load when the connection is back', () => {
  test('a failed load is retried on "online", once per event, until it loads', async () => {
    const page = fakePage(false);
    const { listeners } = page;
    let attempts = 0;
    const load = async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('ChunkLoadError');
      return 'Toaster';
    };
    let settled: string | null = null;
    void loadWhenOnline(load, page.environment).then((value) => { settled = value; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(attempts, 1);
    assert.equal(settled, null, 'never rejects (no render error)');
    assert.equal(listeners.size, 1);
    assert.equal(page.timers.size, 0, 'offline: no timer, only the online event');
    for (const listener of [...listeners]) listener();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(attempts, 2);
    assert.equal(settled, null);
    assert.equal(listeners.size, 1, 'waits again');
    for (const listener of [...listeners]) listener();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(attempts, 3);
    assert.equal(settled, 'Toaster');
    assert.equal(listeners.size, 0);
  });

  test('already back online when the load failed: retried on a bounded, growing timer, and the event and timer never both retry (Codex review of PR 362)', async () => {
    const page = fakePage(true);
    let attempts = 0;
    const load = async () => {
      attempts += 1;
      if (attempts < 4) throw new Error('ChunkLoadError');
      return 'ScannerOutbox';
    };
    let settled: string | null = null;
    void loadWhenOnline(load, page.environment).then((value) => { settled = value; });
    await tick();
    assert.equal(attempts, 1);
    assert.deepEqual([...page.timers.values()].map((timer) => timer.ms), [LOAD_RETRY_FIRST_MS], 'no online event is coming: a timer');
    [...page.timers.values()][0].run();
    await tick();
    assert.equal(attempts, 2);
    assert.deepEqual([...page.timers.values()].map((timer) => timer.ms).slice(-1), [LOAD_RETRY_FIRST_MS * 2], 'the wait doubles');
    // The online event wins this round: its timer is cleared, so the load runs once.
    for (const listener of [...page.listeners]) listener();
    await tick();
    assert.equal(attempts, 3);
    assert.equal(page.timers.size, 1, 'the earlier timers were cleared');
    assert.equal(page.listeners.size, 1);
    [...page.timers.values()][0].run();
    await tick();
    assert.equal(attempts, 4);
    assert.equal(settled, 'ScannerOutbox');
    assert.equal(page.timers.size, 0);
    assert.equal(page.listeners.size, 0);
    assert.ok(LOAD_RETRY_MAX_MS >= LOAD_RETRY_FIRST_MS);
  });

  test('every deferred piece uses it', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync('src/components/deferred-push-notification-manager.tsx', 'utf8');
    const dynamics = text.match(/dynamic\(/g) ?? [];
    const guarded = text.match(/dynamic\(\(\) => loadWhenOnline\(\(\) => import\(/g) ?? [];
    assert.ok(dynamics.length > 0);
    assert.equal(guarded.length, dynamics.length);
  });
});
