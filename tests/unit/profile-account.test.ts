import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import {
  ACCOUNT_DELETION_HOLD_MS,
  accountDeletionBlocker,
  accountDeletionHolds,
  accountDeletionRunning,
  exportableProfile,
  isMyAssignedChore,
  isMyCompletedChore,
  isMyNotification,
  isRecentSignIn,
  selectMine,
  toPlain,
  uniqueById,
} from '../../src/lib/profile/account-data';

describe('download my data (PR-26)', () => {
  it('never exports device push tokens and turns Timestamps into ISO strings', () => {
    const at = Timestamp.fromDate(new Date('2026-08-01T12:00:00.000Z'));
    const out = exportableProfile({ displayName: 'Sam', fcmTokens: ['secret'], theme: { version: 2 }, updatedAt: at });
    assert.deepEqual(out, { displayName: 'Sam', theme: { version: 2 }, updatedAt: '2026-08-01T12:00:00.000Z' });
    assert.equal(exportableProfile(undefined), null);
  });

  it('keeps lists and nested maps as plain JSON', () => {
    assert.deepEqual(toPlain({ a: [1, { b: null }], c: undefined }), { a: [1, { b: null }], c: null });
  });
});

describe('delete my account (PR-26)', () => {
  const now = Date.parse('2026-08-01T12:00:00.000Z');
  it('needs a sign-in in the last five minutes', () => {
    assert.ok(isRecentSignIn(now / 1000 - 60, now));
    assert.ok(isRecentSignIn(now / 1000 - 300, now));
    assert.ok(!isRecentSignIn(now / 1000 - 301, now));
    assert.ok(!isRecentSignIn(undefined, now));
    assert.ok(!isRecentSignIn('123', now));
    // A token from the far future (a skewed clock) is not trusted either.
    assert.ok(!isRecentSignIn(now / 1000 + 600, now));
  });

  it('an owner must hand the household on, or delete it, first', () => {
    assert.equal(accountDeletionBlocker({ role: 'member' }, []), null);
    assert.equal(accountDeletionBlocker(null, []), null);
    assert.equal(accountDeletionBlocker({ role: 'owner' }, [{ kind: 'account' }]), 'owner_with_members');
    assert.equal(accountDeletionBlocker({ role: 'owner' }, [{}]), 'owner_with_members');
    // Kid profiles have no account: the owner is the only account holder.
    assert.equal(accountDeletionBlocker({ role: 'owner' }, [{ kind: 'identity' }]), 'owner_alone');
    assert.equal(accountDeletionBlocker({ role: 'owner' }, []), 'owner_alone');
  });
});

describe('download my data: older records (PR-26 review)', () => {
  const me = { uid: 'u-me', email: 'me@example.test' };
  it('assignments: a stored email decides, a uid left behind by an older build does not', () => {
    assert.ok(isMyAssignedChore({ assignedToUid: 'u-me' }, me));
    assert.ok(isMyAssignedChore({ assignedToEmail: 'Me@Example.test' }, me));
    assert.ok(isMyAssignedChore({ assignedToEmail: 'me@example.test', assignedToUid: 'u-old' }, me));
    assert.ok(!isMyAssignedChore({ assignedToEmail: 'other@example.test', assignedToUid: 'u-me' }, me));
    assert.ok(!isMyAssignedChore({ assignedToUid: 'u-other' }, me));
  });

  it('completions: the recorded completer, an email-only completer, else the assignee of an unattributed completion', () => {
    assert.ok(isMyCompletedChore({ isCompleted: true, completedByUid: 'u-me', assignedToUid: 'u-other' }, me));
    assert.ok(isMyCompletedChore({ isCompleted: true, completedByEmail: 'me@example.test', assignedToUid: 'u-other' }, me));
    assert.ok(isMyCompletedChore({ isCompleted: true, assignedToUid: 'u-me' }, me));
    assert.ok(!isMyCompletedChore({ isCompleted: true, completedByUid: 'u-other', assignedToUid: 'u-me' }, me));
    assert.ok(!isMyCompletedChore({ isCompleted: true, assignedToEmail: 'other@example.test', assignedToUid: 'u-me' }, me));
    assert.ok(!isMyCompletedChore({ isCompleted: false, assignedToUid: 'u-me' }, me));
  });

  it('notifications: personal ones by audience, uid or email; household-wide ones are not exported', () => {
    assert.ok(isMyNotification({ audience: ['u-me'] }, me));
    assert.ok(isMyNotification({ audience: ['u-me'], targetUserEmail: 'me@example.test' }, me));
    assert.ok(isMyNotification({ targetUserUid: 'u-me' }, me));
    assert.ok(isMyNotification({ targetUserEmail: 'ME@example.test' }, me));
    assert.ok(!isMyNotification({ audience: ['*'] }, me));
    assert.ok(!isMyNotification({}, me));
    assert.ok(!isMyNotification({ audience: [], targetUserEmail: 'me@example.test' }, me));
    assert.ok(!isMyNotification({ targetUserEmail: 'other@example.test' }, me));
  });

  it('merges candidates once each and caps after filtering', () => {
    type Doc = { id: string; data: Record<string, unknown> };
    const a: Doc[] = [{ id: '1', data: { assignedToUid: 'u-other' } }, { id: '2', data: { assignedToUid: 'u-me' } }];
    const b: Doc[] = [{ id: '2', data: { assignedToUid: 'u-me' } }, { id: '3', data: { assignedToEmail: 'me@example.test' } }];
    const merged = uniqueById(a, b);
    assert.deepEqual(merged.map((d) => d.id), ['1', '2', '3']);
    assert.deepEqual(selectMine(merged, isMyAssignedChore, me, 1).map((d) => d.id), ['2']);
    assert.deepEqual(selectMine(merged, isMyAssignedChore, me, 10).map((d) => d.id), ['2', '3']);
  });
});

describe('delete my account: who is refused (PR-26 review)', () => {
  it('a child account is refused unless the household is being deleted', () => {
    assert.equal(accountDeletionBlocker({ role: 'child' }, [{ kind: 'account' }]), 'child');
    assert.equal(accountDeletionBlocker({ role: 'child' }, [], { deleting: true }), null);
    assert.equal(accountDeletionBlocker({ role: 'admin' }, []), null);
  });

  it('the account-deletion marker holds while a run is recent, and for good once finished', () => {
    const now = Date.parse('2026-08-01T12:00:00.000Z');
    assert.equal(accountDeletionHolds(null, now), false);
    assert.equal(accountDeletionHolds({ startedAtMs: now - 1000 }, now), true);
    assert.equal(accountDeletionHolds({ startedAtMs: now - ACCOUNT_DELETION_HOLD_MS }, now), false);
    assert.equal(accountDeletionHolds({ startedAtMs: now - ACCOUNT_DELETION_HOLD_MS * 10, completedAtMs: now - 5 }, now), true);
    assert.equal(accountDeletionHolds({ startedAtMs: 'soon' }, now), false);
  });

  it('a second attempt waits only for a recent unfinished one', () => {
    const now = Date.parse('2026-08-01T12:00:00.000Z');
    assert.equal(accountDeletionRunning({ startedAtMs: now - 1000 }, now), true);
    assert.equal(accountDeletionRunning({ startedAtMs: now - 1000, completedAtMs: now - 500 }, now), false);
    assert.equal(accountDeletionRunning({ startedAtMs: now - ACCOUNT_DELETION_HOLD_MS }, now), false);
    assert.equal(accountDeletionRunning(null, now), false);
  });
});
