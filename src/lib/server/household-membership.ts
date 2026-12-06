import 'server-only';

import { randomInt } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminAuth, adminDb, adminStorageBucket } from '@/lib/server/firebase-admin';
import { INVITE_CHARS, normalizeInviteCode } from '@/lib/invite-codes';
import { suggestedRoleFor } from '@/lib/invite-link';
import {
  accessUntilMs,
  guestPassEnded,
  hasGuestPass,
  isGuestIdentityUid,
  readGuestPassHours,
} from '@/lib/guest-pass';
import { departedIdentityFields, departingStatsUpdates, ownedAssignments } from '@functions/shared/departure';
import { requestLinkRotation } from '@functions/shared/link-rotation';
import {
  canAssignRole,
  canEditPermissions,
  canLeaveHousehold,
  canManageInvites,
  canManageMember,
  canRemindPendingMembers,
  canRenameHousehold,
  canTransferOwnership,
  holdsPermission,
  isOwnerOnlyPermission,
  normalizeOverrides,
  permissionChanges,
  rank,
  refusalMessage,
  type PolicyDecision,
  type PolicyMember,
  type PolicyRefusal,
} from '@/lib/household-policy';
import { assignableRoles, householdPermissions } from '@/lib/permissions';
import { ACCOUNT_DELETION_IN_PROGRESS, accountDeletionHolds } from '@/lib/profile/account-data';
import {
  PENDING_REMINDER_SOURCE_TYPE,
  householdIdFor,
  membershipAvatarUrl,
  normalizeTimeZone,
  pendingReminderDue,
  pendingReminderStateKey,
  readHouseholdName,
} from '@/lib/household-records';
import {
  isOpenPendingNotice,
  memberNoticeId,
  memberRoleNotice,
  pendingReminderNoticeId,
} from '@/lib/household-notices';
import { parseBirthday, parseMemberColor, type Birthday } from '@/lib/profile/member-extras';
import { isEmailFolderPhotoUrl } from '@/lib/member-directory';
import { DEVICE_CODE_AS_INVITE_MESSAGE } from '@/lib/devices/device-codes';
import { writeDeviceAudit } from '@/lib/server/device-audit';
import { deleteHouseholdCalendarFeeds } from '@/lib/server/calendar-feed';
import {
  markHouseholdDevicesRemoved,
  readHouseholdDevicesForDeletion,
  revokeHouseholdDeviceUsers,
} from '@/lib/server/device-management';
import type { Household, HouseholdMember, HouseholdPermission, HouseholdRole, InviteCode, PermissionOverrides } from '@/lib/types';

/**
 * Why an operation was refused: a policy reason (`src/lib/household-policy.ts`)
 * or one of the general ones below.
 */
export type MembershipErrorCode =
  | PolicyRefusal
  | 'unauthenticated'
  | 'invalid_input'
  | 'not_found'
  | 'household_deleting'
  | 'conflict'
  | 'unavailable'
  | 'failed';
import { notificationAudience } from '@functions/shared/notification-audience';
import { unassignedChoreFields } from '@functions/shared/assignee';
import { contactEmailOf } from '@functions/shared/member-contact';

export class MembershipError extends Error {
  constructor(public readonly userMessage: string, public readonly code: MembershipErrorCode = 'failed') {
    super(userMessage);
  }
}

const NOTIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A member's protected contact document, `households/{id}/members/{uid}/private/contact`
 * (`{ email, updatedAt }`). Only the server writes it; the rules let the person
 * and holders of `household.manageMembers` read it. It is the only place a
 * member's email is kept in the household: membership records carry none. Written
 * when a membership is created, deleted with the membership, and read by every
 * server operation that needs the member's email (profile cache, removal, deletion).
 */
const memberContactRef = (householdRef: FirebaseFirestore.DocumentReference, uid: string) =>
  householdRef.collection('members').doc(uid).collection('private').doc('contact');

const memberContact = (email: string, now: Date) => ({ email, updatedAt: now.toISOString() });

/**
 * The server-only marker "Delete my account" writes before it looks for the person's
 * memberships (`accountDeletions/{uid}`, no client access; see src/lib/server/my-account.ts).
 * Creating or joining a household reads it inside its transaction and refuses while it
 * holds, so a household made in another tab cannot end up owned by a deleted account.
 */
export const accountDeletionRef = (uid: string) => adminDb.collection('accountDeletions').doc(uid);

const refuseWhileDeletingAccount = (marker: FirebaseFirestore.DocumentSnapshot, now: Date) => {
  if (marker.exists && accountDeletionHolds(marker.data(), now.getTime())) {
    throw new MembershipError(ACCOUNT_DELETION_IN_PROGRESS, 'conflict');
  }
};

/**
 * A member's tablet PIN documents (`private/pin`, `private/pinGuard`; written only by
 * src/lib/server/pins.ts, unreadable to every client). Deleted with the membership
 * (removal, leaving, household deletion), so someone who rejoins has no PIN.
 */
const memberPinRefs = (householdRef: FirebaseFirestore.DocumentReference, uid: string) => [
  householdRef.collection('members').doc(uid).collection('private').doc('pin'),
  householdRef.collection('members').doc(uid).collection('private').doc('pinGuard'),
];

/**
 * A departing person's state on the household's wall tablets, read inside the departure
 * transaction (reads only): their PIN sessions and their per-tablet lockout documents,
 * all deleted with the membership so nothing of theirs survives a rejoin.
 */
const readMemberTabletState = async (
  transaction: FirebaseFirestore.Transaction,
  householdRef: FirebaseFirestore.DocumentReference,
  uid: string,
): Promise<FirebaseFirestore.DocumentReference[]> => {
  const devices = await transaction.get(householdRef.collection('devices'));
  const [sessions, guards] = await Promise.all([
    Promise.all(devices.docs.map(d => transaction.get(d.ref.collection('pinSessions').where('memberUid', '==', uid)))),
    Promise.all(devices.docs.map(d => transaction.get(d.ref.collection('pinGuards').doc(uid)))),
  ]);
  return [...sessions.flatMap(q => q.docs.map(d => d.ref)), ...guards.filter(g => g.exists).map(g => g.ref)];
};

/** The email in a member's contact document, or "" (see functions/src/shared/member-contact.ts). */
const contactEmail = (snapshot: FirebaseFirestore.DocumentSnapshot | null | undefined): string =>
  contactEmailOf(snapshot?.exists ? snapshot.data() : undefined);
const INVITE_MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;

export type VerifiedCaller = { uid: string; email: string; displayName?: string; avatarUrl?: string };

// Identity always comes from a verified Firebase ID token, never from caller-supplied fields.
export const verifyCaller = async (idToken: string): Promise<VerifiedCaller> => {
  if (!idToken || typeof idToken !== 'string') throw new MembershipError('Please sign in again.', 'unauthenticated');
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    if (typeof decoded.email !== 'string' || !decoded.email) throw new Error('missing email');
    return {
      uid: decoded.uid,
      email: decoded.email,
      displayName: typeof decoded.name === 'string' ? decoded.name : undefined,
      avatarUrl: typeof decoded.picture === 'string' ? decoded.picture : undefined,
    };
  } catch {
    throw new MembershipError('Your sign-in has expired. Please sign in again.', 'unauthenticated');
  }
};

const toDate = (value: unknown): Date | null => {
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
};

/**
 * What a person who just redeemed an invite gets back: the household's id and
 * name (for the waiting screen) and their own pending status. Never the
 * household document, which lists every member's email.
 */
export type JoinResult = {
  household: Pick<Household, 'id' | 'name'>;
  member: Pick<HouseholdMember, 'uid' | 'role' | 'status' | 'joinedAt' | 'householdName'>;
};

/** What the creator of a new household gets back: the household (only their own email in it) and their owner record. */
export type CreateHouseholdResult = { household: Household; member: HouseholdMember };

const INVITE_NO_LONGER_VALID = 'That invite code is no longer valid. Ask for a new one.';

/** A Firestore document id read from stored data, or '' when it is not one. */
const validDocId = (value: unknown): string =>
  typeof value === 'string' && value && value.length <= 200 && !value.includes('/') ? value : '';

