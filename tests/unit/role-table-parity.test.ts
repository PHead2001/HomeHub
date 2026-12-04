import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { getRolePresetPermissions } from '../../src/lib/permissions';
import { memberCanView } from '../../functions/src/shared/push-audience';
import type { HouseholdPermission } from '../../src/lib/types';

// Audit 3 EH-11: the role-to-permission table is written in four places (firestore.rules,
// storage.rules, src/lib/permissions.ts and functions/src/shared/push-audience.ts). Each
// environment needs its own copy; this test fails CI when they disagree.

type Table = { adminDenied: string[]; member: string[]; child: string[]; guest: string[] };

/** The lists inside `function roleHasPermission(role, permission)` of a rules file. */
const rulesTable = (path: string): Table => {
  const src = readFileSync(path, 'utf8');
  const start = src.indexOf('function roleHasPermission(role, permission)');
  assert.ok(start >= 0, `${path}: roleHasPermission not found`);
  const body = src.slice(start, src.indexOf('\n    }\n', start));
  const list = (pattern: RegExp) => {
    const match = body.match(pattern);
    assert.ok(match, `${path}: ${pattern} not found`);
    return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  };
  assert.match(body, /role == 'owner' \|\|/, `${path}: owners must hold every permission`);
  return {
    adminDenied: list(/role == 'admin' && !\(permission in \[([^\]]*)\]\)/),
    member: list(/role == 'member' && permission in \[([^\]]*)\]/),
    child: list(/role == 'child' && permission in \[([^\]]*)\]/),
    guest: list(/role == 'guest' && permission in \[([^\]]*)\]/),
  };
};

const granted = (role: 'owner' | 'admin' | 'member' | 'child' | 'guest') =>
  Object.entries(getRolePresetPermissions(role)).filter(([, on]) => on).map(([permission]) => permission).sort();
const all = Object.keys(getRolePresetPermissions('owner')).sort();

describe('role table parity (audit 3 EH-11)', () => {
  const app: Table = {
    adminDenied: all.filter((permission) => !granted('admin').includes(permission)),
    member: granted('member'),
    child: granted('child'),
    guest: granted('guest'),
  };

  test('owners hold every permission in the app table', () => {
    assert.deepEqual(granted('owner'), all);
  });

  for (const path of ['firestore.rules', 'storage.rules']) {
    test(`${path} grants each role exactly what src/lib/permissions.ts grants`, () => {
      assert.deepEqual(rulesTable(path), app);
    });
  }

  test("the push audience's view permissions match the app table for every role", () => {
    const views = all.filter((permission) => permission.endsWith('.view') && permission !== 'household.view' && permission !== 'notifications.view');
    for (const role of ['owner', 'admin', 'member', 'child', 'guest'] as const) {
      for (const permission of views) {
        assert.equal(
          memberCanView({ role, permissions: {} }, permission as Parameters<typeof memberCanView>[1]),
          getRolePresetPermissions(role)[permission as HouseholdPermission],
          `${role} ${permission}`,
        );
      }
    }
  });
});
