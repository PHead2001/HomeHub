import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { actionOutcome, timeServerAction, type ActionTimingDeps } from '../../src/lib/server/action-timing';

// PF-7: each server action call logs one line with its name, duration and outcome, and nothing else.

const recorder = (times: number[]) => {
  const lines: string[] = [];
  const deps: ActionTimingDeps = { now: () => times.shift() ?? 0, log: line => lines.push(line) };
  return { lines, deps };
};

describe('server action timing (PF-7)', () => {
  it('logs one structured line with the action, duration and ok, and returns the result unchanged', async () => {
    const { lines, deps } = recorder([1000, 1042.4]);
    const result = { ok: true as const, data: { completed: 2 } };
    const returned = await timeServerAction('chores.completeChores', async () => result, deps);
    assert.equal(returned, result);
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { event: 'server_action_timing', action: 'chores.completeChores', ms: 42, outcome: 'ok' });
  });

  it('logs the failure code of an { ok: false } result', async () => {
    const { lines, deps } = recorder([0, 7]);
    const result = { ok: false as const, code: 'not-found', message: 'That item no longer exists.' };
    assert.equal(await timeServerAction('maintenance.saveVehicle', async () => result, deps), result);
    assert.deepEqual(JSON.parse(lines[0]), { event: 'server_action_timing', action: 'maintenance.saveVehicle', ms: 7, outcome: 'not-found' });
  });

  it('maps outcomes: ok unless ok is false; a missing or free-text code is failed', () => {
    assert.equal(actionOutcome({ ok: true, data: null }), 'ok');
    assert.equal(actionOutcome(undefined), 'ok');
    assert.equal(actionOutcome('done'), 'ok');
    assert.equal(actionOutcome({ ok: false }), 'failed');
    assert.equal(actionOutcome({ ok: false, code: 'too_many_schedules' }), 'too_many_schedules');
    assert.equal(actionOutcome({ ok: false, code: 'Milk for Sam' }), 'failed');
    assert.equal(actionOutcome({ ok: false, code: 42 }), 'failed');
    assert.equal(actionOutcome({ ok: false, code: 'x'.repeat(41) }), 'failed');
  });

  it('rethrows the same error and logs it as threw', async () => {
    const { lines, deps } = recorder([5, 9]);
    const boom = new Error('boom');
    await assert.rejects(timeServerAction('chores.reopenChore', async () => { throw boom; }, deps), error => error === boom);
    assert.deepEqual(JSON.parse(lines[0]), { event: 'server_action_timing', action: 'chores.reopenChore', ms: 4, outcome: 'threw' });
  });

  it('never logs the input, the result data or an error message', async () => {
    const { lines, deps } = recorder([0, 1, 2, 3]);
    const input = { idToken: 'secret-token', householdId: 'house-1', name: 'Oat milk' };
    await timeServerAction('chores.completeChores', async () => ({ ok: true, data: input }), deps);
    await timeServerAction('chores.completeChores', async () => { throw new Error(input.idToken); }, deps).catch(() => undefined);
    for (const line of lines) {
      assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['action', 'event', 'ms', 'outcome']);
      for (const value of Object.values(input)) assert.ok(!line.includes(value), line);
    }
  });

  it('a logger that throws does not change the result', async () => {
    const deps: ActionTimingDeps = { now: () => 0, log: () => { throw new Error('log down'); } };
    assert.deepEqual(await timeServerAction('chores.reopenChore', async () => ({ ok: true }), deps), { ok: true });
  });

  it('measures with the real clock by default', async () => {
    const original = console.log;
    const lines: string[] = [];
    console.log = (line: string) => { lines.push(line); };
    try {
      await timeServerAction('chores.listChoreSwaps', () => new Promise(done => setTimeout(() => done({ ok: true }), 20)));
    } finally {
      console.log = original;
    }
    const line = JSON.parse(lines[0]);
    assert.equal(line.outcome, 'ok');
    assert.ok(line.ms >= 15 && line.ms < 2000, String(line.ms));
  });
});
