import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  GUEST_PASS_HOURS,
  accessUntilMs,
  memberIsCurrent,
  guestPassEnded,
  guestPassLabel,
  hasGuestPass,
  isGuestIdentityUid,
  passUntilText,
  readGuestName,
  readGuestPassHours,
  readTabletPassUntil,
  tabletPassOverrides,
} from '../../src/lib/guest-pass';
import { canTransferOwnership } from '../../src/lib/household-policy';
import { guestPassCurrent, isApprovedMemberAt } from '../../functions/src/push-policy';
import { nextPassEndAt, rosterFrom, serverClockOffsetMs } from '../../src/lib/devices/roster';
import { guestPassHolder, initialMembershipState, membershipView, type LiveMembershipState } from '../../src/lib/auth/live-membership';
import { departedIdentityFields, departingStatsUpdates, ownedAssignments } from '../../functions/src/shared/departure';
import { formerMemberKey } from '../../functions/src/shared/former-member';
import { choreStatsAssigneeKey, choreStatsMemberKey } from '../../functions/src/shared/ids';
import type { HouseholdMember } from '../../src/lib/types';
import { getMemberPermissions } from '../../src/lib/permissions';
import { approvedPeople } from '../../src/lib/member-directory';
import { resolveHouseholdAuthority } from '../../src/ai/household-authority';

const NOW = Date.parse('2026-08-01T12:00:00.000Z');
const ts = (ms: number) => ({ toMillis: () => ms });

