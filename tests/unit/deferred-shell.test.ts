import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadWhenOnline } from '../../src/lib/load-when-online';

// CI on PR 362: a deferred shell piece (the toast viewport, the outbox) whose code fails to load
// because the connection dropped right after the page loaded waits for the connection and loads
// then, instead of failing the render and taking the page down.
describe('deferred shell pieces load when the connection is back', () => {
  test('a failed load is retried on "online", once per event, until it loads', async () => {
    const listeners = new Set<() => void>();
    const events = {
      addEventListener: (_type: string, listener: () => void) => { listeners.add(listener); },
      removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener); },
    } as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>;
    let attempts = 0;
    const load = async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('ChunkLoadError');
      return 'Toaster';
    };
    let settled: string | null = null;
    void loadWhenOnline(load, events).then((value) => { settled = value; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(attempts, 1);
    assert.equal(settled, null, 'never rejects (no render error)');
    assert.equal(listeners.size, 1);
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

  test('every deferred piece uses it', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync('src/components/deferred-push-notification-manager.tsx', 'utf8');
    const dynamics = text.match(/dynamic\(/g) ?? [];
    const guarded = text.match(/dynamic\(\(\) => loadWhenOnline\(\(\) => import\(/g) ?? [];
    assert.ok(dynamics.length > 0);
    assert.equal(guarded.length, dynamics.length);
  });
});
