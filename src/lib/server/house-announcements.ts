import 'server-only';

import { createHash } from 'node:crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/server/firebase-admin';
import { notificationAudience } from '@functions/shared/notification-audience';
import { publicDisplayName } from '@/lib/member-directory';
import type { VerifiedCaller } from '@/lib/server/household-membership';
import { readDeviceSettings } from '@/lib/devices/settings';
import {
  HOUSE_ANNOUNCEMENT_SOURCE_TYPE,
  houseMessageKey,
  recentHouseMessages,
  validateHouseAnnouncement,
} from '@/lib/house-announcements';
import { memberNoticeBudgets } from '@/lib/server/notices';
import { checkRateBudgets, type RateBudget } from '@/lib/server/rate-budget';
import { personalLedger } from '@/lib/server/personal-ops';
import { OperationError } from '@/lib/server/operation-errors';
import type { OperationContext } from '@/lib/server/operation-context';

// "Message the house" (NO-25, HO3-5, OD-9 b; docs/modules/notifications/README.md). One
// operation for every surface: a person on Household > Overview or in Quick Add
// (`postHouseAnnouncement`, below) and a registered wall tablet (`house.message`,
// src/lib/server/device-house.ts). Only an active owner or admin (by role) may post, checked
// here in the one transaction that writes, re-reading the household and the actor's
// membership; the notification is written with the Admin SDK (only this path adds the
// server-only `silent` field and the activity entry). Household-wide, so the message carries
// the poster's public name only, never an email; a tablet's message also names the tablet's
// room (from the device record as stored, never from the client) and carries its
// `deviceAttribution`. In order, inside the transaction: the authority re-check, the ledger's
// precheck (a resend of the same opId answers as before and writes nothing; the same opId with
// other text is a `conflict`), the reads, the duplicate check (the same text in this household
// within `HOUSE_MESSAGE_DUPLICATE_WINDOW_MS` is `duplicate`: nothing written, nothing spent),
// the durable budgets, the writes, the ledger entry last.

export type HouseAnnouncementRefusal = 'invalid_input' | 'not_found' | 'household_deleting' | 'not_member' | 'forbidden' | 'rate_limited';

export class HouseAnnouncementError extends Error {
  constructor(readonly code: HouseAnnouncementRefusal, message: string) {
    super(message);
  }
}

/** HO3-5: a tablet's own allowance, under each person's (`memberNoticeBudgets`, 30 an hour). */
export const DEVICE_HOUSE_MESSAGE_BUDGET = { perDevice: 12, windowMs: 60 * 60 * 1000 } as const;

const deviceMessageBudget = (householdId: string, deviceId: string): RateBudget => ({
  key: `house-message:device:${householdId}:${deviceId}`,
  limit: DEVICE_HOUSE_MESSAGE_BUDGET.perDevice,
  windowMs: DEVICE_HOUSE_MESSAGE_BUDGET.windowMs,
});

/** What a house message answers: `sent`, or `duplicate` (the same text was just sent; that one stands). */
export type HouseMessageResult = { status: 'sent' | 'duplicate'; id: string; expiresAt: string };

/**
 * The household's house messages of the last two minutes, by text digest, for the duplicate check
 * (`{ entries: { [digest]: { atMs, notificationId, expiresAt } } }`, pruned on every send, so it
 * holds at most the messages the budgets allow in the window; server-only, no client reads or
 * writes it).
 */
const recentRef = (db: Firestore, householdId: string) => db.collection('households').doc(householdId).collection('house-message-state').doc('recent');

const textDigest = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);