describe('guest passes (HO-14, HO-24)', () => {
  test('pass lengths are 4 hours, 1 day or 1 week, nothing else', () => {
    assert.deepEqual([...GUEST_PASS_HOURS], [4, 24, 168]);
    for (const hours of GUEST_PASS_HOURS) assert.equal(readGuestPassHours(hours), hours);
    for (const bad of [0, 5, '4', null, undefined, 1e9]) assert.equal(readGuestPassHours(bad), null);
    assert.deepEqual(GUEST_PASS_HOURS.map(guestPassLabel), ['4 hours', '1 day', '1 week']);
  });

  test('accessUntil is read from a Timestamp, a Date, an ISO string or a number', () => {
    assert.equal(accessUntilMs(ts(NOW)), NOW);
    assert.equal(accessUntilMs(new Date(NOW)), NOW);
    assert.equal(accessUntilMs(new Date(NOW).toISOString()), NOW);
    assert.equal(accessUntilMs(NOW), NOW);
    assert.equal(accessUntilMs(null), null);
    assert.equal(accessUntilMs('soon'), null);
  });

  test('a pass ends at its time; no pass never ends; an unreadable one counts as ended', () => {
    assert.equal(guestPassEnded({}, NOW), false);
    assert.equal(guestPassEnded({ accessUntil: null }, NOW), false);
    assert.equal(guestPassEnded({ accessUntil: ts(NOW + 1) }, NOW), false);
    assert.equal(guestPassEnded({ accessUntil: ts(NOW) }, NOW), true);
    assert.equal(guestPassEnded({ accessUntil: 'garbage' }, NOW), true);
    assert.equal(hasGuestPass({ accessUntil: ts(NOW) }), true);
    assert.equal(hasGuestPass({}), false);
  });

  test('memberIsCurrent: active and not past a guest pass', () => {
    assert.equal(memberIsCurrent({}, NOW), true);
    assert.equal(memberIsCurrent({ status: 'active', accessUntil: ts(NOW + 1) }, NOW), true);
    assert.equal(memberIsCurrent({ status: 'active', accessUntil: ts(NOW) }, NOW), false);
    assert.equal(memberIsCurrent({ status: 'pending' }, NOW), false);
    assert.equal(memberIsCurrent(null, NOW), false);
  });

  test('push delivery skips an ended pass, as the rules do', () => {
    const guest = { uid: 'g', role: 'guest', status: 'active' };
    assert.equal(isApprovedMemberAt(guest, NOW), true);
    assert.equal(isApprovedMemberAt({ ...guest, accessUntil: ts(NOW + 60_000) }, NOW), true);
    assert.equal(isApprovedMemberAt({ ...guest, accessUntil: ts(NOW) }, NOW), false);
    assert.equal(guestPassCurrent('2099-01-01', NOW), false, 'not a Timestamp: fail closed');
  });

  test('every server action\'s authority refuses an ended pass (permissions, AI and module actions)', () => {
    const running = { uid: 'g', role: 'guest' as const, status: 'active' as const, accessUntil: ts(Date.now() + 60_000) };
    const ended = { ...running, accessUntil: ts(Date.now() - 1000) };
    assert.equal(getMemberPermissions(running)['chores.view'], true);
    assert.equal(getMemberPermissions(ended)['chores.view'], false);
    assert.equal(getMemberPermissions({ ...ended, permissions: { 'shopping.edit': true } })['shopping.edit'], false);
    assert.equal(resolveHouseholdAuthority({ uid: 'g', member: running }).permissions['pets.view'], true);
    assert.throws(() => resolveHouseholdAuthority({ uid: 'g', member: ended }));
  });

  test('someone on a pass can never become the owner', () => {
    const owner = { uid: 'o', role: 'owner' as const, status: 'active' as const };
    const guest = { uid: 'g', role: 'guest' as const, status: 'active' as const, guestPass: true };
    assert.deepEqual(canTransferOwnership(owner, guest), { ok: false, reason: 'target_guest_pass' });
    assert.deepEqual(canTransferOwnership(owner, { ...guest, status: 'expired' as const }), { ok: false, reason: 'target_pending' });
    // A client passes the raw record: `accessUntil` alone marks the pass, so "Make owner" is not offered.
    const raw = { uid: 'g', role: 'guest' as const, status: 'active' as const, accessUntil: ts(NOW + 3_600_000) };
    assert.deepEqual(canTransferOwnership(owner, raw), { ok: false, reason: 'target_guest_pass' });
    assert.deepEqual(canTransferOwnership(owner, { uid: 'g', role: 'guest' as const, status: 'active' as const }), { ok: true });
  });

  test('tablet passes: ids, names, abilities and an end within a week', () => {
    assert.equal(isGuestIdentityUid('guest_ABCDEFGHIJKLMNOPQRST'), true);
    assert.equal(isGuestIdentityUid('kid_ABCDEFGHIJKLMNOPQRST'), false);
    assert.equal(isGuestIdentityUid('guest_short'), false);
    assert.equal(readGuestName('  Babysitter  '), 'Babysitter');
    assert.equal(readGuestName('sam@example.com'), null);
    assert.equal(readGuestName('x'.repeat(41)), null);
    assert.deepEqual(tabletPassOverrides({ feedPets: true, tickChores: true }), { 'pets.addLogs': true, 'chores.complete': true });
    assert.deepEqual(tabletPassOverrides({}), {});
    assert.equal(readTabletPassUntil(NOW + 3_600_000, NOW), NOW + 3_600_000);
    assert.equal(readTabletPassUntil(NOW - 1, NOW), null);
    assert.equal(readTabletPassUntil(NOW + 8 * 24 * 3_600_000, NOW), null);
  });

  test('"until" reads in the household time zone', () => {
    const at = Date.parse('2026-08-01T15:00:00.000Z'); // 10:00 AM in Chicago
    assert.equal(passUntilText(Date.parse('2026-08-02T04:00:00.000Z'), at, 'America/Chicago'), 'until 11:00 PM');
    assert.equal(passUntilText(Date.parse('2026-08-03T04:00:00.000Z'), at, 'America/Chicago'), 'until Sun, Aug 2, 11:00 PM');
  });

  test('a wall tablet knows when its roster next changes: the earliest pass end still ahead', () => {
    const docs = [
      { id: 'u-adult', data: { role: 'member' } },
      { id: 'guest_A', data: { role: 'guest', kind: 'identity', accessUntil: ts(NOW + 2 * 3_600_000) } },
      { id: 'guest_B', data: { role: 'guest', kind: 'identity', accessUntil: ts(NOW + 3_600_000) } },
      { id: 'guest_C', data: { role: 'guest', kind: 'identity', accessUntil: ts(NOW - 1) } },
    ];
    assert.equal(nextPassEndAt(docs, NOW), NOW + 3_600_000);
    assert.equal(nextPassEndAt(docs, NOW + 3_600_000), NOW + 2 * 3_600_000);
    assert.equal(nextPassEndAt(docs, NOW + 2 * 3_600_000), null);
    assert.equal(nextPassEndAt([], NOW), null);
  });

  test('an ended pass is shown even while the household document it can no longer read is loading', () => {
    const guest = { uid: 'g', role: 'guest', status: 'active', accessUntil: ts(NOW - 1) } as unknown as HouseholdMember;
    const state: LiveMembershipState = { ...initialMembershipState, uid: 'g', householdId: 'h', member: guest, memberFromServer: true };
    assert.equal(membershipView(state, 'g', 'h', true).member, null, 'the household never arrives');
    assert.equal(guestPassHolder(state, 'g', 'h'), guest);
    assert.equal(guestPassHolder(state, 'other', 'h'), null);
    assert.equal(guestPassHolder(state, 'g', 'elsewhere'), null);
    assert.equal(guestPassHolder({ ...state, member: { ...guest, accessUntil: undefined } }, 'g', 'h'), null);
    assert.equal(guestPassHolder({ ...state, member: { ...guest, role: 'newuser' } }, 'g', 'h'), null);
    assert.equal(guestPassHolder({ ...state, ended: { householdId: 'h', reason: 'removed' } }, 'g', 'h'), null);
  });

  test('departure: assignments by email are theirs; by uid only unless an older client moved them to someone else', () => {
    const doc = (path: string, fields: Record<string, unknown>) => ({ ref: { path }, get: (field: string) => fields[field] });
    const byEmail = [doc('c/email-only', { assignedToEmail: 'vee@x.test' })];
    const byUid = [
      doc('c/uid-only', { assignedToUid: 'v' }),
      doc('c/same', { assignedToUid: 'v', assignedToEmail: 'VEE@x.test ' }),
      doc('c/moved', { assignedToUid: 'v', assignedToEmail: 'max@x.test' }),
      doc('c/email-only', { assignedToEmail: 'vee@x.test' }),
    ];
    assert.deepEqual(ownedAssignments(byEmail, byUid, 'vee@x.test').map(d => d.ref.path), ['c/email-only', 'c/uid-only', 'c/same']);
    assert.deepEqual(ownedAssignments([], byUid.slice(0, 3), '').map(d => d.ref.path), ['c/uid-only'], 'no email known: any stored email means moved');
  });

  test('departure: the email settles to the uid under the household secret, and legacy stats fold into the uid key', () => {
    const at = new Date(NOW);
    assert.equal(departedIdentityFields(undefined, 'v', '', at), null);
    const fresh = departedIdentityFields(undefined, 'v', 'vee@x.test', at)!;
    assert.equal(typeof fresh.secret, 'string');
    assert.equal(fresh.createdAt, at);
    assert.deepEqual(fresh.identities, { [formerMemberKey(fresh.secret as string, 'vee@x.test')]: 'v' });
    const kept = departedIdentityFields({ secret: 's3cret' }, 'v', 'vee@x.test', at)!;
    assert.deepEqual(kept, { identities: { [formerMemberKey('s3cret', 'vee@x.test')]: 'v' } });

    const legacy = choreStatsAssigneeKey('vee@x.test');
    const stats = [
      { id: 'chores-2026', data: () => ({ year: 2026, completed: 3, byAssignee: { [legacy]: 3 }, names: { [legacy]: 'Vee' } }) },
      { id: 'chores-2025', data: () => ({ year: 2025, completed: 1, byAssignee: { other: 1 }, names: { other: 'O' } }) },
      { id: 'notes', data: () => ({}) },
    ];
    const updates = departingStatsUpdates(stats, 'v', 'vee@x.test');
    assert.deepEqual(updates.map(u => u.doc.id), ['chores-2026']);
    assert.deepEqual(updates[0].fields.byAssignee, { [choreStatsMemberKey('v')]: 3 });
    assert.deepEqual(departingStatsUpdates(stats, 'v', null), []);
  });

  test('client permissions end a pass by the time they are given (the server\'s clock), not the device\'s', () => {
    const guest = { role: 'guest' as const, status: 'active' as const, permissions: { 'shopping.edit': true }, accessUntil: ts(NOW) } as unknown as HouseholdMember;
    assert.equal(getMemberPermissions(guest, NOW - 1)['shopping.edit'], true);
    assert.equal(getMemberPermissions(guest, Number.NEGATIVE_INFINITY)['shopping.edit'], true, 'before the server clock is known');
    assert.equal(getMemberPermissions(guest, NOW)['shopping.edit'], false);
  });

  test('a wall tablet judges pass ends by the server\'s clock, not its own (WT-21)', () => {
    // Server read 12:00:00 halfway through a request sent at device 12:59:59 and answered at 13:00:01.
    const offset = serverClockOffsetMs(new Date(NOW).toISOString(), NOW + 3_600_000 - 1000, NOW + 3_600_000 + 1000);
    assert.equal(offset, -3_600_000);
    assert.equal(serverClockOffsetMs('nonsense', 1, 2), 0);
    assert.equal(serverClockOffsetMs(undefined, 1, 2), 0);
    const docs = [{ id: 'guest_ABCDEFGHIJKLMNOPQRST', data: { role: 'guest', kind: 'identity', displayName: 'Sitter', accessUntil: ts(NOW + 30 * 60_000) } }];
    const deviceNow = NOW + 3_600_000; // the tablet's clock runs an hour ahead
    assert.equal(rosterFrom(docs, deviceNow).length, 0, 'by its own clock the pass looks ended');
    assert.equal(rosterFrom(docs, deviceNow + offset).length, 1, 'by the server\'s it still runs');
  });

  test('housemate lists judge other people\'s passes by the server\'s clock (clockOffsetMs)', () => {
    const guest = { id: 'g', data: { uid: 'g', role: 'guest', status: 'active', displayName: 'Vee', accessUntil: ts(Date.now() + 30 * 60_000) } };
    assert.deepEqual(approvedPeople([guest]).map(p => p.uid), ['g']);
    // This device runs an hour ahead: by its clock the pass looks ended, by the server's it runs.
    assert.deepEqual(approvedPeople([guest], { clockOffsetMs: 3_600_000 }).map(p => p.uid), [], 'an hour ahead of the server');
    assert.deepEqual(approvedPeople([guest], { clockOffsetMs: 0 }).map(p => p.uid), ['g']);
  });
});
