import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERT_CHECK_STALE_MINUTES, describeAlertCheck, readAlertCheck } from '../../src/lib/automation/alert-check';
import { ALERT_CHECK_INTERVAL_MINUTES } from '../../functions/src/shared/ha-alerts';
import {
  ALERT_CHECK_GAP_MS, ALERT_CHECK_SCHEDULE, ALERT_SWEEP_BUDGET_MS, isSameConnection, orderFromCursor, runWithinBudget,
} from '../../functions/src/home-assistant-alerts';

// AU3-10: the scheduled sensor check's record and how the Automation page says it. "No result
// yet" and "failing" never read as "checked, all normal".
const NOW = new Date('2026-12-03T12:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

describe('AU3-10: the scheduled sensor check', () => {
  it('runs every few minutes and never twice inside one interval', () => {
    assert.equal(ALERT_CHECK_SCHEDULE, `every ${ALERT_CHECK_INTERVAL_MINUTES} minutes`);
    assert.ok(ALERT_CHECK_INTERVAL_MINUTES <= 5, 'not hourly');
    assert.ok(ALERT_CHECK_GAP_MS < ALERT_CHECK_INTERVAL_MINUTES * 60_000);
    assert.ok(ALERT_CHECK_GAP_MS > 0);
  });

  it('reads only what it understands', () => {
    assert.equal(readAlertCheck(undefined), null);
    assert.equal(readAlertCheck({ lastFailure: 'x' }), null, 'no times: nothing to show');
    assert.deepEqual(readAlertCheck({ lastAttemptAt: ago(1), lastSuccessAt: 'nonsense', lastFailure: '  ' }), {
      lastAttemptAt: ago(1), lastSuccessAt: null, lastFailure: null,
    });
  });

  it('no record: says no check has finished, not that all is well', () => {
    const view = describeAlertCheck(null, NOW);
    assert.equal(view.tone, 'pending');
    assert.match(view.text, /no background check has finished yet/);
  });

  it('a recent success says when, and that it runs with no screen open', () => {
    const view = describeAlertCheck({ lastAttemptAt: ago(3), lastSuccessAt: ago(3), lastFailure: null }, NOW);
    assert.equal(view.tone, 'ok');
    assert.equal(view.text, 'Sensor alerts: checked 3 min ago in the background, every 5 minutes, even with no screen open.');
  });

  it('a failure says why and when it last worked', () => {
    const view = describeAlertCheck({ lastAttemptAt: ago(1), lastSuccessAt: ago(40), lastFailure: 'Home Assistant did not answer.' }, NOW);
    assert.equal(view.tone, 'warning');
    assert.match(view.text, /failed: Home Assistant did not answer\. Last successful check 40 min ago\./);
    const never = describeAlertCheck({ lastAttemptAt: ago(1), lastSuccessAt: null, lastFailure: 'Nope.' }, NOW);
    assert.match(never.text, /No check has succeeded yet\./);
  });

  it('a success that is too old means the check stopped', () => {
    const view = describeAlertCheck({ lastAttemptAt: ago(ALERT_CHECK_STALE_MINUTES + 5), lastSuccessAt: ago(ALERT_CHECK_STALE_MINUTES + 5), lastFailure: null }, NOW);
    assert.equal(view.tone, 'warning');
    assert.match(view.text, /has not run for a while/);
  });
});

describe('AU3-10: a check only reports on the connection it read', () => {
  it('a replaced token, a new address or a disconnect is another connection', () => {
    const read = { url: 'https://ha.example.test', updatedAt: '2026-12-01T00:00:00.000Z' };
    assert.equal(isSameConnection({ ...read, accessTokenEnc: 'x' }, read), true);
    assert.equal(isSameConnection({ ...read, updatedAt: '2026-12-03T12:00:01.000Z' }, read), false, 'token replaced');
    assert.equal(isSameConnection({ ...read, url: 'https://other.example.test' }, read), false, 'address changed');
    assert.equal(isSameConnection(undefined, read), false, 'disconnected');
    assert.equal(isSameConnection({ ...read }, null), false, 'nothing was read');
  });
});

describe('AU3-10: a sweep cut short never starves the same households', () => {
  it('carries on after the last household the previous run started, then wraps round', () => {
    const ids = ['d', 'a', 'c', 'b'];
    assert.deepEqual(orderFromCursor(ids, null), ['a', 'b', 'c', 'd']);
    assert.deepEqual(orderFromCursor(ids, 'b'), ['c', 'd', 'a', 'b']);
    assert.deepEqual(orderFromCursor(ids, 'bb'), ['c', 'd', 'a', 'b'], 'a removed household still orders the rest');
    assert.deepEqual(orderFromCursor(ids, 'd'), ['a', 'b', 'c', 'd']);
    assert.deepEqual(orderFromCursor([], 'a'), []);
  });

  it('starts no new household once the budget is used, and waits for those started', async () => {
    let clock = 0;
    const finished: string[] = [];
    const run = await runWithinBudget(['a', 'b', 'c', 'd', 'e'], async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      clock += 40; // each household takes 40 "ms"
      finished.push(id);
      return id.toUpperCase();
    }, { concurrency: 2, budgetMs: 70, nowMs: () => clock });
    // a and b start at 0; a ends at 40 (inside the budget: c starts); b ends at 80 (past it: no d).
    assert.deepEqual(run.started, ['a', 'b', 'c']);
    assert.deepEqual(run.results, ['A', 'B', 'C']);
    assert.deepEqual([...finished].sort(), ['a', 'b', 'c'], 'every started household finished');
  });

  it('always starts at least one, so a run is never empty', async () => {
    const run = await runWithinBudget(['a', 'b'], async (id) => id, { concurrency: 4, budgetMs: 0, nowMs: () => 0 });
    assert.deepEqual(run.started, ['a']);
  });

  it('over several runs every household is reached, even when each run fits only one', async () => {
    const ids = ['h1', 'h2', 'h3'];
    let cursor: string | null = null;
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      let clock = 0;
      const run: { started: string[] } = await runWithinBudget(orderFromCursor(ids, cursor), async (id: string) => {
        clock += 1000;
        return id;
      }, { concurrency: 1, budgetMs: 500, nowMs: () => clock });
      seen.push(...run.started);
      cursor = run.started[run.started.length - 1];
    }
    assert.deepEqual(seen, ['h1', 'h2', 'h3']);
  });

  it('the budget leaves room inside the 240 s function timeout', () => {
    assert.ok(ALERT_SWEEP_BUDGET_MS + 30_000 < 240_000);
  });
});
