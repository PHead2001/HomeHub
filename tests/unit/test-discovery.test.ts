import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SUITE_DIRS, testFiles } from '../../scripts/e2e/test-files.mjs';

// Audit 3 TI-2 / EH-19: the rules, server and AI suites run every test file in their directory,
// so a new security or server test can't be written and then never run.

test('each suite runs every *.test.ts file in its directory, and nothing else', () => {
  for (const dir of Object.values(SUITE_DIRS)) {
    const onDisk = readdirSync(dir).filter((name) => name.endsWith('.test.ts')).map((name) => `${dir}/${name}`).sort();
    assert.ok(onDisk.length > 0, `${dir} has tests`);
    assert.deepEqual(testFiles(dir), onDisk);
  }
});

test('no package script or runner lists test files by hand', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  for (const [name, command] of Object.entries(scripts)) {
    // The visual baselines are one deliberate, Windows-only spec (spec-sets.mjs VISUAL_SPEC).
    if (name.startsWith('test:visual')) continue;
    assert.doesNotMatch(command, /tests\/[\w-]+\/[\w.-]+\.(test|spec)\.ts/, `${name} names a test file; use a directory glob or test-files.mjs`);
  }
  for (const runner of ['scripts/e2e/run-rules.mjs', 'scripts/e2e/run-server.mjs']) {
    assert.doesNotMatch(readFileSync(runner, 'utf8'), /\/[\w-]+\.test\.ts/, `${runner} names a test file`);
  }
  assert.match(scripts['test:ai'], /tests\/ai\/\*\.test\.ts/);
});

test('a unit test runs once: test:ai runs only tests/ai', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  assert.doesNotMatch(scripts['test:ai'], /tests\/unit/);
});