// Redeems an invite atomically: validates expiry, revocation and remaining uses,
// creates a pending membership, and alerts the people who can approve it.
export const redeemInvite = async (caller: VerifiedCaller, rawCode: string, now = new Date()): Promise<JoinResult> => {
  // Anything but a string (a malformed request) is treated like an unreadable code.
  const code = normalizeInviteCode(typeof rawCode === 'string' ? rawCode : '');
  if (!code) throw new MembershipError('Enter the 10-character invite code, for example ABCD-EFGH-JK.');

  const profileRef = adminDb.collection('users').doc(caller.email);

  return adminDb.runTransaction(async transaction => {
    const inviteRef = adminDb.collection('inviteCodes').doc(code);
    const inviteSnap = await transaction.get(inviteRef);
    if (!inviteSnap.exists) {
      // A wall-tablet code typed here is pointed at its own flow; it is never redeemed here.
      const deviceCode = await transaction.get(adminDb.collection('deviceCodes').doc(code));
      if (deviceCode.exists) throw new MembershipError(DEVICE_CODE_AS_INVITE_MESSAGE, 'invalid_input');
      throw new MembershipError('That invite code was not found. Check it and try again.');
    }

    const invite = inviteSnap.data() || {};
    if (invite.revokedAt) throw new MembershipError('That invite code was cancelled. Ask for a new one.');
    // Whatever expiry the creator wrote, no invite outlives 2 hours from when Firestore
    // stored it (older clients write a free-form ISO string the rules cannot bound).
    const storedAt = inviteSnap.createTime?.toDate();
    const claimedExpiry = toDate(invite.expiresAt);
    const expiresAt = claimedExpiry && storedAt
      ? new Date(Math.min(claimedExpiry.getTime(), storedAt.getTime() + INVITE_MAX_LIFETIME_MS))
      : null;
    if (!expiresAt || expiresAt <= now) throw new MembershipError('That invite code has expired. Ask for a new one.');
    const maxUses = typeof invite.maxUses === 'number' ? invite.maxUses : 1;
    const useCount = typeof invite.useCount === 'number' ? invite.useCount : 0;
    if (useCount >= maxUses) throw new MembershipError('That invite code has already been used. Ask for a new one.');

    // A malformed invite (no household, or no creator) is refused in plain words before
    // any path is built from it, never as a generic failure (HO-8).
    const householdId = validDocId(invite.householdId);
    const creatorUid = validDocId(invite.createdByUid);
    if (!householdId || !creatorUid) throw new MembershipError(INVITE_NO_LONGER_VALID);
    const householdRef = adminDb.collection('households').doc(householdId);
    const memberRef = householdRef.collection('members').doc(caller.uid);
    const [householdSnap, memberSnap, profileSnap, approversSnap, creatorSnap, deletionSnap] = await Promise.all([
      transaction.get(householdRef),
      transaction.get(memberRef),
      transaction.get(profileRef),
      transaction.get(householdRef.collection('members').where('role', 'in', ['owner', 'admin'])),
      transaction.get(householdRef.collection('members').doc(creatorUid)),
      transaction.get(accountDeletionRef(caller.uid)),
    ]);
    refuseWhileDeletingAccount(deletionSnap, now);
    if (!householdSnap.exists) throw new MembershipError('That household no longer exists.');
    if (householdSnap.get('deletingAt')) throw new MembershipError('That household is being deleted.');
    if (memberSnap.exists) throw new MembershipError('You are already part of this household.');
    // The code stops working once its creator may no longer invite: removed, left,
    // demoted, or their invite permission taken away (HO-8; device codes: D-T14).
    const creator = toStoredMember(creatorSnap, null, now);
    if (!canManageInvites(creator).ok) throw new MembershipError(INVITE_NO_LONGER_VALID);
    // The role the invite suggests, checked again against its creator's current role (HO-16).
    const suggestedRole = suggestedRoleFor(invite.suggestedRole, rank(creator!.role), rank);
    // A guest-pass invite (HO-14): the length waits on the pending record until approval.
    const guestPassHours = suggestedRole === 'guest' ? readGuestPassHours(invite.guestPassHours) : null;

    const currentHouseholdId = profileSnap.exists ? profileSnap.data()?.householdId : null;
    if (typeof currentHouseholdId === 'string' && currentHouseholdId && currentHouseholdId !== householdId) {
      const existing = await transaction.get(
        adminDb.collection('households').doc(currentHouseholdId).collection('members').doc(caller.uid)
      );
      if (existing.exists) throw new MembershipError('Leave your current household before joining another one.');
    }

    const joinedAt = now.toISOString();
    const householdName = typeof householdSnap.get('name') === 'string' ? householdSnap.get('name') as string : '';
    // A photo removed in Profile stays removed; see membershipAvatarUrl.
    const avatarUrl = membershipAvatarUrl(profileSnap.exists ? profileSnap.data() : undefined, caller.avatarUrl);
    // PR-2: the name chosen in Profile, else the Google name from the token.
    const chosenName = publicMemberName(profileSnap.exists ? profileSnap.get('displayName') : undefined) || publicMemberName(caller.displayName);
    // No email on the record: it goes only into the protected contact document below.
    const member: HouseholdMember = {
      uid: caller.uid,
      // Public member data: never an email as the name (see syncMemberProfile).
      ...(chosenName ? { displayName: chosenName } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      role: 'newuser',
      status: 'pending',
      inviteCode: code,
      joinedAt,
      // Only a default for the approval banner; the approver chooses (HO-16).
      ...(suggestedRole ? { suggestedRole } : {}),
      ...(guestPassHours ? { guestPassHours } : {}),
      // The waiting screen reads this from the person's own record instead of the household document.
      ...(householdName ? { householdName } : {}),
    } as HouseholdMember;

    transaction.set(memberRef, member);
    transaction.set(memberContactRef(householdRef, caller.uid), memberContact(caller.email, now));
    // No email on the household document either.
    transaction.update(householdRef, { updatedAt: joinedAt });
    transaction.set(profileRef, {
      email: caller.email,
      uid: caller.uid,
      householdId,
      role: 'newuser',
      permissions: {},
    }, { merge: true });
    transaction.update(inviteRef, {
      useCount: useCount + 1,
      usedByUid: caller.uid,
      usedAt: joinedAt,
      redemptions: FieldValue.arrayUnion({ uid: caller.uid, at: joinedAt }),
    });
    transaction.set(householdRef.collection('auditLogs').doc(), {
      actorUid: caller.uid,
      actorEmail: caller.email,
      actorName: chosenName || null,
      action: 'member.joined_pending',
      targetUid: caller.uid,
      targetEmail: caller.email,
      createdAt: joinedAt,
      details: { inviteCode: code },
    });

    const createdAt = Timestamp.fromDate(now);
    const expires = Timestamp.fromMillis(now.getTime() + NOTIFICATION_TTL_MS);
    // One document per join event and approver: a rejoin creates new documents (so the
    // push trigger fires), while a retry of this transaction reuses the same IDs.
    const eventId = `${caller.uid}-${now.getTime()}`;
    // Audit 3 HH-07: only people who may decide on the request (household.manageMembers with
    // household.view, as the Household Manager's own reads) learn the applicant's name.
    const deciders = new Set(approverUids(approversSnap));
    for (const approver of approversSnap.docs) {
      const approverData = approver.data();
      if (approverData.status && approverData.status !== 'active') continue;
      if (!deciders.has(approver.id)) continue;
      transaction.set(householdRef.collection('notifications').doc(`household-newuser-${eventId}-${approver.id}`), {
        householdId,
        category: 'system',
        title: 'New member needs approval',
        // Phase 6 re-audit (HH-07): no applicant name. A notice outlives the recipient's
        // permission to manage members, so it says only that someone is waiting; the name is
        // shown in the Household Manager, which checks that permission on every read.
        message: 'Someone joined with an invite code. Choose their role to let them in.',
        createdAt,
        expiresAt: expires,
        deepLink: '/household?tab=members',
        sourceType: 'household-newuser',
        // Per-event state: a rejoin must not inherit the earlier request's read/dismissed state.
        stateKey: String(now.getTime()),
        sourceId: caller.uid,
        targetUserUid: approver.id,
        audience: notificationAudience({ targetUserUid: approver.id }),
        readBy: {},
        dismissedBy: {},
      });
    }

    return {
      household: { id: householdSnap.id, name: householdName },
      member: { uid: caller.uid, role: 'newuser', status: 'pending', joinedAt, ...(householdName ? { householdName } : {}) },
    };
  });
};

const deleteHouseholdFiles = async (householdId: string) => {
  const bucket = adminStorageBucket();
  if (!bucket) return;
  await bucket.deleteFiles({ prefix: `households/${householdId}/` });
};

type NoticeFields = { title: string; message: string; sourceType: string; sourceId: string };

// One notification per active owner/admin and event, each targeted to its recipient.
// The event time is part of the ID so a repeat event (leave, rejoin, leave again)
// creates new documents and triggers push; transaction retries reuse the same IDs.
const approverNotices = (
  householdRef: FirebaseFirestore.DocumentReference,
  approvers: FirebaseFirestore.QueryDocumentSnapshot[],
  now: Date,
  fields: NoticeFields
): Array<[FirebaseFirestore.DocumentReference, Record<string, unknown>]> => approvers
  .filter(approver => !approver.data().status || approver.data().status === 'active')
  .map(approver => [
    householdRef.collection('notifications').doc(`${fields.sourceType}-${fields.sourceId}-${now.getTime()}-${approver.id}`),
    {
      householdId: householdRef.id,
      category: 'system',
      createdAt: Timestamp.fromDate(now),
      expiresAt: Timestamp.fromMillis(now.getTime() + NOTIFICATION_TTL_MS),
      deepLink: '/household?tab=members',
      targetUserUid: approver.id,
      audience: notificationAudience({ targetUserUid: approver.id }),
      readBy: {},
      dismissedBy: {},
      // Per-event state: a repeat event must not inherit earlier read/dismissed state.
      stateKey: String(now.getTime()),
      ...fields,
    },
  ]);

type QuerySnap = FirebaseFirestore.QuerySnapshot;
type QueryDoc = FirebaseFirestore.QueryDocumentSnapshot;

/**
 * Chores or templates assigned to one person, found by email (older records)
 * and by uid, once each. A record found by uid whose email now names someone
 * else was reassigned by an older build (which rewrites only the email), so it
 * is no longer theirs and is skipped (functions/src/shared/assignee.ts).
 */
const assignedDocs = (byEmail: QuerySnap | null, byUid: QuerySnap, email: string): QueryDoc[] =>
  ownedAssignments(byEmail?.docs ?? [], byUid.docs, email);

/**
 * Households no longer list member emails (member privacy release C). A household
 * written earlier may still carry the legacy `memberEmails` list (until
 * scripts/ops/scrub-shared-emails.mjs removes it): a departing member's email is
 * removed from it, and nothing is written when there is no list.
 */
const legacyMemberEmailRemoval = (household: FirebaseFirestore.DocumentData | undefined, email: string) =>
  email && Array.isArray(household?.memberEmails) ? { memberEmails: FieldValue.arrayRemove(email) } : {};

/** Unassigns an open chore; no email is left on it (member privacy release C). */
const unassignChoreFields = (): FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> => ({
  ...unassignedChoreFields(),
  assignedToEmail: FieldValue.delete(),
});

/**
 * A departing person's yearly chore stats: stats documents written before
 * member privacy release D may still count them under their email-derived
 * legacy key (`choreStatsAssigneeKey(email)`). Once their membership and
 * contact documents are gone no one can match that key to them any more, so
 * the departure folds it into their uid key (`choreStatsMemberKey(uid)`,
 * `foldLegacyStatsKeys`) in every stats document of the household, in the
 * same transaction. Their completions still stored are credited by uid
 * (`creditedPerson`), so they stay one score. Nothing derived from the email
 * is written (no departure alias, unlike release C).
 * @param statsSnap The household's stats documents, read in this transaction.
 */
const formerMembersRef = (householdRef: FirebaseFirestore.DocumentReference) =>
  householdRef.collection('ops').doc('former-members');

/**
 * A departing person's chores may still name them only by email (written before
 * member privacy release C, until scripts/ops/scrub-member-emails.mjs runs). Once
 * their membership and contact documents are gone nothing ties that email to them,
 * so the departure records their uid as the settled identity of the email in the
 * household's private settlement document (`ops/former-members`, which no client
 * can read): `identities.<former-member key of the email>` = uid. The key is an
 * HMAC under the household's secret (created here if missing), so no email is
 * stored. The ops scripts take a stored identity before any other evidence, in
 * either order, so the person's archived credit (folded into their uid key above)
 * and their retained completions end in one score.
 */
const recordDepartedIdentity = (
  transaction: FirebaseFirestore.Transaction,
  householdRef: FirebaseFirestore.DocumentReference,
  opsSnap: FirebaseFirestore.DocumentSnapshot,
  uid: string,
  email: string | null | undefined,
  now: Date,
) => {
  const fields = departedIdentityFields(opsSnap.exists ? opsSnap.data() : undefined, uid, email, now);
  if (fields) transaction.set(formerMembersRef(householdRef), fields, { merge: true });
};

const foldDepartingStatsKey = (
  transaction: FirebaseFirestore.Transaction,
  statsSnap: FirebaseFirestore.QuerySnapshot,
  uid: string,
  email: string | null | undefined,
) => {
  departingStatsUpdates(statsSnap.docs, uid, email).forEach(({ doc, fields }) => transaction.update(doc.ref, fields));
};

/** Unassigns a recurring template (it stops generating chores). */
const unassignTemplateFields = (d: QueryDoc): FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> => {
  const recurrence = d.get('recurrence');
  return {
    assignedToEmail: FieldValue.delete(),
    assignedToUid: FieldValue.delete(),
    ...(recurrence && typeof recurrence === 'object' ? { 'recurrence.assignedToEmail': FieldValue.delete() } : {}),
  };
};

// Leaving: any non-owner (a Child only while the household is being deleted; see
// canLeaveHousehold). Chores and recurring templates assigned to the leaver become
// unassigned so nothing keeps being scheduled for someone who left. The membership is
// read inside the transaction, so a concurrent ownership transfer to the leaver forces
// a retry and the leave is then refused.
//
// Two shorter paths:
// - A pending person withdrawing their request (HO-3, "Cancel request"): the record,
//   contact document and profile pointer go, the open approval notices about them are
//   resolved, and the log says "Cancelled a request to join"; no stats, chores or
//   "Member left" notices (they never had any of it).
// - Anyone but the owner leaving a household that is being deleted (HO-4): only their
//   own documents (record, contact, PIN, tablet state, profile pointer) go. Nothing is
//   written into the household's subcollections, which the deletion is removing.
export const leaveHousehold = async (caller: VerifiedCaller, householdId: string, now = new Date()) => {
  const id = requireId(householdId, 'That household no longer exists.');
  const householdRef = adminDb.collection('households').doc(id);
  const memberRef = householdRef.collection('members').doc(caller.uid);
  const profileRef = adminDb.collection('users').doc(caller.email);
  await adminDb.runTransaction(async transaction => {
    const [householdSnap, memberSnap, profileSnap] = await Promise.all([
      transaction.get(householdRef),
      transaction.get(memberRef),
      transaction.get(profileRef),
    ]);
    const member = toStoredMember(memberSnap, null, now);
    if (!member) throw new MembershipError('You are not part of this household.');
    const deleting = Boolean(householdSnap.get('deletingAt'));
    const allowed = canLeaveHousehold(member, { deleting });
    if (!allowed.ok) {
      if (allowed.reason === 'owner_only') {
        throw new MembershipError(
          deleting ? 'This household is being deleted. Finish deleting it instead.' : 'Transfer ownership to someone else before leaving.',
          'owner_only',
        );
      }
      throw new MembershipError(refusalMessage(allowed.reason), allowed.reason);
    }
    // Only a profile that still points here is cleared.
    const clearPointer = () => {
      if (profileSnap.exists && profileSnap.get('householdId') === id) {
        transaction.set(profileRef, { householdId: null, role: 'member', permissions: {} }, { merge: true });
      }
    };

    if (deleting) {
      const tabletState = await readMemberTabletState(transaction, householdRef, caller.uid);
      transaction.delete(memberRef);
      transaction.delete(memberContactRef(householdRef, caller.uid));
      memberPinRefs(householdRef, caller.uid).forEach(ref => transaction.delete(ref));
      tabletState.forEach(ref => transaction.delete(ref));
      clearPointer();
      return;
    }
    if (!householdSnap.exists) throw new MembershipError('That household no longer exists.');

    const iso = now.toISOString();
    if (member.role === 'newuser') {
      const aboutCaller = await readPendingNotices(transaction, householdRef, caller.uid);
      transaction.delete(memberRef);
      transaction.delete(memberContactRef(householdRef, caller.uid));
      transaction.update(householdRef, { ...legacyMemberEmailRemoval(householdSnap.data(), caller.email), updatedAt: iso });
      clearPointer();
      transaction.set(householdRef.collection('auditLogs').doc(), {
        actorUid: caller.uid, actorEmail: caller.email, actorName: member.displayName || caller.displayName || null,
        action: 'member.request_cancelled', targetUid: caller.uid, targetEmail: caller.email, createdAt: iso,
      });
      resolvePendingNotices(transaction, aboutCaller, now);
      return;
    }

    const [choresByEmail, choresByUid, templatesByEmail, templatesByUid, approvers, statsSnap, opsSnap] = await Promise.all([
      // Open chores only (HO-5, HO-22): completed ones keep their history and are never read.
      transaction.get(householdRef.collection('chores').where('assignedToEmail', '==', caller.email).where('isCompleted', '==', false)),
      transaction.get(householdRef.collection('chores').where('assignedToUid', '==', caller.uid).where('isCompleted', '==', false)),
      transaction.get(householdRef.collection('chore-templates').where('assignedToEmail', '==', caller.email)),
      transaction.get(householdRef.collection('chore-templates').where('assignedToUid', '==', caller.uid)),
      transaction.get(householdRef.collection('members').where('role', 'in', ['owner', 'admin'])),
      transaction.get(householdRef.collection('stats')),
      transaction.get(formerMembersRef(householdRef)),
    ]);
    const chores = assignedDocs(choresByEmail, choresByUid, caller.email);
    const templates = assignedDocs(templatesByEmail, templatesByUid, caller.email);
    const tabletState = await readMemberTabletState(transaction, householdRef, caller.uid);
    // PR-2: the member record's name (kept in step with Profile), else the token's.
    const leaverName = publicMemberName(member.displayName) || caller.displayName || null;

    transaction.delete(memberRef);
    transaction.delete(memberContactRef(householdRef, caller.uid));
    memberPinRefs(householdRef, caller.uid).forEach(ref => transaction.delete(ref));
    tabletState.forEach(ref => transaction.delete(ref));
    foldDepartingStatsKey(transaction, statsSnap, caller.uid, caller.email);
    recordDepartedIdentity(transaction, householdRef, opsSnap, caller.uid, caller.email, now);
    // HH-11: the download links they may have copied stop working (functions/src/shared/link-rotation.ts).
    requestLinkRotation(transaction, householdRef, FieldValue);
    transaction.update(householdRef, { ...legacyMemberEmailRemoval(householdSnap.data(), caller.email), updatedAt: iso });
    transaction.set(profileRef, { householdId: null, role: 'member', permissions: {} }, { merge: true });
    chores.filter(d => !d.data().isCompleted).forEach(d => transaction.update(d.ref, unassignChoreFields()));
    templates.forEach(d => transaction.update(d.ref, unassignTemplateFields(d)));
    transaction.set(householdRef.collection('auditLogs').doc(), {
      actorUid: caller.uid, actorEmail: caller.email, actorName: leaverName,
      action: 'member.left', targetUid: caller.uid, targetEmail: caller.email, createdAt: iso,
    });
    approverNotices(householdRef, approvers.docs.filter(d => d.id !== caller.uid), now, {
      title: 'Member left',
      // Sent to owners and admins only (member managers), who may see the email.
      message: `${leaverName || caller.email} left the household.`,
      sourceType: 'household-member-left',
      sourceId: caller.uid,
    }).forEach(([ref, data]) => transaction.set(ref, data));
  });
};

// Deleting: owner only, confirmed by typing the household name.
// 1. One transaction verifies the owner, marks the household `deletingAt`, sets every
//    membership to status 'deleting', revokes every invite, marks every wall tablet
//    `removed` (generation bumped) and revokes every unused device code. Rules grant
//    nothing to a non-active membership or a removed tablet (and refuse every tablet read
//    once `deletingAt` is set), so from this point no client can read or write household
//    data or files, and joining/leaving are refused on the server.
// 2. Every tablet's refresh tokens are revoked and its Auth user deleted, before any data
//    is deleted (best effort, retried; the daily sweep finishes what fails).
// 3. Files, then every data subcollection (devices included), are removed.
// 4. Profiles, invites, memberships and the household document go in one final batch.
// If step 3 or 4 fails, the household stays frozen and the owner can run delete again.
export const deleteHousehold = async (
  caller: VerifiedCaller,
  householdId: string,
  confirmName: string,
  now = new Date(),
  // Injectable for tests that force a failure after the tablets are signed out.
  steps: { deleteFiles?: (householdId: string) => Promise<void> } = {},
) => {
  const householdRef = adminDb.collection('households').doc(householdId);
  const invitesQuery = adminDb.collection('inviteCodes').where('householdId', '==', householdId);
  await adminDb.runTransaction(async transaction => {
    const [household, memberSnap, members, invites, devices] = await Promise.all([
      transaction.get(householdRef),
      transaction.get(householdRef.collection('members').doc(caller.uid)),
      transaction.get(householdRef.collection('members')),
      transaction.get(invitesQuery),
      readHouseholdDevicesForDeletion(transaction, householdRef),
    ]);
    if (!household.exists) throw new MembershipError('That household no longer exists.');
    const resuming = Boolean(household.get('deletingAt'));
    const member = memberSnap.exists ? memberSnap.data() || null : null;
    const allowedStatus = resuming ? ['deleting'] : ['active'];
    if (!member || member.role !== 'owner' || !allowedStatus.includes(member.status || 'active')) {
      throw new MembershipError('Only the household owner can delete it.');
    }
    if ((confirmName || '').trim() !== String(household.data()?.name || '').trim()) {
      throw new MembershipError('Type the household name exactly to confirm.');
    }
    if (resuming) return;
    transaction.update(householdRef, { deletingAt: Timestamp.fromDate(now), deletingByUid: caller.uid });
    members.docs.forEach(d => transaction.update(d.ref, { status: 'deleting' }));
    invites.docs.forEach(d => transaction.update(d.ref, { revokedAt: now.toISOString() }));
    markHouseholdDevicesRemoved(transaction, devices, caller.uid, now);
  });

  // Every tablet of the household (this run's, or a resumed run's) is signed out before
  // any data deletion.
  const deviceRecords = await householdRef.collection('devices').get();
  await revokeHouseholdDeviceUsers(deviceRecords.docs.map(d => d.id));

  await (steps.deleteFiles ?? deleteHouseholdFiles)(householdId);
  // The phone calendar feed's lookups live outside the household (audit CA-25).
  await deleteHouseholdCalendarFeeds(adminDb, householdId);
  const subcollections = await householdRef.listCollections();
  for (const collection of subcollections) {
    if (collection.id !== 'members') await adminDb.recursiveDelete(collection);
  }

  const [members, invites, deviceCodes] = await Promise.all([
    householdRef.collection('members').get(),
    adminDb.collection('inviteCodes').where('householdId', '==', householdId).get(),
    adminDb.collection('deviceCodes').where('householdId', '==', householdId).get(),
  ]);
  // Each member's email (the key of their profile) comes from their contact document.
  const contacts = await Promise.all(members.docs.map(d => memberContactRef(householdRef, d.id).get()));
  const emails = [...new Set(contacts.map(contactEmail).filter(Boolean))];
  const profiles = await Promise.all(emails.map(email => adminDb.collection('users').doc(email).get()));
  const batch = adminDb.batch();
  profiles.forEach(profile => {
    if (profile.exists && profile.data()?.householdId === householdId) {
      batch.set(profile.ref, { householdId: null, role: 'member', permissions: {} }, { merge: true });
    }
  });
  invites.docs.forEach(d => batch.delete(d.ref));
  deviceCodes.docs.forEach(d => batch.delete(d.ref));
  members.docs.forEach(d => {
    batch.delete(memberContactRef(householdRef, d.id));
    memberPinRefs(householdRef, d.id).forEach(ref => batch.delete(ref));
    batch.delete(d.ref);
  });
  batch.delete(householdRef);
  await batch.commit();
};

// ---------------------------------------------------------------------------
// Household management (rename, invites, roles, permissions, removal, transfer)
//
// Every operation runs in one transaction that re-reads the household and the
// actor's (and target's) membership records, applies the shared policy
// (`src/lib/household-policy.ts`), performs its writes and adds the activity-log
// entry. The actor in that entry always comes from the verified token and the
// time from the server clock; nothing the caller sends is trusted for either.
// ---------------------------------------------------------------------------

const INVITE_TTL_MS = 30 * 60 * 1000;
const INVITE_CODE_ATTEMPTS = 6;

type Tx = FirebaseFirestore.Transaction;
type DocRef = FirebaseFirestore.DocumentReference;
/** A membership record as the server uses it; `email` is read from the contact document ("" when none). */
type StoredMember = PolicyMember & { email: string; displayName?: string; guestPassHours?: number };

const requireId = (value: unknown, message: string): string => {
  if (typeof value !== 'string' || !value || value.length > 200 || value.includes('/')) {
    throw new MembershipError(message, 'invalid_input');
  }
  return value;
};

const enforce = (decision: PolicyDecision) => {
  if (!decision.ok) throw new MembershipError(refusalMessage(decision.reason), decision.reason);
};

const KNOWN_ROLES: readonly HouseholdRole[] = ['owner', 'admin', 'member', 'child', 'guest', 'newuser'];

// A role the rules do not recognize (legacy names included) grants nothing here either.
// The email comes from the member's contact document, never from the record.
// A guest pass that has ended (HO-14) makes the record inactive here, as in the rules.
const toStoredMember = (
  snapshot: FirebaseFirestore.DocumentSnapshot,
  contact?: FirebaseFirestore.DocumentSnapshot | null,
  now = new Date(),
): StoredMember | null => {
  const data = snapshot.exists ? snapshot.data() : null;
  if (!data) return null;
  const ended = guestPassEnded(data, now.getTime());
  return {
    uid: snapshot.id,
    role: KNOWN_ROLES.includes(data.role) ? data.role as HouseholdRole : 'newuser',
    status: ended && (data.status || 'active') === 'active' ? 'expired' : data.status || 'active',
    guestPass: hasGuestPass(data),
    ...(readGuestPassHours(data.guestPassHours) ? { guestPassHours: readGuestPassHours(data.guestPassHours)! } : {}),
    permissions: (data.permissions && typeof data.permissions === 'object' ? data.permissions : {}) as PermissionOverrides,
    email: contactEmail(contact),
    displayName: typeof data.displayName === 'string' && data.displayName ? data.displayName : undefined,
    kind: data.kind === 'identity' ? 'identity' : 'account',
  };
};

type ActorContext = {
  householdRef: DocRef;
  household: FirebaseFirestore.DocumentData;
  actor: StoredMember;
};

/** Reads the household and the caller's membership inside the transaction. */
const loadActor = async (transaction: Tx, caller: VerifiedCaller, householdId: unknown, now = new Date()): Promise<ActorContext> => {
  const id = requireId(householdId, 'That household no longer exists.');
  const householdRef = adminDb.collection('households').doc(id);
  const [householdSnap, actorSnap] = await Promise.all([
    transaction.get(householdRef),
    transaction.get(householdRef.collection('members').doc(caller.uid)),
  ]);
  if (!householdSnap.exists) throw new MembershipError('That household no longer exists.', 'not_found');
  if (householdSnap.get('deletingAt')) throw new MembershipError('This household is being deleted.', 'household_deleting');
  const actor = toStoredMember(actorSnap, null, now);
  if (!actor) throw new MembershipError('You are not part of this household.', 'not_member');
  // The actor's own email is the verified one from their token.
  return { householdRef, household: householdSnap.data() || {}, actor: { ...actor, email: caller.email } };
};

const loadTarget = async (transaction: Tx, householdRef: DocRef, targetUid: unknown, now = new Date()): Promise<{ ref: DocRef; target: StoredMember }> => {
  const uid = requireId(targetUid, 'That person is no longer in this household.');
  const ref = householdRef.collection('members').doc(uid);
  const [memberSnap, contactSnap] = await Promise.all([transaction.get(ref), transaction.get(memberContactRef(householdRef, uid))]);
  const target = toStoredMember(memberSnap, contactSnap, now);
  if (!target) throw new MembershipError('That person is no longer in this household.', 'not_found');
  return { ref, target };
};

type AuditDetails = Record<string, string | number | boolean | null>;

/** Activity-log entry authored by the server: the actor is the verified caller. */
const writeAudit = (
  transaction: Tx,
  context: ActorContext,
  caller: VerifiedCaller,
  now: Date,
  entry: { action: string; target?: StoredMember; details?: AuditDetails },
) => {
  transaction.set(context.householdRef.collection('auditLogs').doc(), {
    actorUid: caller.uid,
    actorEmail: caller.email,
    actorName: context.actor.displayName || caller.displayName || null,
    action: entry.action,
    ...(entry.target ? {
      targetUid: entry.target.uid,
      targetEmail: entry.target.email || null,
      targetName: entry.target.displayName || null,
    } : {}),
    createdAt: now.toISOString(),
    ...(entry.details ? { details: entry.details } : {}),
  });
};

/** The profile cache (`users/{email}`) is display data only; it never grants access. */
const setProfileCache = (transaction: Tx, email: string, fields: { householdId?: string | null; role?: HouseholdRole; permissions?: PermissionOverrides }) => {
  if (!email) return;
  // mergeFields replaces `permissions` as a whole, so cleared overrides do not linger.
  transaction.set(adminDb.collection('users').doc(email), fields, { mergeFields: Object.keys(fields) });
};

/**
 * Whether a person's profile cache may be updated for a change in this household
 * (HO-6): only a profile that exists and still points here. A missing profile is
 * never created as a stub, and one that points at another household is left alone;
 * either way the membership change itself goes ahead. A read, so call it before
 * the transaction's first write.
 */
const profileCachedHere = async (transaction: Tx, email: string | undefined, householdId: string): Promise<boolean> => {
  if (!email) return false;
  const snapshot = await transaction.get(adminDb.collection('users').doc(email));
  return snapshot.exists && snapshot.get('householdId') === householdId;
};

const requireHouseholdName = (raw: unknown): string => {
  const checked = readHouseholdName(raw);
  if (!checked.ok) throw new MembershipError(checked.message, 'invalid_input');
  return checked.name;
};

const HOUSEHOLD_ID_ATTEMPTS = 8;

/**
 * Create a household with the caller as its owner. One transaction writes the
 * household, the owner's membership and its contact document, the profile pointer and the
 * `household.created` activity entry. Refused while the caller still belongs to
 * another household (their profile points at a household where they have a
 * membership record). A candidate ID that already exists is never reused, and
 * `create` makes the write fail rather than overwrite an existing household.
 */
export const createHousehold = async (
  caller: VerifiedCaller,
  input: { name: unknown; timeZone?: unknown },
  now = new Date(),
): Promise<CreateHouseholdResult> => {
  const name = requireHouseholdName(input?.name);
  const timeZone = normalizeTimeZone(input?.timeZone);
  const profileRef = adminDb.collection('users').doc(caller.email);

  return adminDb.runTransaction(async transaction => {
    const [profileSnap, deletionSnap] = await Promise.all([transaction.get(profileRef), transaction.get(accountDeletionRef(caller.uid))]);
    refuseWhileDeletingAccount(deletionSnap, now);
    const profile = profileSnap.exists ? profileSnap.data() || {} : {};
    const currentHouseholdId = profile.householdId;
    if (typeof currentHouseholdId === 'string' && currentHouseholdId && !currentHouseholdId.includes('/')) {
      const existing = await transaction.get(
        adminDb.collection('households').doc(currentHouseholdId).collection('members').doc(caller.uid)
      );
      if (existing.exists) throw new MembershipError('Leave your current household before creating a new one.', 'conflict');
    }

    let householdRef: DocRef | null = null;
    for (let attempt = 0; attempt < HOUSEHOLD_ID_ATTEMPTS && !householdRef; attempt++) {
      const candidate = adminDb.collection('households').doc(householdIdFor(name, randomInt));
      if (!(await transaction.get(candidate)).exists) householdRef = candidate;
    }
    if (!householdRef) throw new MembershipError('Could not reserve a household ID. Please try again.', 'conflict');

    const iso = now.toISOString();
    // The name and photo the person chose in HomeHub; the token's are the fallback.
    // Public member data: never an email as the name (see syncMemberProfile).
    const displayName = publicMemberName(profile.displayName) || publicMemberName(caller.displayName) || undefined;
    const avatarUrl = membershipAvatarUrl(profile, caller.avatarUrl);
    // No emails on the household document (member privacy release C).
    const householdData: Omit<Household, 'id'> = {
      name,
      ownerUid: caller.uid,
      createdAt: iso,
      updatedAt: iso,
      // Reminders and recurring chores run on the server in this time zone.
      ...(timeZone ? { timeZone } : {}),
    };
    // No email on the record: it goes only into the protected contact document.
    const member = {
      uid: caller.uid,
      ...(displayName ? { displayName } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      role: 'owner',
      status: 'active',
      joinedAt: iso,
      approvedAt: iso,
      approvedByUid: caller.uid,
    } as HouseholdMember;

    transaction.create(householdRef, householdData);
    transaction.create(householdRef.collection('members').doc(caller.uid), member);
    transaction.set(memberContactRef(householdRef, caller.uid), memberContact(caller.email, now));
    setProfileCache(transaction, caller.email, { householdId: householdRef.id, role: 'owner', permissions: {} });
    writeAudit(transaction, {
      householdRef,
      household: householdData,
      actor: { uid: caller.uid, role: 'owner', status: 'active', permissions: {}, email: caller.email, displayName },
    }, caller, now, { action: 'household.created', details: { householdName: name } });
    return { household: { id: householdRef.id, ...householdData } as Household, member };
  });
};

/**
 * The people who may approve a pending person: active accounts (not kid profiles)
 * holding `household.manageMembers` and `household.view` (role default or override; the same
 * pair the rules require to read applicants, audit 3 HH-07).
 */
const approverUids = (members: FirebaseFirestore.QuerySnapshot): string[] => members.docs
  .map(d => toStoredMember(d))
  .filter((m): m is StoredMember => Boolean(m) && m!.kind !== 'identity' && holdsPermission(m, 'household.manageMembers') && holdsPermission(m, 'household.view'))
  .map(m => m.uid);

/**
 * Resolves the open "New member needs approval" and "still needs a household role"
 * notices about one pending person once their request is settled (approved, denied or
 * cancelled), so nobody is asked to act on something already done (HO-7, NO-10).
 * `aboutPerson` is read in the same transaction, before any write.
 */
const readPendingNotices = (transaction: Tx, householdRef: DocRef, uid: string) =>
  transaction.get(householdRef.collection('notifications').where('sourceId', '==', uid));

const resolvePendingNotices = (transaction: Tx, aboutPerson: FirebaseFirestore.QuerySnapshot, now: Date) => {
  aboutPerson.docs
    .filter(d => isOpenPendingNotice(d.data()))
    .forEach(d => transaction.update(d.ref, { resolvedAt: Timestamp.fromDate(now) }));
};

/**
 * The daily "still needs a household role" reminder (`household.manageMembers`).
 * Household Manager calls it when someone who can approve opens the page. A pending
 * person is due 24 hours after they asked to join, then every 24 hours (HO-7). For each
 * one due, one transaction stamps `lastNewUserReminderAt` and writes one notification
 * per person who may approve them (`household.manageMembers`), addressed to that person
 * alone, with an ID fixed per pending person, recipient and day, so overlapping visits
 * never duplicate it. Kids, guests and members without the permission get nothing.
 */
export const remindPendingMembers = async (caller: VerifiedCaller, householdId: string, now = new Date()): Promise<{ count: number }> => {
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    enforce(canRemindPendingMembers(context.actor));
    const members = await transaction.get(context.householdRef.collection('members'));
    const pending = members.docs.filter(d => d.get('role') === 'newuser');
    const due = pending.filter(d => pendingReminderDue(d.get('lastNewUserReminderAt'), now, d.get('joinedAt')));
    const recipients = approverUids(members);
    const iso = now.toISOString();
    const stateKey = pendingReminderStateKey(now);
    for (const person of due) {
      transaction.update(person.ref, { lastNewUserReminderAt: iso });
      for (const recipient of recipients) {
        transaction.set(context.householdRef.collection('notifications').doc(pendingReminderNoticeId(person.id, recipient, stateKey)), {
          householdId: context.householdRef.id,
          category: 'system',
          title: 'Pending member approval',
          // No applicant name (phase 6 re-audit, HH-07; as the join notice above).
          message: 'Someone still needs a household role.',
          createdAt: Timestamp.fromDate(now),
          expiresAt: Timestamp.fromMillis(now.getTime() + NOTIFICATION_TTL_MS),
          deepLink: '/household?tab=members',
          sourceType: PENDING_REMINDER_SOURCE_TYPE,
          sourceId: person.id,
          stateKey,
          // Whoever opened the page that sent it is not pushed about it (NO-11).
          createdByUid: caller.uid,
          // Only the people who may approve (HO-7).
          targetUserUid: recipient,
          audience: notificationAudience({ targetUserUid: recipient }),
          readBy: {},
          dismissedBy: {},
        });
      }
    }
    return { count: due.length };
  });
};

