import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COLD_WINDOW_S, actionOutcome, defaultActionTimingDeps, isColdProcess, timeServerAction, writeStdoutLine, type ActionTimingDeps } from '../../src/lib/server/action-timing';

// PF-7: each server action call logs one line with its name, duration, outcome and whether the
// instance was cold, and nothing else. The line goes straight to stdout as one JSON line (not
// through Next's wrapped console), which Cloud Logging parses into a structured entry.

const recorder = (times: number[], uptime: number | null = 3600) => {
  const lines: string[] = [];
  const deps: ActionTimingDeps = { now: () => times.shift() ?? 0, log: line => lines.push(line), uptimeS: () => uptime };
  return { lines, deps };
};

describe('server action timing (PF-7)', () => {
  it('logs one structured line with the action, duration, ok and warm, and returns the result unchanged', async () => {
    const { lines, deps } = recorder([1000, 1042.4]);
    const result = { ok: true as const, data: { completed: 2 } };
    const returned = await timeServerAction('chores.completeChores', async () => result, deps);
    assert.equal(returned, result);
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { severity: 'INFO', event: 'server_action_timing', action: 'chores.completeChores', ms: 42, outcome: 'ok', cold: false });
  });

  it('logs the failure code of an { ok: false } result', async () => {
    const { lines, deps } = recorder([0, 7]);
    const result = { ok: false as const, code: 'not-found', message: 'That item no longer exists.' };
    assert.equal(await timeServerAction('maintenance.saveVehicle', async () => result, deps), result);
    assert.deepEqual(JSON.parse(lines[0]), { severity: 'INFO', event: 'server_action_timing', action: 'maintenance.saveVehicle', ms: 7, outcome: 'not-found', cold: false });
  });

  it('marks a call on a young process as cold (first COLD_WINDOW_S seconds), measured when the call starts', async () => {
    let uptime = 3;
    const lines: string[] = [];
    const deps: ActionTimingDeps = { now: () => 0, log: line => lines.push(line), uptimeS: () => uptime };
    await timeServerAction('ai.generateHomeOverview', async () => { uptime = 500; return { ok: true }; }, deps);
    uptime = COLD_WINDOW_S + 1;
    await timeServerAction('ai.generateHomeOverview', async () => ({ ok: true }), deps);
    assert.deepEqual(lines.map(line => JSON.parse(line).cold), [true, false]);
  });

  it('cold: only a known age under the window', () => {
    assert.equal(isColdProcess(0), true);
    assert.equal(isColdProcess(COLD_WINDOW_S - 0.5), true);
    assert.equal(isColdProcess(COLD_WINDOW_S), false);
    assert.equal(isColdProcess(null), false);
    assert.equal(isColdProcess(Number.NaN), false);
    assert.equal(isColdProcess(-1), false);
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
    // AI actions answer { ok: false, error: { code, message } }: the code, never the message.
    assert.equal(actionOutcome({ ok: false, error: { code: 'quota_exceeded', message: 'Daily AI limit reached.' } }), 'quota_exceeded');
    assert.equal(actionOutcome({ ok: false, error: { message: 'Something broke' } }), 'failed');
  });

  it('rethrows the same error and logs it as threw', async () => {
    const { lines, deps } = recorder([5, 9]);
    const boom = new Error('boom');
    await assert.rejects(timeServerAction('chores.reopenChore', async () => { throw boom; }, deps), error => error === boom);
    assert.deepEqual(JSON.parse(lines[0]), { severity: 'INFO', event: 'server_action_timing', action: 'chores.reopenChore', ms: 4, outcome: 'threw', cold: false });
  });

  it('never logs the input, the result data or an error message', async () => {
    const { lines, deps } = recorder([0, 1, 2, 3]);
    const input = { idToken: 'secret-token', householdId: 'house-1', name: 'Oat milk' };
    await timeServerAction('chores.completeChores', async () => ({ ok: true, data: input }), deps);
    await timeServerAction('chores.completeChores', async () => { throw new Error(input.idToken); }, deps).catch(() => undefined);
    for (const line of lines) {
      assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['action', 'cold', 'event', 'ms', 'outcome', 'severity']);
      for (const value of Object.values(input)) assert.ok(!line.includes(value), line);
    }
  });

  it('a logger or an uptime reader that throws does not change the result', async () => {
    const deps: ActionTimingDeps = { now: () => 0, log: () => { throw new Error('log down'); }, uptimeS: () => { throw new Error('no clock'); } };
    assert.deepEqual(await timeServerAction('chores.reopenChore', async () => ({ ok: true }), deps), { ok: true });
  });

  it('measures with the real clock and process age by default, and writes to stdout, never console.log', async () => {
    // The default writer is the stdout one (checked synchronously below, so the test runner's own
    // output is never intercepted); here only the line is captured.
    assert.equal(defaultActionTimingDeps.log, writeStdoutLine);
    const lines: string[] = [];
    await timeServerAction('chores.listChoreSwaps', () => new Promise(done => setTimeout(() => done({ ok: true }), 20)), { log: line => lines.push(line) });
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.severity, 'INFO');
    assert.equal(line.outcome, 'ok');
    assert.equal(typeof line.cold, 'boolean');
    assert.ok(line.ms >= 15 && line.ms < 2000, String(line.ms));
  });

  it('writeStdoutLine writes the line and exactly one newline to stdout, not through console.log', () => {
    const originalWrite = process.stdout.write;
    const originalLog = console.log;
    const written: string[] = [];
    let logged = 0;
    process.stdout.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
    console.log = () => { logged += 1; };
    try {
      writeStdoutLine('{"event":"x"}');
    } finally {
      process.stdout.write = originalWrite;
      console.log = originalLog;
    }
    assert.deepEqual(written, ['{"event":"x"}\n']);
    assert.equal(logged, 0);
  });
});
