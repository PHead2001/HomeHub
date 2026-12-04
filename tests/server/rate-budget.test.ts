import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { RATE_BUDGET_COLLECTION, checkRateBudgets, takeRateBudgets } from '../../src/lib/server/rate-budget';
import { takeRateBudgets as takeShared } from '../../functions/src/shared/rate-budget';
import {
  CONTROL_BUDGETS,
  CONTROL_BUDGET_UNCHECKED,
  CONTROL_RATE_LIMITED,
  controlBudgetsFor,
  controlEntityAs,
} from '../../src/lib/server/home-assistant-control';
import { HomeAssistantError } from '../../src/lib/server/home-assistant';

// Audit 3 HH-09: budgets live in Firestore, so every instance shares one count, a restart
// resets nothing, and concurrent callers never overshoot.
const PREFIX = 'rate-budget-test';
const budget = (name: string, limit = 20, windowMs = 10_000) => ({ key: `${PREFIX}:${name}`, limit, windowMs });
const hitsOf = async (key: string) => ((await adminDb.collection(RATE_BUDGET_COLLECTION).doc(key).get()).get('hits') as number[] | undefined) ?? [];

const clearBudgets = async () => {
  const docs = await adminDb.collection(RATE_BUDGET_COLLECTION).listDocuments();
  // Only this file's budgets: other test files may run against the same emulator.
  await Promise.all(docs.filter((ref) => ref.id.startsWith(PREFIX) || ref.id.includes('rate-budget-ha-house')).map((ref) => ref.delete()));
};

beforeEach(clearBudgets);

describe('durable rate budgets', () => {
  test('concurrent uses never overshoot: 10 at once on a 6-use budget allow exactly 6', async () => {
    // Kept small: the emulator serialises contending transactions slowly.
    const b = budget('burst', 6);
    const now = Date.now();
    const results = await Promise.all(Array.from({ length: 10 }, () => takeRateBudgets(adminDb, [b], now)));
    assert.equal(results.filter(Boolean).length, 6);
    assert.equal((await hitsOf(b.key)).length, 6);
  });

  test('a refused use is not recorded, and the window rolls', async () => {
    const b = budget('roll', 3);
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 3; i += 1) assert.equal(await takeRateBudgets(adminDb, [b], t0 + i), true);
    assert.equal(await takeRateBudgets(adminDb, [b], t0 + 5_000), false);
    assert.equal((await hitsOf(b.key)).length, 3);
    // The first use leaves the window 10 s after it was made; only then is there room.
    assert.equal(await takeRateBudgets(adminDb, [b], t0 + 9_999), false);
    assert.equal(await takeRateBudgets(adminDb, [b], t0 + 10_000), true);
    assert.deepEqual(await hitsOf(b.key), [t0 + 1, t0 + 2, t0 + 10_000]);
  });

  test('the count is shared: another instance (or a Function) sees the same budget', async () => {
    const b = budget('shared', 2);
    const now = Date.now();
    assert.equal(await takeRateBudgets(adminDb, [b], now), true);
    // The Functions copy of the operation, as a different process would run it.
    assert.equal(await takeShared(adminDb, [b], now + 1, Timestamp), true);
    assert.equal(await takeRateBudgets(adminDb, [b], now + 2), false);
  });

  test('a use charged to several budgets is refused when any is full, and none is charged', async () => {
    const wide = budget('wide', 10);
    const narrow = budget('narrow', 1);
    const now = Date.now();
    assert.equal(await takeRateBudgets(adminDb, [wide, narrow], now), true);
    assert.equal(await takeRateBudgets(adminDb, [wide, narrow], now + 1), false);
    assert.equal((await hitsOf(wide.key)).length, 1);
  });

  test('uses stamped ahead of this clock (another instance\'s skew) still count', async () => {
    const b = budget('skew', 1);
    const now = Date.now();
    assert.equal(await takeRateBudgets(adminDb, [b], now + 3_000), true);
    assert.equal(await takeRateBudgets(adminDb, [b], now), false);
  });

  test('each document carries an expiry for the TTL policy', async () => {
    const b = budget('ttl', 5, 10_000);
    const now = Date.now();
    await takeRateBudgets(adminDb, [b], now);
    const expiresAt = (await adminDb.collection(RATE_BUDGET_COLLECTION).doc(b.key).get()).get('expiresAt') as Timestamp;
    assert.ok(expiresAt.toMillis() > now + 10_000);
  });

  test('invalid budgets are refused before anything is read', async () => {
    await assert.rejects(adminDb.runTransaction((tx) => checkRateBudgets(tx, adminDb, [{ key: 'a/b', limit: 1, windowMs: 1 }])));
    await assert.rejects(takeRateBudgets(adminDb, [{ key: 'x', limit: 0, windowMs: 1 }]));
  });
});

describe('HH-09: controlEntityAs charges the shared control budgets first', () => {
  // No credentials are stored for this household, so every allowed command stops at
  // "not connected" after its budget was charged; Home Assistant is never contacted.
  const HOUSE = 'rate-budget-ha-house';
  const control = (actorKey: string, channel: 'interactive' | 'automated' = 'interactive') =>
    controlEntityAs({ householdId: HOUSE, actorKey, channel, entityId: 'light.kitchen', desired: 'on' });
  const messageOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'sent';
    } catch (error) {
      assert.ok(error instanceof HomeAssistantError);
      return error.userMessage;
    }
  };

  test('per actor, then per household, across actors', async () => {
    const { actor, household } = CONTROL_BUDGETS.interactive;
    for (let i = 0; i < actor; i += 1) assert.equal(await messageOf(control('alex')), 'Home Assistant is not connected yet.');
    assert.equal(await messageOf(control('alex')), CONTROL_RATE_LIMITED);
    for (let i = actor; i < household; i += 1) assert.equal(await messageOf(control('sam')), 'Home Assistant is not connected yet.');
    assert.equal(await messageOf(control('sam')), CONTROL_RATE_LIMITED);
    // Automations have their own budget: a busy household never blocks a rule, or the reverse.
    assert.equal(await messageOf(control('rule-1', 'automated')), 'Home Assistant is not connected yet.');
  });

  test('anything but a light, fan or scene is refused without spending budget', async () => {
    assert.equal(
      await messageOf(controlEntityAs({ householdId: HOUSE, actorKey: 'alex', channel: 'interactive', entityId: 'lock.front', desired: 'off' })),
      'HomeHub can only switch lights, fans and scenes.',
    );
    assert.equal((await hitsOf(controlBudgetsFor(HOUSE, 'alex', 'interactive')[0].key)).length, 0);
  });

  test('a budget that cannot be checked fails closed', async () => {
    const failing = async () => { throw new Error('firestore unavailable'); };
    assert.equal(
      await messageOf(controlEntityAs({ householdId: HOUSE, actorKey: 'alex', channel: 'interactive', entityId: 'light.k', desired: 'on' }, { takeBudgets: failing })),
      CONTROL_BUDGET_UNCHECKED,
    );
  });
});