/**
 * Change the household's time zone (HO-19; D-6: every reminder, "today" and recurring
 * chore follows it). Owners and admins (role), as the rules allow for the same field;
 * the server validates the IANA name and logs the change with from/to.
 */
export const updateHouseholdTimeZone = async (
  caller: VerifiedCaller,
  householdId: string,
  rawTimeZone: unknown,
  now = new Date(),
): Promise<{ timeZone: string }> => {
  const timeZone = normalizeTimeZone(rawTimeZone);
  if (!timeZone) throw new MembershipError("That time zone isn't recognized. Pick one from the list.", 'invalid_input');
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    const actor = context.actor;
    if ((actor.status || 'active') !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
      throw new MembershipError('Only owners and admins can change the time zone.', 'missing_permission');
    }
    const previous = typeof context.household.timeZone === 'string' ? context.household.timeZone : '';
    if (previous === timeZone) return { timeZone };
    transaction.update(context.householdRef, { timeZone, updatedAt: now.toISOString() });
    writeAudit(transaction, context, caller, now, {
      action: 'household.time_zone_changed',
      details: { timeZone, previousTimeZone: previous || null },
    });
    return { timeZone };
  });
};

/** Rename the household (`household.manageMembers`). */
export const renameHousehold = async (caller: VerifiedCaller, householdId: string, rawName: string, now = new Date()): Promise<{ name: string }> => {
  const name = requireHouseholdName(rawName);
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    enforce(canRenameHousehold(context.actor));
    const previousName = typeof context.household.name === 'string' ? context.household.name : '';
    if (previousName === name) return { name };
    transaction.update(context.householdRef, { name, updatedAt: now.toISOString() });
    writeAudit(transaction, context, caller, now, {
      action: 'household.renamed',
      details: { householdName: name, previousName },
    });
    return { name };
  });
};

