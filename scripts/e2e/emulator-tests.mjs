import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { E2E_PROJECT_ID, e2eEnvironment } from './environment.mjs';
import { testFiles } from './test-files.mjs';

/**
 * Runs one node:test suite inside `firebase emulators:exec`: every test file in `dir`
 * (test-files.mjs), one file at a time. Shared by run-rules.mjs and run-server.mjs.
 * @param {{ dir: string, only: string, nodeArgs?: string[], timeoutMs: number }} options
 */
export function runEmulatorTests({ dir, only, nodeArgs = [], timeoutMs }) {
  const files = testFiles(dir);
  if (files.length === 0) throw new Error(`No test files in ${dir}.`);
  const firebaseCli = resolve('node_modules/firebase-tools/lib/bin/firebase.js');
  const command = ['node', ...nodeArgs, '--import tsx --test --test-concurrency=1', ...files].join(' ');
  const result = spawnSync(process.execPath, [firebaseCli, 'emulators:exec', '--project', E2E_PROJECT_ID, '--only', only, command], {
    cwd: process.cwd(),
    env: e2eEnvironment,
    stdio: 'inherit',
    shell: false,
    timeout: timeoutMs,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
