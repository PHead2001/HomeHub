import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { MIN_IDLE_MS, QUIET_MS, startIdlePrefetch, type IdleDeadlineLike } from '../../src/lib/shell/idle-prefetch';
import { isFirstScreenReady, markFirstScreenReady, whenFirstScreenReady } from '../../src/lib/shell/first-screen';

// PF-4: routes are prefetched after the first screen is ready, one per idle moment, never
// while someone is using the page.

function harness() {
  let clock = 0;
  const idle: Array<(deadline: IdleDeadlineLike) => void> = [];
  const timers: Array<{ at: number; run: () => void }> = [];
  const fetched: string[] = [];
  const deps = {
    prefetch: (href: string) => { fetched.push(href); },
    requestIdle: (run: (deadline: IdleDeadlineLike) => void) => { idle.push(run); return () => { const i = idle.indexOf(run); if (i >= 0) idle.splice(i, 1); }; },
    later: (run: () => void, ms: number) => { const timer = { at: clock + ms, run }; timers.push(timer); return () => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); }; },
    now: () => clock,
  };
  const idleNow = (remaining = 50) => idle.shift()!({ didTimeout: false, timeRemaining: () => remaining });
  const advance = (ms: number) => {
    clock += ms;
    for (const timer of timers.filter((t) => t.at <= clock)) { timers.splice(timers.indexOf(timer), 1); timer.run(); }
  };
  return { deps, fetched, idle, timers, idleNow, advance };
}

describe('PF-4: idle route prefetching', () => {
  it('prefetches one route per idle callback, in order, each once', () => {
    const h = harness();
    startIdlePrefetch(['/shopping', '/pets', '/shopping', '/'], h.deps);
    assert.deepEqual(h.fetched, []);
    h.idleNow();
    assert.deepEqual(h.fetched, ['/shopping']);
    h.idleNow();
    h.idleNow();
    assert.deepEqual(h.fetched, ['/shopping', '/pets', '/']);
    assert.equal(h.idle.length, 0, 'nothing left to schedule');
  });

  it('waits while someone taps, types or scrolls, then carries on', () => {
    const h = harness();
    const run = startIdlePrefetch(['/chores', '/pets'], h.deps);
    h.advance(10);
    run.input();
    h.idleNow();
    assert.deepEqual(h.fetched, [], 'no prefetch within the quiet time after input');
    assert.equal(h.idle.length, 0);
    h.advance(QUIET_MS);
    h.idleNow();
    assert.deepEqual(h.fetched, ['/chores']);
  });

  it('skips an idle callback with too little time left, unless it timed out', () => {
    const h = harness();
    startIdlePrefetch(['/chores', '/pets'], h.deps);
    h.idleNow(MIN_IDLE_MS - 1);
    assert.deepEqual(h.fetched, []);
    h.advance(QUIET_MS);
    h.idle.shift()!({ didTimeout: true, timeRemaining: () => 0 });
    assert.deepEqual(h.fetched, ['/chores']);
  });

  it('stop cancels what is pending', () => {
    const h = harness();
    const run = startIdlePrefetch(['/chores'], h.deps);
    run.stop();
    assert.equal(h.idle.length, 0);
    assert.deepEqual(h.fetched, []);
  });

  it('first-screen readiness runs waiters once, and at once afterwards', () => {
    const order: string[] = [];
    const cancel = whenFirstScreenReady(() => order.push('cancelled'));
    whenFirstScreenReady(() => order.push('waiting'));
    cancel();
    assert.equal(isFirstScreenReady(), false);
    markFirstScreenReady();
    markFirstScreenReady();
    whenFirstScreenReady(() => order.push('after'));
    assert.deepEqual(order, ['waiting', 'after']);
  });

  it('header, tab bar and dashboard links leave prefetching to IdleRoutePrefetch', () => {
    const read = (path: string) => readFileSync(path, 'utf8');
    const header = read('src/components/header.tsx');
    assert.match(header, /<IdleRoutePrefetch hrefs=\{prefetchHrefs\} \/>/);
    const nav = header.slice(header.indexOf('function HeaderNav'), header.indexOf('export function Header'));
    assert.equal(nav.match(/<Link\s/g)?.length, nav.match(/prefetch=\{false\}/g)?.length);
    assert.match(read('src/components/mobile-tab-bar.tsx'), /<Link href=\{item\.href\} prefetch=\{false\}/);
    for (const name of ['bento-grid', 'living-house', 'home-status-card', 'one-tap', 'shopping-tick']) {
      const source = read(`src/components/dashboard/${name}.tsx`);
      assert.ok(/<Link\s/.test(source), name);
      assert.doesNotMatch(source, /<Link\s(?!prefetch=\{false\})/, `${name}: every Link opts out of viewport prefetch`);
    }
    assert.match(read('src/components/dashboard/dashboard.tsx'), /if \(!loading\) markFirstScreenReady\(\);/);
  });
});