const randomInviteCode = () => {
  const segment = (length: number) => Array.from({ length }, () => INVITE_CHARS[randomInt(INVITE_CHARS.length)]).join('');
  return `${segment(4)}-${segment(4)}-${segment(2)}`;
};

const inviteIsActive = (data: FirebaseFirestore.DocumentData, now: Date): boolean => {
  if (data.revokedAt) return false;
  const maxUses = typeof data.maxUses === 'number' ? data.maxUses : 1;
  const useCount = typeof data.useCount === 'number' ? data.useCount : 0;
  if (useCount >= maxUses) return false;
  const expiresAt = toDate(data.expiresAt);
  return Boolean(expiresAt && expiresAt > now);
};

/**
 * Create a single-use invite code that lasts 30 minutes (`household.manageInvites`).
 * The code is generated here; a code that already exists is never reused.
 */
export const createInvite = async (
  caller: VerifiedCaller,
  householdId: string,
  now = new Date(),
  options: { suggestedRole?: unknown; guestPassHours?: unknown } = {},
): Promise<InviteCode> => {
  // A guest pass (HO-14): 4 hours, 1 day or 1 week, started when someone approves the
  // person as Guest. It always suggests Guest.
  const wantsPass = options.guestPassHours !== undefined && options.guestPassHours !== null;
  const guestPassHours = wantsPass ? readGuestPassHours(options.guestPassHours) : null;
  if (wantsPass && !guestPassHours) throw new MembershipError('Choose 4 hours, 1 day or 1 week for a guest pass.', 'invalid_input');
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    enforce(canManageInvites(context.actor));
    // An optional role to suggest to whoever approves (HO-16): assignable and strictly
    // below the creator's own. Approval still applies the approver's own policy.
    const requestedRole = guestPassHours ? 'guest' : options.suggestedRole;
    const wantsRole = requestedRole !== undefined && requestedRole !== null && requestedRole !== '';
    const suggestedRole = wantsRole ? suggestedRoleFor(requestedRole, rank(context.actor.role), rank) : null;
    if (wantsRole && !suggestedRole) throw new MembershipError(refusalMessage('role_too_high'), 'role_too_high');
    let inviteRef: DocRef | null = null;
    for (let attempt = 0; attempt < INVITE_CODE_ATTEMPTS && !inviteRef; attempt++) {
      const candidate = adminDb.collection('inviteCodes').doc(randomInviteCode());
      if (!(await transaction.get(candidate)).exists) inviteRef = candidate;
    }
    if (!inviteRef) throw new MembershipError('Could not create an invite code. Please try again.', 'conflict');
    const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
    const invite: InviteCode = {
      id: inviteRef.id,
      code: inviteRef.id,
      householdId: context.householdRef.id,
      householdName: typeof context.household.name === 'string' ? context.household.name : '',
      createdByUid: caller.uid,
      createdByEmail: caller.email,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      maxUses: 1,
      useCount: 0,
      ...(suggestedRole ? { suggestedRole } : {}),
      ...(guestPassHours ? { guestPassHours } : {}),
    };
    transaction.set(inviteRef, { ...invite, expiresAt: Timestamp.fromDate(expiresAt) });
    writeAudit(transaction, context, caller, now, {
      action: 'invite.generated',
      details: { code: invite.code, ...(suggestedRole ? { suggestedRole } : {}), ...(guestPassHours ? { guestPassHours } : {}) },
    });
    return invite;
  });
};

