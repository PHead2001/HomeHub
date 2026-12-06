// Test discovery for the node:test suites (audit 3 TI-2, EH-19): every `*.test.ts` file in a
// suite's directory or any folder below it runs, in path order, so a new test can't be written and then silently never
// run. No Firebase imports, so tests/unit/test-discovery.test.ts can cover it.

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The suites and their directories. */
export const SUITE_DIRS = Object.freeze({ rules: 'tests/rules', server: 'tests/server', ai: 'tests/ai' });

/**
 * Every `*.test.ts` file inside `dir` or any folder below it, as forward-slash paths, sorted.
 * @param {string} dir
 * @param {string} [root]
 * @returns {string[]}
 */
export function testFiles(dir, root = process.cwd()) {
  return readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return testFiles(path, root);
      return entry.isFile() && entry.name.endsWith('.test.ts') ? [path] : [];
    })
    .sort();
}
