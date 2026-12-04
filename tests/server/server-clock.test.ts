import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { serverNow } from '../../src/lib/server/clock';

// Audit 3 EH-15: one guarded server clock. HOMEHUB_TEST_NOW pins it only against the emulator.
describe('serverNow (EH-15)', () => {
  test('pinned only with the Firestore emulator; otherwise, or when unparsable, the real time', () => {
    const pinned = '2026-08-01T12:00:00.000Z';
    assert.equal(serverNow({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', HOMEHUB_TEST_NOW: pinned }).toISOString(), pinned);
    const before = Date.now();
    const production = serverNow({ HOMEHUB_TEST_NOW: pinned }).getTime();
    assert.ok(production >= before && production <= Date.now() + 1000, 'a misset variable never pins production');
    const garbage = serverNow({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', HOMEHUB_TEST_NOW: 'soon' }).getTime();
    assert.ok(garbage >= before);
  });

  test('no server code reads HOMEHUB_TEST_NOW except the clock', () => {
    for (const file of ['src/ai/overview-facts.ts', 'src/app/chores/actions.ts', 'src/app/maintenance/actions.ts']) {
      assert.ok(!/process\.env\.HOMEHUB_TEST_NOW/.test(readFileSync(file, 'utf8')), file);
    }
  });
});