/** Revoke one invite code of this household (`household.manageInvites`). */
export const revokeInvite = async (caller: VerifiedCaller, householdId: string, rawCode: string, now = new Date()): Promise<{ code: string }> => {
  const code = normalizeInviteCode(typeof rawCode === 'string' ? rawCode : '');
  if (!code) throw new MembershipError('That invite code was not found.', 'not_found');
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    enforce(canManageInvites(context.actor));
    const inviteRef = adminDb.collection('inviteCodes').doc(code);
    const inviteSnap = await transaction.get(inviteRef);
    // A code of another household is reported exactly like one that does not exist.
    if (!inviteSnap.exists || inviteSnap.get('householdId') !== context.householdRef.id) {
      throw new MembershipError('That invite code was not found.', 'not_found');
    }
    if (inviteSnap.get('revokedAt')) return { code };
    transaction.update(inviteRef, { revokedAt: now.toISOString() });
    writeAudit(transaction, context, caller, now, { action: 'invite.revoked', details: { code } });
    return { code };
  });
};

/** Revoke every invite code that could still be used (`household.manageInvites`). */
export const revokeAllInvites = async (caller: VerifiedCaller, householdId: string, now = new Date()): Promise<{ count: number }> => {
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    enforce(canManageInvites(context.actor));
    const invites = await transaction.get(adminDb.collection('inviteCodes').where('householdId', '==', context.householdRef.id));
    const active = invites.docs.filter(d => inviteIsActive(d.data(), now));
    if (active.length === 0) return { count: 0 };
    active.forEach(d => transaction.update(d.ref, { revokedAt: now.toISOString() }));
    writeAudit(transaction, context, caller, now, { action: 'invite.revoked_all', details: { count: active.length } });
    return { count: active.length };
  });
};

