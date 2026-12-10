import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  acquireDashboardSession, dashboardSession, dashboardSessionStore, dropIdleDashboardSessions, releaseDashboardSession, subscribeDashboardSession,
} from '../../src/lib/dashboard/dashboard-session';
import { applyAnswer, type ListenerSpec } from '../../src/lib/dashboard/dashboard-store';

// PF-5: the dashboard's store and listeners outlive the page for a while, so a return to
// Home shows its data at once and resubscribes nothing.

const spec = (id: string, key: string, log: string[]): ListenerSpec => ({
  id, key, start: () => {
    log.push(`start ${key}`);
    return () => log.push(`stop ${key}`);
  },
});
const answered = (context: string) => (store: ReturnType<typeof dashboardSessionStore>) =>
  applyAnswer(store, context, 'chores.open', 'chores', (raw) => ({ ...raw, openChores: [{ id: 'c1' }] }), { fromCache: false, at: 1 });

describe('dashboard session keep-alive', () => {
  it('a return within the linger keeps the data and the running listeners', async () => {
    const log: string[] = [];
    const first = acquireDashboardSession('ctx-a');
    first.set.sync([spec('chores.open', 'chores.open', log), spec('chores.today', 'chores.today|z|2026-12-10', log)]);
    first.update(answered('ctx-a'));
    releaseDashboardSession(first, 50);
    const again = acquireDashboardSession('ctx-a');
    assert.equal(again, first);
    assert.deepEqual(dashboardSessionStore('ctx-a').raw.openChores, [{ id: 'c1' }], 'shown at once');
    // The same specs again: nothing restarts. A new day restarts only the day-scoped query.
    again.set.sync([spec('chores.open', 'chores.open', log), spec('chores.today', 'chores.today|z|2026-12-10', log)]);
    again.set.sync([spec('chores.open', 'chores.open', log), spec('chores.today', 'chores.today|z|2026-12-11', log)]);
    assert.deepEqual(log, ['start chores.open', 'start chores.today|z|2026-12-10', 'start chores.today|z|2026-12-11', 'stop chores.today|z|2026-12-10']);
    releaseDashboardSession(again, 10);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(dashboardSession('ctx-a'), null, 'stopped after the linger');
    assert.ok(log.includes('stop chores.open') && log.includes('stop chores.today|z|2026-12-11'));
    assert.equal(dashboardSessionStore('ctx-a').raw.openChores, undefined);
  });

  it('another context drops an idle session at once, never shows its data, and ignores its late answers', () => {
    const log: string[] = [];
    const a = acquireDashboardSession('ctx-b');
    a.set.sync([spec('chores.open', 'b', log)]);
    releaseDashboardSession(a, 60_000);
    const b = acquireDashboardSession('ctx-c');
    assert.equal(dashboardSession('ctx-b'), null);
    assert.deepEqual(log, ['start b', 'stop b']);
    a.update(answered('ctx-b'));
    assert.equal(dashboardSessionStore('ctx-b').raw.openChores, undefined);
    assert.equal(dashboardSessionStore('ctx-c').raw.openChores, undefined);
    releaseDashboardSession(b, 60_000);
    dropIdleDashboardSessions();
    assert.equal(dashboardSession('ctx-c'), null, 'a sign-out drops it');
  });

  it('signed out while on Home: the session is dropped when Home unmounts, not kept', () => {
    const log: string[] = [];
    const mounted = acquireDashboardSession('ctx-f');
    mounted.set.sync([spec('chores.open', 'f', log)]);
    dropIdleDashboardSessions();
    assert.equal(dashboardSession('ctx-f'), mounted, 'still shown until it unmounts');
    releaseDashboardSession(mounted, 60_000);
    assert.equal(dashboardSession('ctx-f'), null);
    assert.deepEqual(log, ['start f', 'stop f']);
  });

  it('a mounted session is kept while another one is in use, and notifies its subscribers', () => {
    let calls = 0;
    const stop = subscribeDashboardSession('ctx-d', () => { calls += 1; });
    const d = acquireDashboardSession('ctx-d');
    const e = acquireDashboardSession('ctx-e');
    dropIdleDashboardSessions();
    assert.equal(dashboardSession('ctx-d'), d, 'in use: kept');
    d.update(answered('ctx-d'));
    assert.equal(calls, 1);
    assert.equal(dashboardSessionStore('ctx-d'), dashboardSessionStore('ctx-d'), 'a stable snapshot');
    stop();
    releaseDashboardSession(d, 0);
    releaseDashboardSession(e, 0);
    dropIdleDashboardSessions();
  });
});
