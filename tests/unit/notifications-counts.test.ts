import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BELL_LIMIT, activeBellNotifications, activeNotifications, unreadBellCount, unreadCount, unreadNotificationIds } from '../../src/lib/dashboard/notification-display';
import { assignmentNotificationId, buildNotificationDocument, deduplicateNotifications, notificationSince, parseNotificationDoc } from '../../src/lib/notifications';
import { pushTtlSeconds } from '../../functions/src/shared/push-hold';
import type { Notification } from '../../src/lib/types';

// Section 7 "correct counts": NO-7 (one count everywhere, Dismiss all covers everything)
// and the NO-11 list (age after a refresh, fixed assignment IDs, the creator, push TTL).
const NOW = new Date('2026-11-12T18:00:00Z');
const user = { uid: 'u1', email: 'u1@example.test' };
const note = (id: string, fields: Partial<Notification> = {}): Notification => ({
  id, householdId: 'h', category: 'general', message: id, createdAt: new Date(NOW.getTime() - Number(id.replace(/\D/g, '') || 0) * 60_000),
  expiresAt: new Date(NOW.getTime() + 86_400_000), audience: ['*'], readBy: {}, dismissedBy: {}, ...fields,
});

describe('NO-7: counts agree', () => {
  const many = Array.from({ length: 14 }, (_, i) => note(`n${i + 1}`));

  test('the bell lists 10, but counts and dismisses every active notification', () => {
    assert.equal(activeBellNotifications(many, user, NOW).length, BELL_LIMIT);
    const active = activeNotifications(many, user, NOW);
    assert.equal(active.length, 14);
    assert.equal(unreadCount(active, 'u1'), 14, 'counted before the cap, so the badge says 9+ only when there are');
    assert.equal(unreadBellCount(many, user, NOW), 14, 'the dashboard tile says the same');
  });

  test('Mark all read takes every active unread notification in the window, past any cap (NO-14)', () => {
    const window = [
      ...Array.from({ length: 120 }, (_, i) => note(`n${i + 1}`)),
      note('r1', { readBy: { u1: { at: NOW } } }),
      note('d1', { dismissedBy: { u1: { at: NOW } } }),
      note('s1', { resolvedAt: NOW }),
      note('p1', { category: 'pets' }),
    ];
    const ids = unreadNotificationIds(window, { ...user, canView: (permission) => permission !== 'pets.view' }, NOW);
    assert.equal(ids.length, 120, 'older ones beyond a page of 100 or the bell\'s 30 too');
    assert.ok(!ids.includes('r1') && !ids.includes('d1') && !ids.includes('s1'));
    assert.ok(!ids.includes('p1'), 'a category the member may not see is left alone');
  });

  test('resolved notifications are not active and not unread', () => {
    const list = [note('n1'), note('n2', { resolvedAt: NOW }), note('n3', { readBy: { u1: { at: NOW } } })];
    const active = activeNotifications(list, user, NOW);
    assert.deepEqual(active.map((n) => n.id), ['n1', 'n3']);
    assert.equal(unreadCount(active, 'u1'), 1);
  });
});

describe('NO-11: smaller bugs', () => {
  const snapshot = (data: Record<string, unknown>) => ({ id: 'x', data: () => data }) as never;

  test('a refreshed reminder keeps the age of its first appearance', () => {
    const first = new Date('2026-10-20T12:00:00Z');
    const parsed = parseNotificationDoc(snapshot({ message: 'm', createdAt: NOW, firstCreatedAt: first }));
    assert.equal(notificationSince(parsed).toISOString(), first.toISOString());
    const plain = parseNotificationDoc(snapshot({ message: 'm', createdAt: NOW }));
    assert.equal(notificationSince(plain).toISOString(), NOW.toISOString());
    assert.equal('firstCreatedAt' in plain, false);
  });

  test('chore-assignment notifications have a fixed ID per source, recipient and assignment', () => {
    assert.equal(assignmentNotificationId('tpl-1', 'u2'), assignmentNotificationId('tpl-1', 'u2'));
    assert.notEqual(assignmentNotificationId('tpl-1', 'u2'), assignmentNotificationId('tpl-1', 'u3'));
    assert.match(assignmentNotificationId('a,b,c', 'u2'), /^chore-assignment-[0-9a-z]+$/);
    // A retry of one assignment keeps its ID; assigning the same chores to the same
    // member again is a new notification, never an update the rules would refuse.
    assert.equal(assignmentNotificationId('tpl-1', 'u2', 'op-1'), assignmentNotificationId('tpl-1', 'u2', 'op-1'));
    assert.notEqual(assignmentNotificationId('tpl-1', 'u2', 'op-1'), assignmentNotificationId('tpl-1', 'u2', 'op-2'));
  });

  test('a new assignment of the same chores is not merged with an earlier dismissed one', () => {
    const notice = (id: string, stateKey: string, createdAt: Date, dismissedBy: Record<string, Date>) => ({
      id, householdId: 'h', category: 'chores', title: 't', message: 'm', sourceType: 'chore-assignment', sourceId: 'tpl-1', stateKey,
      targetUserUid: 'u2', createdAt, expiresAt: new Date(createdAt.getTime() + 7 * 86400000), readBy: {}, dismissedBy,
    }) as unknown as Notification;
    const merged = deduplicateNotifications([
      notice('n1', 'op-1', new Date('2026-11-10T12:00:00Z'), { u2: new Date('2026-11-10T13:00:00Z') }),
      notice('n2', 'op-2', new Date('2026-11-12T12:00:00Z'), {}),
    ]);
    assert.equal(merged.length, 2);
    assert.deepEqual(merged.find((n) => n.id === 'n2')?.dismissedBy, {});
  });

  test('the member who caused a notification is recorded, so the push skips them', () => {
    const doc = buildNotificationDocument({ householdId: 'h', category: 'chores', message: 'm', targetUser: { uid: 'u2' }, createdBy: { uid: 'u1' } });
    assert.equal(doc.createdByUid, 'u1');
    assert.equal('createdByUid' in buildNotificationDocument({ householdId: 'h', category: 'chores', message: 'm' }), false);
  });

  test('push TTL: a day-based reminder lives until the household midnight, anything else a day', () => {
    // 12:00 in Chicago (UTC-6): 12 hours to midnight.
    assert.equal(pushTtlSeconds(true, NOW, 'America/Chicago'), 12 * 3600);
    assert.equal(pushTtlSeconds(false, NOW, 'America/Chicago'), 86400);
    // 23:30: at least an hour.
    assert.equal(pushTtlSeconds(true, new Date('2026-11-13T05:30:00Z'), 'America/Chicago'), 3600);
    // The day's last minute: still the coming midnight (an hour at least), never the next one.
    assert.equal(pushTtlSeconds(true, new Date('2026-11-12T23:59:30Z'), 'UTC'), 3600);
    // Spring forward (Chicago, Mar 8): 01:00 CST to midnight is 22 hours, not 23.
    assert.equal(pushTtlSeconds(true, new Date('2026-03-08T07:00:00Z'), 'America/Chicago'), 22 * 3600);
  });
});