/**
 * Approve a pending person or change a member's role (`household.manageMembers`,
 * target strictly below the actor, new role strictly below the actor). A role
 * change resets the member's permission overrides, as it always has.
 */
export const changeMemberRole = async (
  caller: VerifiedCaller,
  householdId: string,
  targetUid: string,
  nextRole: HouseholdRole,
  now = new Date(),
): Promise<{ role: HouseholdRole; approved: boolean }> => {
  if (typeof nextRole !== 'string' || !assignableRoles.includes(nextRole)) {
    throw new MembershipError(refusalMessage('role_not_assignable'), 'role_not_assignable');
  }
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    const { ref, target } = await loadTarget(transaction, context.householdRef, targetUid, now);
    enforce(canAssignRole(context.actor, target, nextRole));
    const approving = target.role === 'newuser';
    if (target.role === nextRole && target.status === 'active') return { role: nextRole, approved: false };
    const aboutTarget = approving ? await readPendingNotices(transaction, context.householdRef, target.uid) : null;
    const cacheProfile = await profileCachedHere(transaction, target.email, context.householdRef.id);
    const iso = now.toISOString();
    // Guest passes (HO-14): approving a guest-pass invitee as Guest starts the pass; any
    // other role (on approval or later) makes them a full member with no end time.
    const startsPass = approving && nextRole === 'guest' && target.guestPassHours;
    const accessUntil = startsPass ? Timestamp.fromMillis(now.getTime() + target.guestPassHours! * 60 * 60 * 1000) : null;
    const keepsPass = !approving && nextRole === 'guest' && target.guestPass;
    transaction.update(ref, {
      role: nextRole,
      status: 'active',
      permissions: {},
      approvedAt: iso,
      approvedByUid: caller.uid,
      ...(accessUntil ? { accessUntil } : keepsPass ? {} : { accessUntil: FieldValue.delete() }),
      ...(approving ? { guestPassHours: FieldValue.delete(), suggestedRole: FieldValue.delete() } : {}),
    });
    if (cacheProfile) setProfileCache(transaction, target.email, { role: nextRole, permissions: {} });
    writeAudit(transaction, context, caller, now, {
      action: approving ? 'member.approved' : 'member.role_changed',
      target,
      details: {
        role: nextRole,
        previousRole: target.role,
        ...(accessUntil ? { accessUntil: accessUntil.toDate().toISOString() } : {}),
      },
    });
    if (aboutTarget) resolvePendingNotices(transaction, aboutTarget, now);
    // The person themself is told, wherever they are signed in (HO-1, HO-28): addressed
    // to them alone, so it reaches their phone as a push too.
    const notice = memberRoleNotice({
      approved: approving,
      role: nextRole,
      previousRole: target.role,
      householdName: typeof context.household.name === 'string' ? context.household.name : '',
    });
    transaction.set(context.householdRef.collection('notifications').doc(memberNoticeId(notice.sourceType, target.uid, now)), {
      householdId: context.householdRef.id,
      category: 'system',
      title: notice.title,
      message: notice.message,
      createdAt: Timestamp.fromDate(now),
      expiresAt: Timestamp.fromMillis(now.getTime() + NOTIFICATION_TTL_MS),
      deepLink: notice.deepLink,
      sourceType: notice.sourceType,
      sourceId: target.uid,
      stateKey: String(now.getTime()),
      targetUserUid: target.uid,
      audience: notificationAudience({ targetUserUid: target.uid }),
      readBy: {},
      dismissedBy: {},
    });
    return { role: nextRole, approved: approving };
  });
};

const readOverrides = (input: unknown): PermissionOverrides => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new MembershipError('Those permissions could not be read. Please try again.', 'invalid_input');
  }
  const known = new Set<string>(householdPermissions);
  const result: PermissionOverrides = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!known.has(key) || typeof value !== 'boolean') {
      throw new MembershipError('Those permissions could not be read. Please try again.', 'invalid_input');
    }
    const permission = key as HouseholdPermission;
    if (value && isOwnerOnlyPermission(permission)) throw new MembershipError(refusalMessage('owner_only'), 'owner_only');
    result[permission] = value;
  }
  return result;
};

/**
 * Replace a member's permission overrides (`household.manageRoles`; never your
 * own, never someone at or above your rank, never granting what you do not hold).
 * Only differences from the role default are stored. `expectedRole` is the role
 * the editor was showing: if the role changed meanwhile, nothing is saved.
 */
export const updateMemberPermissions = async (
  caller: VerifiedCaller,
  householdId: string,
  targetUid: string,
  overrides: PermissionOverrides,
  expectedRole?: HouseholdRole,
  now = new Date(),
): Promise<{ permissions: PermissionOverrides }> => {
  const requested = readOverrides(overrides);
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    const { ref, target } = await loadTarget(transaction, context.householdRef, targetUid, now);
    // Who may edit whom comes first, so that refusal never depends on the payload.
    enforce(canEditPermissions(context.actor, target));
    if (expectedRole !== undefined && expectedRole !== target.role) {
      throw new MembershipError('Their role just changed. Check their permissions again before saving.', 'conflict');
    }
    const next = normalizeOverrides(target.role, requested);
    const changes = permissionChanges(target.role, target.permissions, next);
    enforce(canEditPermissions(context.actor, target, changes));
    const changed = Object.keys(changes) as HouseholdPermission[];
    if (changed.length === 0) return { permissions: next };
    const cacheProfile = await profileCachedHere(transaction, target.email, context.householdRef.id);
    transaction.update(ref, { permissions: next });
    if (cacheProfile) setProfileCache(transaction, target.email, { permissions: next });
    writeAudit(transaction, context, caller, now, {
      action: 'member.permissions_changed',
      target,
      details: {
        granted: changed.filter(p => changes[p]).join(', '),
        revoked: changed.filter(p => !changes[p]).join(', '),
      },
    });
    return { permissions: next };
  });
};

