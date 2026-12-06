import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

// Phase 6 re-audit TI-3: the emulators' Java is found from JAVA_HOME first (a portable JRE outside
// the usual install folders), as scripts/e2e/environment.mjs promises. The environment is worked
// out when that module loads, so each case loads it in a fresh Node process with its own JAVA_HOME.
const MODULE = pathToFileURL(resolve('scripts/e2e/environment.mjs')).href;
const JAVA = process.platform === 'win32' ? 'java.exe' : 'java';

const environmentWith = (javaHome: string) => {
  const script = `const { e2eEnvironment: e } = await import(${JSON.stringify(MODULE)}); console.log(JSON.stringify({ javaHome: e.JAVA_HOME ?? null, path: e.PATH ?? e.Path ?? '' }));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, JAVA_HOME: javaHome },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim()) as { javaHome: string | null; path: string };
};

test('phase 6 TI-3: a portable JRE named by JAVA_HOME is used first, and put first on PATH', () => {
  const home = mkdtempSync(join(tmpdir(), 'homehub-portable-jre-'));
  try {
    mkdirSync(join(home, 'bin'));
    writeFileSync(join(home, 'bin', JAVA), '');
    const env = environmentWith(home);
    assert.equal(env.javaHome, home);
    assert.equal(env.path.split(delimiter)[0], join(home, 'bin'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('phase 6 TI-3: a JAVA_HOME with no java in it is not put on PATH', () => {
  const home = mkdtempSync(join(tmpdir(), 'homehub-empty-jre-'));
  try {
    const env = environmentWith(home);
    assert.notEqual(env.path.split(delimiter)[0], join(home, 'bin'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
