import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, test } from 'node:test';

// Audit 3 EH-12: every export of a 'use server' module is callable by anyone on the internet, so
// each must reach an approved authentication entry point before it does anything. This scans
// every 'use server' file under src and follows calls (local helpers, and functions imported
// from src, a few hops deep) until it finds one. A new action that skips authentication fails
// here. Unauthenticated actions are listed in UNAUTHENTICATED with the reason.

const ROOT = resolve('.');
const SRC = join(ROOT, 'src');

/** The entry points that authenticate a caller (a person's ID token or a tablet's credential). */
const ENTRY_POINTS = [
  'authorizeMember', // src/lib/server/auth.ts: revocation-aware person token + membership (HH-04)
  'verifyPersonIdToken', // src/lib/server/auth.ts
  'authorizeHouseholdAction', // src/ai/action-auth.ts (re-exports the above for feature actions)
  'verifyCaller', // src/lib/server/household-membership.ts
  'verifyRecentCaller', // src/lib/server/my-account.ts (recent sign-in for account deletion)
  'authorizeDeviceAction', // src/lib/server/device-gate.ts (tablet gate, 8.4)
  'verifyDeviceToken', // src/lib/server/device-gate.ts
  'verifyDevice', // src/lib/server/device-identity.ts
];

/** Exports that are deliberately callable without a session, and why. */
const UNAUTHENTICATED: Record<string, string> = {
  'src/app/household/device-actions.ts::redeemDeviceCodeAction':
    'pairing a new tablet: authorized by a one-time device code, App Check and per-address limits (devices README, Pairing)',
};

type Fn = { name: string; exported: boolean; body: string };
type Module = { fns: Map<string, Fn>; imports: Map<string, { file: string; name: string }> };
const modules = new Map<string, Module | null>();

const resolveImport = (from: string, spec: string): string | null => {
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : spec.startsWith('.') ? resolve(dirname(from), spec) : null;
  if (!base) return null;
  for (const candidate of [base + '.ts', base + '.tsx', join(base, 'index.ts')]) if (existsSync(candidate)) return candidate;
  return null;
};

const load = (path: string): Module | null => {
  if (modules.has(path)) return modules.get(path)!;
  if (!existsSync(path)) { modules.set(path, null); return null; }
  const src = readFileSync(path, 'utf8');
  const imports = new Map<string, { file: string; name: string }>();
  for (const match of src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'([^']+)'/g)) {
    const file = resolveImport(path, match[2]);
    if (!file) continue;
    for (const part of match[1].split(',')) {
      const [name, alias] = part.replace(/^\s*type\s+/, '').split(/\s+as\s+/).map((s) => s.trim());
      if (name) imports.set(alias || name, { file, name });
    }
  }
  const fns = new Map<string, Fn>();
  let current: Fn | null = null;
  for (const line of src.split('\n')) {
    const m = line.match(/^(export\s+)?(?:async\s+)?function\s+(\w+)|^(export\s+)?const\s+(\w+)\s*(?::[^=]*)?=/);
    if (m) {
      current = { name: m[2] ?? m[4], exported: Boolean(m[1] ?? m[3]), body: line + '\n' };
      fns.set(current.name, current);
    } else if (current) current.body += line + '\n';
  }
  const mod = { fns, imports };
  modules.set(path, mod);
  return mod;
};

const calls = (body: string, name: string) => new RegExp('\\b' + name + '\\s*[(<]').test(body);
const memo = new Map<string, boolean>();

const reaches = (path: string, name: string, depth: number, seen = new Set<string>()): boolean => {
  const key = path + '::' + name;
  if (memo.has(key)) return memo.get(key)!;
  if (depth < 0 || seen.has(key)) return false;
  seen.add(key);
  const mod = load(path);
  const fn = mod?.fns.get(name);
  if (!mod || !fn) return false;
  let ok = ENTRY_POINTS.some((entry) => calls(fn.body, entry));
  if (!ok) {
    for (const [local] of mod.fns) {
      if (local !== name && calls(fn.body, local) && reaches(path, local, depth, seen)) { ok = true; break; }
    }
  }
  if (!ok) {
    for (const [alias, target] of mod.imports) {
      if (calls(fn.body, alias) && reaches(target.file, target.name, depth - 1, seen)) { ok = true; break; }
    }
  }
  memo.set(key, ok);
  return ok;
};

const walk = (dir: string): string[] => readdirSync(dir).flatMap((entry) => {
  const full = join(dir, entry);
  return statSync(full).isDirectory() ? walk(full) : /\.tsx?$/.test(entry) ? [full] : [];
});
const serverModules = walk(SRC).filter((file) => /^\s*['"]use server['"]/.test(readFileSync(file, 'utf8')));

describe('every server action authenticates (audit 3 EH-12)', () => {
  test('the scan finds the server actions', () => {
    assert.ok(serverModules.length >= 25, `only ${serverModules.length} 'use server' files found`);
  });

  test('each export reaches an approved authentication entry point, or is listed as deliberately unauthenticated', () => {
    const missing: string[] = [];
    let exportsSeen = 0;
    for (const file of serverModules) {
      const mod = load(file)!;
      for (const fn of mod.fns.values()) {
        if (!fn.exported) continue;
        exportsSeen += 1;
        const id = relative(ROOT, file).split('\\').join('/') + '::' + fn.name;
        if (UNAUTHENTICATED[id]) continue;
        if (!reaches(file, fn.name, 4)) missing.push(id);
      }
    }
    assert.ok(exportsSeen >= 100, `only ${exportsSeen} exports found`);
    assert.deepEqual(missing, [], 'server actions that never reach an authentication entry point');
  });

  test('the unauthenticated list names real exports', () => {
    for (const id of Object.keys(UNAUTHENTICATED)) {
      const [file, name] = id.split('::');
      assert.ok(load(join(ROOT, file))?.fns.get(name)?.exported, id);
    }
  });

  test('the scanner catches an action without authentication', () => {
    // A synthetic module: one export that authenticates through a local helper, one that does not.
    const fake = join(SRC, '__eh12_probe__.ts');
    modules.set(fake, {
      imports: new Map(),
      fns: new Map([
        ['helper', { name: 'helper', exported: false, body: 'const helper = (t) => authorizeMember(t);' }],
        ['good', { name: 'good', exported: true, body: 'export async function good(t) { return helper(t); }' }],
        ['bad', { name: 'bad', exported: true, body: 'export async function bad(t) { return adminDb.doc(t).get(); }' }],
      ]),
    });
    assert.equal(reaches(fake, 'good', 4), true);
    assert.equal(reaches(fake, 'bad', 4), false);
  });
});