/**
 * Remove a member or deny a pending request (`household.manageMembers`, target
 * strictly below the actor; the owner can never be removed). Their open chores
 * and recurring templates become unassigned; completed chores keep their history.
 */
/**
 * The removal body for an account (not a kid profile or tablet pass), inside the caller's
 * transaction: all reads first, then the record, contact, PIN and tablet state go, open
 * chores and recurring templates are unassigned, stats are folded, the profile pointer
 * is cleared and the activity entry is written by `audit`. Shared by `removeMember`
 * and the guest-pass sweep (`expireGuestPasses`).
 */
const removeAccountInTransaction = async (
  transaction: Tx,
  context: ActorContext,
  ref: DocRef,
  target: StoredMember,
  now: Date,
  audit: (denied: boolean) => void,
): Promise<{ denied: boolean }> => {
  const profileRef = target.email ? adminDb.collection('users').doc(target.email) : null;
  // Assigned by email (older records) or by uid. Chores: open ones only (HO-5, HO-22), so a
  // long-standing member's history is neither read nor touched.
  const openOnly = (name: string, query: FirebaseFirestore.Query) => name === 'chores' ? query.where('isCompleted', '==', false) : query;
  const byEmail = (name: string) => target.email
    ? transaction.get(openOnly(name, context.householdRef.collection(name).where('assignedToEmail', '==', target.email)))
    : Promise.resolve(null);
  const byUid = (name: string) => transaction.get(openOnly(name, context.householdRef.collection(name).where('assignedToUid', '==', target.uid)));
  const [profileSnap, choresByEmail, choresByUid, templatesByEmail, templatesByUid, contactSnap, statsSnap, opsSnap] = await Promise.all([
    profileRef ? transaction.get(profileRef) : Promise.resolve(null),
    byEmail('chores'),
    byUid('chores'),
    byEmail('chore-templates'),
    byUid('chore-templates'),
    transaction.get(memberContactRef(context.householdRef, target.uid)),
    transaction.get(context.householdRef.collection('stats')),
    transaction.get(formerMembersRef(context.householdRef)),
  ]);
  const chores = assignedDocs(choresByEmail, choresByUid, target.email);
  const templates = assignedDocs(templatesByEmail, templatesByUid, target.email);
  const tabletState = await readMemberTabletState(transaction, context.householdRef, target.uid);
  const denied = target.role === 'newuser';
  const aboutTarget = denied ? await readPendingNotices(transaction, context.householdRef, target.uid) : null;

  const iso = now.toISOString();
  transaction.delete(ref);
  transaction.delete(memberContactRef(context.householdRef, target.uid));
  memberPinRefs(context.householdRef, target.uid).forEach(pinRef => transaction.delete(pinRef));
  tabletState.forEach(stateRef => transaction.delete(stateRef));
  // The email upkeep credited them by: the contact document's, else the record's.
  const departingEmail = contactEmailOf(contactSnap.exists ? contactSnap.data() : undefined) || target.email;
  if (!denied) {
    foldDepartingStatsKey(transaction, statsSnap, target.uid, departingEmail);
    recordDepartedIdentity(transaction, context.householdRef, opsSnap, target.uid, departingEmail, now);
    // HH-11: the download links they may have copied stop working (functions/src/shared/link-rotation.ts).
    requestLinkRotation(transaction, context.householdRef, FieldValue);
  }
  transaction.update(context.householdRef, {
    ...legacyMemberEmailRemoval(context.household, target.email),
    updatedAt: iso,
  });
  // Only a profile that still points here is cleared.
  if (profileRef && profileSnap?.exists && profileSnap.data()?.householdId === context.householdRef.id) {
    setProfileCache(transaction, target.email, { householdId: null, role: 'member', permissions: {} });
  }
  chores.filter(d => !d.data().isCompleted).forEach(d => transaction.update(d.ref, unassignChoreFields()));
  templates.forEach(d => transaction.update(d.ref, unassignTemplateFields(d)));
  audit(denied);
  if (aboutTarget) resolvePendingNotices(transaction, aboutTarget, now);
  return { denied };
};

export const removeMember = async (caller: VerifiedCaller, householdId: string, targetUid: string, now = new Date()): Promise<{ denied: boolean }> => {
  let removedIdentity: string | null = null;
  const result = await adminDb.runTransaction(async transaction => {
    removedIdentity = null;
    const context = await loadActor(transaction, caller, householdId, now);
    const { ref, target } = await loadTarget(transaction, context.householdRef, targetUid, now);
    // A kid profile or tablet guest pass is removed by the identity body, with its authority (owner or admin role).
    if (target.kind === 'identity') {
      requireIdentityManager(context.actor);
      await removeIdentityInTransaction(transaction, context.householdRef, target, {
        uid: caller.uid, name: context.actor.displayName || caller.displayName || null,
      }, now);
      removedIdentity = target.uid;
      return { denied: false };
    }
    enforce(canManageMember(context.actor, target));
    return removeAccountInTransaction(transaction, context, ref, target, now, denied => writeAudit(transaction, context, caller, now, {
      action: 'member.removed',
      target,
      ...(denied ? { details: { pending: true } } : {}),
    }));
  });
  if (removedIdentity) await deleteIdentityAvatarFiles(householdId, removedIdentity);
  return result;
};

/**
 * Removes every guest pass that has ended (HO-14, HO-24): account passes through the
 * account removal body, tablet passes through the identity body, each in its own
 * transaction that re-reads the record and removes it only if its pass has still ended
 * (a pass extended or promoted meanwhile is kept). Logged as `member.guest_pass_ended`
 * with no person as the actor ("HomeHub"). Any approved member may trigger it: it only
 * does what time already decided, and the rules and server refuse an ended pass anyway.
 */
export const expireGuestPasses = async (caller: VerifiedCaller, householdId: string, now = new Date()): Promise<{ count: number }> => {
  const id = requireId(householdId, 'That household no longer exists.');
  const householdRef = adminDb.collection('households').doc(id);
  const callerSnap = await householdRef.collection('members').doc(caller.uid).get();
  const callerMember = toStoredMember(callerSnap, null, now);
  if (!callerMember || callerMember.status !== 'active' || callerMember.role === 'newuser') {
    throw new MembershipError('You are not part of this household.', 'not_member');
  }
  const candidates = await householdRef.collection('members').where('accessUntil', '<=', Timestamp.fromDate(now)).get();
  let count = 0;
  for (const candidate of candidates.docs) {
    const removed = await adminDb.runTransaction(async transaction => {
      const householdSnap = await transaction.get(householdRef);
      if (!householdSnap.exists || householdSnap.get('deletingAt')) return false;
      const [snap, contactSnap] = await Promise.all([transaction.get(candidate.ref), transaction.get(memberContactRef(householdRef, candidate.id))]);
      if (!snap.exists || !guestPassEnded(snap.data(), now.getTime())) return false;
      const target = toStoredMember(snap, contactSnap, now)!;
      const context: ActorContext = { householdRef, household: householdSnap.data() || {}, actor: callerMember };
      const until = accessUntilMs(snap.get('accessUntil'));
      const auditEntry = () => transaction.set(householdRef.collection('auditLogs').doc(), {
        actorUid: null,
        actorEmail: null,
        actorName: null,
        action: 'member.guest_pass_ended',
        targetUid: target.uid,
        targetEmail: target.email || null,
        targetName: target.displayName || null,
        createdAt: now.toISOString(),
        details: { accessUntil: until === null ? null : new Date(until).toISOString(), tablet: target.kind === 'identity' },
      });
      if (target.kind === 'identity') {
        await removeIdentityInTransaction(transaction, householdRef, target, { uid: '', name: null }, now, { silent: true });
        auditEntry();
        return true;
      }
      await removeAccountInTransaction(transaction, context, candidate.ref, target, now, auditEntry);
      return true;
    });
    if (removed) count += 1;
  }
  return { count };
};

// ---------------------------------------------------------------------------
// Kid profiles (child identities; docs/modules/devices/README.md, "Actors")
//
// `members/kid_<id>` records with `kind: 'identity'`, role Child, no contact document,
// no Auth user and no email. Created, edited and removed by owners and admins (role)
// through src/lib/server/child-identities.ts; `removeMember` routes a kid profile here.
// ---------------------------------------------------------------------------

/** Owners and admins (role, active) manage kid profiles (JC-22). */
export const requireIdentityManager = (actor: PolicyMember) => {
  if ((actor.status ?? 'active') !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
    throw new MembershipError('Only owners and admins can manage kid profiles.', 'missing_permission');
  }
};

/**
 * The removal body for a kid profile, inside the caller's transaction (all reads first):
 * open chores and recurring templates assigned to it become unassigned, completed chores
 * keep their history (stats are keyed by uid, so nothing needs folding), and the record
 * and its PIN documents are deleted. The avatar file is deleted after the commit
 * (`deleteIdentityAvatarFiles`).
 */
