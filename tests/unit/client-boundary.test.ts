import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { test } from 'node:test';

// Audit 3 EH-6: server-only code must never reach the browser. From every 'use client' module,
// follow value imports (static and dynamic) through src; 'use server' modules become RPC stubs
// in the client bundle, so the walk stops there. No path may reach a forbidden package.
// scripts/ci/check-client-bundle.mjs checks the built chunks too.

const FORBIDDEN = ['openai', 'firebase-admin', 'server-only', '@google-cloud/firestore'];

const files = execSync('git ls-files src', { encoding: 'utf8' }).split('\n').filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith('.d.ts'));
const text = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]));
const resolveSpec = (from: string, spec: string): string | null => {
  let base: string;
  if (spec.startsWith('@/')) base = 'src/' + spec.slice(2);
  else if (spec.startsWith('@functions/')) base = 'functions/src/' + spec.slice('@functions/'.length);
  else if (spec.startsWith('.')) base = normalize(join(dirname(from), spec)).replace(/\\/g, '/');
  else return 'pkg:' + spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
  for (const ext of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = base + ext;
    if (text.has(candidate)) return candidate;
    if (candidate.startsWith('functions/') && existsSync(candidate) && /\.tsx?$/.test(candidate)) {
      text.set(candidate, readFileSync(candidate, 'utf8'));
      return candidate;
    }
  }
  return null;
};
const valueImports = (file: string): string[] => {
  const source = text.get(file) ?? '';
  const out: string[] = [];
  const statement = /^\s*(import|export)\s+([^'";]*?)\s+from\s+['"]([^'"]+)['"]/gm;
  for (const match of source.matchAll(statement)) {
    const clause = match[2].trim();
    if (/^type\b/.test(clause)) continue;
    const braced = clause.match(/^\{([^}]*)\}$/);
    if (braced && braced[1].split(',').map((s) => s.trim()).filter(Boolean).every((s) => s.startsWith('type '))) continue;
    out.push(match[3]);
  }
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) out.push(match[1]);
  for (const match of source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(match[1]);
  return out;
};
const isDirective = (file: string, directive: string) => new RegExp(`^\\s*['"]${directive}['"]`).test(text.get(file) ?? '');

test('no client module reaches openai, firebase-admin, server-only or the Firestore Admin client', () => {
  const problems: string[] = [];
  for (const start of files.filter((f) => isDirective(f, 'use client'))) {
    const previous = new Map<string, string | null>([[start, null]]);
    const queue = [start];
    while (queue.length) {
      const current = queue.shift()!;
      for (const spec of valueImports(current)) {
        const target = resolveSpec(current, spec);
        if (!target || previous.has(target)) continue;
        previous.set(target, current);
        if (target.startsWith('pkg:')) {
          if (FORBIDDEN.includes(target.slice(4))) {
            const path = [target];
            for (let at: string | null | undefined = current; at; at = previous.get(at)) path.unshift(at);
            problems.push(path.join(' -> '));
          }
          continue;
        }
        if (isDirective(target, 'use server')) continue;
        queue.push(target);
      }
    }
  }
  assert.deepEqual([...new Set(problems)], [], 'client import paths into server-only code');
});
