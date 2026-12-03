import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resolveMemberAuthority } from '../../src/lib/member-authority';

// Audit 3 EH-10: the one resolver for personal and AI server actions.
describe('resolveMemberAuthority', () => {
  test('no record, another uid, pending or inactive grant nothing', () => {
    assert.equal(resolveMemberAuthority('u', undefined), null);
    assert.equal(resolveMemberAuthority('u', { uid: 'other', role: 'member', status: 'active' }), null);
    assert.equal(resolveMemberAuthority('u', { uid: 'u', role: 'newuser', status: 'pending' }), null);
    assert.equal(resolveMemberAuthority('u', { uid: 'u', role: 'member', status: 'removed' }), null);
    assert.equal(resolveMemberAuthority('u', { uid: 'u', role: 'superuser', status: 'active' }), null);
  });

  test('an ended guest pass grants nothing; a running one is honored', () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    const ended = { uid: 'g', role: 'guest', status: 'active', accessUntil: '2026-12-03T11:00:00Z' };
    const running = { uid: 'g', role: 'guest', status: 'active', accessUntil: '2026-12-03T13:00:00Z' };
    assert.equal(resolveMemberAuthority('g', ended, now), null);
    assert.ok(resolveMemberAuthority('g', running, now));
  });

  test('owner-only permissions stay with the owner, whatever an override says', () => {
    const admin = resolveMemberAuthority('a', { uid: 'a', role: 'admin', status: 'active', permissions: { 'household.delete': true, 'household.transferOwnership': true } });
    assert.equal(admin?.permissions['household.delete'], false);
    assert.equal(admin?.permissions['household.transferOwnership'], false);
    const owner = resolveMemberAuthority('o', { uid: 'o', role: 'owner', status: 'active' });
    assert.equal(owner?.permissions['household.delete'], true);
  });

  test('overrides apply to ordinary permissions', () => {
    const member = resolveMemberAuthority('m', { uid: 'm', role: 'member', status: 'active', permissions: { 'shopping.delete': true, 'chores.view': false } });
    assert.equal(member?.permissions['shopping.delete'], true);
    assert.equal(member?.permissions['chores.view'], false);
  });
});