export const removeIdentityInTransaction = async (
  transaction: FirebaseFirestore.Transaction,
  householdRef: FirebaseFirestore.DocumentReference,
  target: { uid: string; displayName?: string },
  actor: { uid: string; name: string | null },
  now: Date,
  // The guest-pass sweep writes its own activity entry (member.guest_pass_ended).
  options: { silent?: boolean } = {},
) => {
  const [chores, templates, tabletState] = await Promise.all([
    transaction.get(householdRef.collection('chores').where('assignedToUid', '==', target.uid).where('isCompleted', '==', false)),
    transaction.get(householdRef.collection('chore-templates').where('assignedToUid', '==', target.uid)),
    readMemberTabletState(transaction, householdRef, target.uid),
  ]);
  transaction.delete(householdRef.collection('members').doc(target.uid));
  memberPinRefs(householdRef, target.uid).forEach(ref => transaction.delete(ref));
  tabletState.forEach(ref => transaction.delete(ref));
  chores.docs.filter(d => !d.data().isCompleted).forEach(d => transaction.update(d.ref, unassignChoreFields()));
  templates.docs.forEach(d => transaction.update(d.ref, unassignTemplateFields(d)));
  transaction.update(householdRef, { updatedAt: now.toISOString() });
  if (options.silent) return;
  writeDeviceAudit(transaction, householdRef, {
    action: isGuestIdentityUid(target.uid) ? 'guest.removed' : 'child.removed', actorUid: actor.uid, actorName: actor.name, via: 'members',
    targetUid: target.uid, targetName: target.displayName ?? null,
  }, now);
};

/** Deletes a kid profile's photo files (best effort, after the removal commits). */
export const deleteIdentityAvatarFiles = async (householdId: string, uid: string) => {
  const bucket = adminStorageBucket();
  if (!bucket) return;
  await bucket.deleteFiles({ prefix: `households/${householdId}/members/${uid}/avatar/` })
    .catch(error => console.warn('Kid profile photo could not be deleted.', error instanceof Error ? error.message : String(error)));
};

/**
 * Hand the household to another approved member. Owner only, always: no
 * permission override can allow it. The previous owner becomes an admin, and
 * both people's overrides are cleared.
 */
export const transferOwnership = async (caller: VerifiedCaller, householdId: string, targetUid: string, now = new Date()): Promise<{ ownerUid: string }> => {
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId, now);
    const { ref, target } = await loadTarget(transaction, context.householdRef, targetUid, now);
    enforce(canTransferOwnership(context.actor, target));
    const [cacheTarget, cacheCaller] = await Promise.all([
      profileCachedHere(transaction, target.email, context.householdRef.id),
      profileCachedHere(transaction, caller.email, context.householdRef.id),
    ]);
    const iso = now.toISOString();
    // The owner is `ownerUid`; a legacy `ownerEmail` (the previous owner's) is removed, never rewritten.
    transaction.update(context.householdRef, {
      ownerUid: target.uid,
      ...('ownerEmail' in context.household ? { ownerEmail: FieldValue.delete() } : {}),
      updatedAt: iso,
    });
    transaction.update(ref, { role: 'owner', status: 'active', permissions: {} });
    transaction.update(context.householdRef.collection('members').doc(caller.uid), { role: 'admin', status: 'active', permissions: {} });
    if (cacheTarget) setProfileCache(transaction, target.email, { role: 'owner', permissions: {} });
    if (cacheCaller) setProfileCache(transaction, caller.email, { role: 'admin', permissions: {} });
    writeAudit(transaction, context, caller, now, { action: 'ownership.transferred', target });
    const householdName = typeof context.household.name === 'string' && context.household.name ? context.household.name : 'the household';
    // One household-wide notice per transfer; a transaction retry reuses the ID.
    transaction.set(context.householdRef.collection('notifications').doc(`household-ownership-transfer-${target.uid}-${now.getTime()}`), {
      householdId: context.householdRef.id,
      category: 'system',
      title: 'Household ownership transferred',
      // Household-wide: the name only, never the email.
      message: `${publicMemberName(target.displayName) || 'A member'} is now the owner of ${householdName}.`,
      createdAt: Timestamp.fromDate(now),
      expiresAt: Timestamp.fromMillis(now.getTime() + NOTIFICATION_TTL_MS),
      deepLink: '/household',
      sourceType: 'household-ownership-transfer',
      sourceId: target.uid,
      stateKey: String(now.getTime()),
      // The owner who tapped it is not pushed about it (NO-11).
      createdByUid: caller.uid,
      audience: notificationAudience({}),
      readBy: {},
      dismissedBy: {},
    });
    return { ownerUid: target.uid };
  });
};

// ---------------------------------------------------------------------------
// Public member data
//
// Housemates see each other through the membership records (name, photo, role,
// status, join time), never through each other's profiles. Members cannot write
// their own record under the rules, so a change of name or photo reaches it here.
// ---------------------------------------------------------------------------

// Same bound and email check as publicDisplayName (src/lib/member-directory.ts).
const MEMBER_NAME_MAX = 80;
const AVATAR_URL_MAX = 2048;

/** A profile name fit for housemates: trimmed, bounded, and never an email address. */
const publicMemberName = (value: unknown): string | null => {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || /\S+@\S+/.test(name)) return null;
  return name.slice(0, MEMBER_NAME_MAX);
};

// A photo in an email-named Storage folder carries the email: never public.
const publicAvatarUrl = (value: unknown): string | null =>
  typeof value === 'string' && value.startsWith('https://') && value.length <= AVATAR_URL_MAX &&
    !isEmailFolderPhotoUrl(value) ? value : null;

/**
 * PR-24: the caller chooses their own member colour (1-8, or null for automatic).
 * An owner or admin may change another member's colour when two clash (HO-19
 * ruling), within `canManageMember` (never someone of equal or higher rank); kid
 * profiles follow their own managers (owners and admins).
 */
export const setMemberColor = async (caller: VerifiedCaller, householdId: string, targetUid: string | null | undefined, rawColor: unknown, now = new Date()): Promise<{ color: number | null }> => {
  const color = parseMemberColor(rawColor);
  if (color === undefined) throw new MembershipError('Choose one of the eight colours.', 'invalid_input');
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId);
    if ((context.actor.status ?? 'active') !== 'active') throw new MembershipError('You are not part of this household yet.', 'not_member');
    const uid = targetUid && targetUid !== caller.uid ? targetUid : caller.uid;
    let ref = context.householdRef.collection('members').doc(caller.uid);
    if (uid !== caller.uid) {
      const loaded = await loadTarget(transaction, context.householdRef, uid);
      if (loaded.target.kind === 'identity') requireIdentityManager(context.actor);
      else enforce(canManageMember(context.actor, loaded.target));
      ref = loaded.ref;
      writeAudit(transaction, context, caller, now, { action: 'member.color_changed', target: loaded.target, details: { color } });
    }
    transaction.update(ref, { color: color ?? FieldValue.delete() });
    return { color };
  });
};

/**
 * PR-25: the caller's own opt-in birthday (month and day, no year), shown to the
 * household as a celebration on its day; null removes it. Only ever self-entered:
 * nobody sets another member's birthday, and Google's is never collected.
 */
export const setMyBirthday = async (caller: VerifiedCaller, householdId: string, rawBirthday: unknown): Promise<{ birthday: Birthday | null }> => {
  const birthday = parseBirthday(rawBirthday);
  if (birthday === undefined) throw new MembershipError('Choose a real month and day.', 'invalid_input');
  return adminDb.runTransaction(async transaction => {
    const context = await loadActor(transaction, caller, householdId);
    if ((context.actor.status ?? 'active') !== 'active') throw new MembershipError('You are not part of this household yet.', 'not_member');
    transaction.update(context.householdRef.collection('members').doc(caller.uid), { birthday: birthday ?? FieldValue.delete() });
    return { birthday };
  });
};

export type MemberProfileSync = { displayName: string | null; avatarUrl: string | null; changed: boolean };

/**
 * Copies the caller's own display name and photo from their profile
 * (`users/{email}`, read on the server, never taken from the request) onto their
 * membership record, so everyone in the household sees the current values. Only
 * those two fields change; a pending person may sync too (approvers see the name).
 */
export const syncMemberProfile = async (caller: VerifiedCaller, householdId: string): Promise<MemberProfileSync> => {
  const id = requireId(householdId, 'That household no longer exists.');
  const householdRef = adminDb.collection('households').doc(id);
  const memberRef = householdRef.collection('members').doc(caller.uid);
  const profileRef = adminDb.collection('users').doc(caller.email);
  return adminDb.runTransaction(async transaction => {
    const [householdSnap, memberSnap, profileSnap] = await Promise.all([
      transaction.get(householdRef),
      transaction.get(memberRef),
      transaction.get(profileRef),
    ]);
    if (!householdSnap.exists) throw new MembershipError('That household no longer exists.', 'not_found');
    if (householdSnap.get('deletingAt')) throw new MembershipError('This household is being deleted.', 'household_deleting');
    const status = memberSnap.exists ? (memberSnap.get('status') || 'active') : null;
    if (status !== 'active' && status !== 'pending') throw new MembershipError('You are not part of this household.', 'not_member');

    const profile = profileSnap.exists ? profileSnap.data() || {} : {};
    const displayName = publicMemberName(profile.displayName);
    const avatarUrl = publicAvatarUrl(profile.avatarUrl);
    const updates: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> = {};
    const storedName = memberSnap.get('displayName');
    const storedAvatar = memberSnap.get('avatarUrl');
    if ((typeof storedName === 'string' ? storedName : null) !== displayName) {
      updates.displayName = displayName ?? FieldValue.delete();
    }
    if ((typeof storedAvatar === 'string' && storedAvatar ? storedAvatar : null) !== avatarUrl) {
      updates.avatarUrl = avatarUrl;
    }
    const changed = Object.keys(updates).length > 0;
    if (changed) transaction.update(memberRef, updates);
    return { displayName, avatarUrl, changed };
  });
};