export async function postHouseMessageAs(
  db: Firestore,
  householdId: unknown,
  input: { message: unknown; hours: unknown; push: unknown },
  ctx: OperationContext,
): Promise<HouseMessageResult> {
  const id = householdId;
  if (typeof id !== 'string' || !id || id.length > 200 || id.includes('/')) throw new HouseAnnouncementError('not_found', 'That household no longer exists.');
  const checked = validateHouseAnnouncement({ message: input?.message, hours: input?.hours, push: input?.push });
  if (!checked.ok) throw new HouseAnnouncementError('invalid_input', checked.message);
  const digest = textDigest(houseMessageKey(checked.value.message));
  const householdRef = db.collection('households').doc(id);
  return db.runTransaction(async (tx): Promise<HouseMessageResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) {
      if (replay.summary.digest !== digest) throw new OperationError('conflict');
      return replay.summary.result as HouseMessageResult;
    }
    const now = ctx.now;
    const actor = ctx.actor;
    const device = actor.device ?? null;
    const ref = householdRef.collection('notifications').doc(ctx.opId ? `${HOUSE_ANNOUNCEMENT_SOURCE_TYPE}-${ctx.opId}` : `${HOUSE_ANNOUNCEMENT_SOURCE_TYPE}-${now.getTime()}-${actor.uid}`);
    const [household, member, recentSnap, record, existing] = await Promise.all([
      tx.get(householdRef),
      tx.get(householdRef.collection('members').doc(actor.uid)),
      tx.get(recentRef(db, id)),
      device ? tx.get(householdRef.collection('devices').doc(device.deviceId)) : Promise.resolve(null),
      tx.get(ref),
    ]);
    if (!household.exists) throw new HouseAnnouncementError('not_found', 'That household no longer exists.');
    if (household.get('deletingAt')) throw new HouseAnnouncementError('household_deleting', 'This household is being deleted.');
    const data = member.data();
    if (!member.exists || (data?.status ?? 'active') !== 'active' || data?.role === 'newuser' || data?.kind === 'identity') {
      throw new HouseAnnouncementError('not_member', 'You are not part of this household.');
    }
    if (data?.role !== 'owner' && data?.role !== 'admin') throw new HouseAnnouncementError('forbidden', 'Only owners and admins can message the house.');
    // The notice's ID comes from the opId, which every member can see on the notice: an opId another
    // person (or another surface's ledger) already used never overwrites that message.
    if (existing.exists) throw new OperationError('conflict');
    // Duplicate prevention (OD-9 b): the same text again within the window (a double tap, two
    // people pressing "Dinner is ready." at once) is the message already sent.
    // Every message of the window counts, not only the latest (another text in between).
    const recent = recentHouseMessages(recentSnap.get('entries'), now.getTime());
    const last = recent[digest];
    if (last) {
      const result: HouseMessageResult = { status: 'duplicate', id: last.notificationId, expiresAt: last.expiresAt };
      ctx.hooks?.finalize(tx, { targetPath: householdRef.collection('notifications').doc(last.notificationId).path, summary: { result, digest, noop: true } });
      return result;
    }
    // HH-06: a member notice, charged to the shared per-person and per-household budgets; a
    // tablet's message also to the tablet's own (OD-9 b).
    const budget = await checkRateBudgets(tx, db, [
      ...memberNoticeBudgets(id, actor.uid, undefined),
      ...(device ? [deviceMessageBudget(id, device.deviceId)] : []),
    ], now.getTime());
    if (!budget.ok) throw new HouseAnnouncementError('rate_limited', 'Too many messages and notices from you this hour. Try again later.');
    budget.record();
    const name = publicDisplayName(typeof data?.displayName === 'string' ? data.displayName : actor.name, '');
    const room = record?.exists ? readDeviceSettings(record.data()).room.trim() : '';
    const expiresAt = new Date(now.getTime() + checked.value.hours * 60 * 60 * 1000);
    const title = name ? `House message from ${name}` : 'House message';
    tx.set(ref, {
      householdId: id,
      category: 'general',
      title: room ? `${title} · ${room}` : title,
      message: checked.value.message,
      createdAt: Timestamp.fromDate(now),
      firstCreatedAt: Timestamp.fromDate(now),
      expiresAt: Timestamp.fromDate(expiresAt),
      sourceType: HOUSE_ANNOUNCEMENT_SOURCE_TYPE,
      sourceId: actor.uid,
      // Each message is its own notice: without a per-message state key, the poster's later
      // messages would merge with (and inherit read/dismissed state from) the earlier ones in
      // deduplicateNotifications.
      stateKey: ref.id,
      // The poster is never pushed about their own message (NO-11).
      createdByUid: actor.uid,
      audience: notificationAudience({}),
      readBy: {},
      dismissedBy: {},
      ...(device ? { deviceAttribution: device, ...(room ? { room } : {}) } : {}),
      // Shown everywhere; pushed to phones only when asked (held during household quiet hours).
      ...(checked.value.push ? {} : { silent: true }),
    });
    tx.set(recentRef(db, id), { entries: { ...recent, [digest]: { atMs: now.getTime(), notificationId: ref.id, expiresAt: expiresAt.toISOString() } } });
    tx.set(householdRef.collection('auditLogs').doc(), {
      actorUid: actor.uid,
      actorName: name || null,
      action: 'household.message_posted',
      createdAt: now.toISOString(),
      details: {
        hours: checked.value.hours,
        push: checked.value.push,
        ...(device ? { via: 'device', deviceId: device.deviceId, deviceName: device.deviceName, level: device.level, ...(room ? { room } : {}) } : {}),
      },
    });
    const result: HouseMessageResult = { status: 'sent', id: ref.id, expiresAt: expiresAt.toISOString() };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, digest } });
    return result;
  });
}

/**
 * A person's message (Household > Overview, Quick Add): `verifyCaller` (the ID token verified
 * with revocation checked) by the action, then the shared operation; the membership and role
 * are re-read inside its transaction. With an `opId` (a UUID the form takes once per message)
 * it is recorded in the personal op ledger as `house.message`, so a resend answers as before.
 */
export const postHouseAnnouncement = async (
  caller: VerifiedCaller,
  input: { householdId: unknown; message: unknown; hours: unknown; push: unknown; opId?: unknown },
  now = new Date(),
): Promise<HouseMessageResult> => {
  const householdId = input?.householdId;
  const opId = typeof input?.opId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.opId) ? input.opId.toLowerCase() : undefined;
  if (input?.opId !== undefined && !opId) throw new HouseAnnouncementError('invalid_input', 'Something went wrong. Try again.');
  const validId = typeof householdId === 'string' && householdId && householdId.length <= 200 && !householdId.includes('/');
  const ledger = opId && validId ? personalLedger({ db: adminDb, householdId: householdId as string, uid: caller.uid, capability: 'house.message', opId, now }) : undefined;
  return postHouseMessageAs(adminDb, householdId, { message: input?.message, hours: input?.hours, push: input?.push }, {
    actor: { uid: caller.uid, name: caller.displayName ?? '' },
    now,
    ...(opId ? { opId } : {}),
    ...(ledger ? { hooks: ledger.hooks } : {}),
  });
};
