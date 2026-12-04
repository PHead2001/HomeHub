import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

// Audit 3 HH-07: member lists other than the membership managers' own view leave out
// pending applicants (role newuser) in the query itself, as the members list rule requires.

describe('listed members (HH-07)', () => {
  test('members queries carry role in the approved roles; other collections are whole', async () => {
    const { initializeApp } = await import('firebase/app');
    const { collection, getFirestore } = await import('firebase/firestore');
    const { LISTED_MEMBER_ROLES, householdCollectionQuery } = await import('../../src/lib/household/listed-members');
    const db = getFirestore(initializeApp({ projectId: 'demo-unit' }, 'listed-members-unit'));
    type Filter = { field: { toString(): string }; op: string; value: { arrayValue?: { values?: { stringValue?: string }[] } } };
    const filters = (q: unknown) => (q as { _query: { filters: Filter[] } })._query.filters;
    const roles = (f: Filter[]) => f[0]?.value.arrayValue?.values?.map((v) => v.stringValue);

    assert.deepEqual([...LISTED_MEMBER_ROLES], ['owner', 'admin', 'member', 'child', 'guest']);
    const f = filters(householdCollectionQuery(collection(db, 'households', 'h', 'members')));
    assert.deepEqual(f.map((x) => [x.field.toString(), x.op]), [['role', 'in']]);
    assert.deepEqual(roles(f), ['owner', 'admin', 'member', 'child', 'guest']);
    // listedMembersQuery builds the same filter on the members collection (it creates the
    // reference itself, so it is checked by source here).
    assert.match(readFileSync('src/lib/household/listed-members.ts', 'utf8'),
      /listedMembersQuery = [^;]*query\(collection\(db, 'households', householdId, 'members'\), where\('role', 'in', \[\.\.\.LISTED_MEMBER_ROLES\]\)\)/);
    assert.deepEqual(filters(householdCollectionQuery(collection(db, 'households', 'h', 'chores'))), []);
  });

  test('every client member list goes through the helpers (no bare members collection query)', () => {
    // The household page reads the whole collection only for holders of household.manageMembers.
    const bare = /collection\(db, 'households', householdId, 'members'\)/;
    for (const file of [
      'src/components/chores/use-chore-live-data.ts',
      'src/components/chores/calendar/use-live-docs.ts',
      'src/lib/shopping/member-names.ts',
      'src/lib/dashboard/use-dashboard-data.ts',
      'src/components/dashboard/home-wrapped.tsx',
      'src/components/command/use-command-index.ts',
    ]) {
      assert.ok(!bare.test(readFileSync(file, 'utf8')), file);
    }
    const household = readFileSync('src/components/household/use-household-live-data.ts', 'utf8');
    assert.match(household, /canManageMembers \? collection\(db, 'households', householdId, 'members'\) : listedMembersQuery\(db, householdId\)/);
    const tablet = readFileSync('src/components/devices/tablet-shell.tsx', 'utf8');
    assert.match(tablet, /fs\.where\('role', 'in', \[\.\.\.LISTED_MEMBER_ROLES\]\)/);
  });
});
