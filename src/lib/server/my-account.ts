import 'server-only';

import { adminAuth, adminDb, adminStorageBucket } from '@/lib/server/firebase-admin';
import { MembershipError, accountDeletionRef, leaveHousehold, type VerifiedCaller } from '@/lib/server/household-membership';
import { randomUUID } from 'node:crypto';
import {
  ACCOUNT_DELETION_ALREADY_RUNNING,
  DELETION_BLOCKER_COPY,
  accountDeletionRunning,
  accountDeletionBlocker,
  exportableProfile,
  isMyAssignedChore,
  isMyCompletedChore,
  isMyNotification,
  isRecentSignIn,
  selectMine,
  toPlain,
  uniqueById,
} from '@/lib/profile/account-data';
import { canSeeCategory, memberCanView } from '@functions/shared/push-audience';
import { getMemberPermissions } from '@/lib/permissions';
import type { HouseholdMember } from '@/lib/types';

/**
 * "Download my data" (audit PR-26). Everything is read on the server for the
 * verified caller only: their profile (without device push tokens), how many
 * devices get their pushes, their own membership record and household name, chores
 * assigned to or completed by them, and notifications addressed to them. Nothing of
 * another member is included (no emails, no PINs: PIN material lives in separate
 * documents that are not read). Lists are capped so the file stays small.
 *
 * Older records name the person by email instead of (or as well as) the account ID,
 * so candidates are read by both and then filtered with the rules every other reader
 * uses (`isMyAssignedChore`, `isMyCompletedChore`, `isMyNotification` in
 * src/lib/profile/account-data.ts); the cap applies after that filter.
 */
export const EXPORT_LIST_CAP = 500;
/** Upper bound on the documents read per candidate query. */
const EXPORT_CANDIDATE_LIMIT = 2000;

export type MyDataExport = {
  format: 'homehub-my-data/1';
  exportedAt: string;
  account: { uid: string; email: string };
  profile: Record<string, unknown> | null;
  pushDevices: number;
  household: { id: string; name: string | null; membership: Record<string, unknown> } | null;
  choresAssigned: Array<Record<string, unknown>>;
  choresCompleted: Array<Record<string, unknown>>;
  notifications: Array<Record<string, unknown>>;
  notes: string[];
};

const CHORE_FIELDS = ['task', 'dueDate', 'originalDueDate', 'isCompleted', 'completedAt', 'roomIds', 'notes'] as const;
const NOTIFICATION_FIELDS = ['category', 'title', 'message', 'createdAt', 'deepLink'] as const;

const pick = (id: string, data: Record<string, unknown>, fields: readonly string[]) =>
  ({ id, ...Object.fromEntries(fields.filter((field) => field in data).map((field) => [field, toPlain(data[field])])) });

export async function exportMyData(caller: VerifiedCaller, now = new Date()): Promise<MyDataExport> {
  const profileRef = adminDb.collection('users').doc(caller.email);
  const [profileSnap, pushSnap] = await Promise.all([profileRef.get(), profileRef.collection('private').doc('push').get()]);
  const profile = profileSnap.exists ? profileSnap.data() ?? {} : undefined;
  const tokens = pushSnap.exists ? pushSnap.get('fcmTokens') : [];
  const householdId = typeof profile?.householdId === 'string' && profile.householdId ? profile.householdId : null;

  let household: MyDataExport['household'] = null;
  let choresAssigned: MyDataExport['choresAssigned'] = [];
  let choresCompleted: MyDataExport['choresCompleted'] = [];
  let notifications: MyDataExport['notifications'] = [];
  if (householdId) {
    const houseRef = adminDb.collection('households').doc(householdId);
    const [houseSnap, memberSnap] = await Promise.all([houseRef.get(), houseRef.collection('members').doc(caller.uid).get()]);
    if (houseSnap.exists && memberSnap.exists) {
      household = {
        id: householdId,
        name: typeof houseSnap.get('name') === 'string' ? houseSnap.get('name') as string : null,
        membership: toPlain(memberSnap.data() ?? {}) as Record<string, unknown>,
      };
      const chores = houseRef.collection('chores');
      const notices = houseRef.collection('notifications');
      const read = (query: FirebaseFirestore.Query) =>
        query.limit(EXPORT_CANDIDATE_LIMIT).get().then((snap) => snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> })));
      const [byAssigneeUid, byAssigneeEmail, byCompleterUid, byCompleterEmail, byAudience, byTargetUid, byTargetEmail] = await Promise.all([
        read(chores.where('assignedToUid', '==', caller.uid)),
        read(chores.where('assignedToEmail', '==', caller.email)),
        read(chores.where('completedByUid', '==', caller.uid)),
        read(chores.where('completedByEmail', '==', caller.email)),
        read(notices.where('audience', 'array-contains', caller.uid)),
        read(notices.where('targetUserUid', '==', caller.uid)),
        read(notices.where('targetUserEmail', '==', caller.email)),
      ]);
      const person = { uid: caller.uid, email: caller.email };
      const assignedCandidates = uniqueById(byAssigneeUid, byAssigneeEmail);
      choresAssigned = selectMine(assignedCandidates, isMyAssignedChore, person, EXPORT_LIST_CAP)
        .map((d) => pick(d.id, d.data, CHORE_FIELDS));
      // A completion recorded before attribution existed counts for its assignee.
      choresCompleted = selectMine(uniqueById(byCompleterUid, byCompleterEmail, assignedCandidates), isMyCompletedChore, person, EXPORT_LIST_CAP)
        .map((d) => pick(d.id, d.data, CHORE_FIELDS));
      // Audit 3 HH-05: only notices of categories the person may view now (as the bell).
      const membership = memberSnap.data() ?? {};
      // Phase 6 re-audit: and only while the person may see notifications at all (as the bell).
      const seesNotices = getMemberPermissions(membership as HouseholdMember)['notifications.view'] === true;
      const visibleMine = (data: Record<string, unknown>, who: typeof person) =>
        seesNotices && isMyNotification(data, who) && canSeeCategory(data.category, (permission) => memberCanView(membership, permission));
      notifications = selectMine(uniqueById(byAudience, byTargetUid, byTargetEmail), visibleMine, person, EXPORT_LIST_CAP)
        .map((d) => pick(d.id, d.data, NOTIFICATION_FIELDS));
    }
  }

  return {
    format: 'homehub-my-data/1',
    exportedAt: now.toISOString(),
    account: { uid: caller.uid, email: caller.email },
    profile: exportableProfile(profile),
    pushDevices: Array.isArray(tokens) ? tokens.length : 0,
    household,
    choresAssigned,
    choresCompleted,
    notifications,
    notes: [
      `Lists are capped at ${EXPORT_LIST_CAP} entries each.`,
      'Shared household records (shopping lists, pets, maintenance) belong to the household and are not included.',
    ],
  };
}

/**
 * The caller of a sensitive account action: a person (with an email, never a wall
 * tablet), whose token is unrevoked and who signed in within the last five minutes
 * (`auth_time`), so a phone left unlocked cannot delete the account on its own.
 */
export async function verifyRecentCaller(idToken: unknown, nowMs = Date.now()): Promise<VerifiedCaller> {
  if (!idToken || typeof idToken !== 'string') throw new MembershipError('Please sign in again.', 'unauthenticated');
  let decoded: Awaited<ReturnType<typeof adminAuth.verifyIdToken>>;
  try {
    decoded = await adminAuth.verifyIdToken(idToken, true);
  } catch {
    throw new MembershipError('Your sign-in has expired. Please sign in again.', 'unauthenticated');
  }
  if (typeof decoded.email !== 'string' || !decoded.email) throw new MembershipError('Please sign in again.', 'unauthenticated');
  if (!isRecentSignIn(decoded.auth_time, nowMs)) {
    throw new MembershipError('For your safety, confirm with Google again, then delete your account.', 'unauthenticated');
  }
  return { uid: decoded.uid, email: decoded.email, displayName: typeof decoded.name === 'string' ? decoded.name : undefined };
}

export type AccountDeletion = { leftHousehold: boolean; householdsLeft: number; filesDeleted: number };

/**
 * Every household that lists the caller as a member or owner, found by account ID
 * (not only by the profile's `householdId` pointer, which the person may clear
 * themselves): a collection-group query on `members` where `uid == caller.uid`
 * (single-field collection-group index in firestore.indexes.json), restricted to
 * `households/{id}/members/{uid}`; every household whose `ownerUid` is the caller
 * (so an owner's membership record written before `uid` was stored is still found);
 * and the pointed-at household. The last two read `members/{uid}` by document id.
 * A non-owner record without `uid` in a household the profile no longer points at is
 * not found and stays for that household's managers to remove.
 */
async function callerMemberships(caller: VerifiedCaller, pointedHouseholdId: string) {
  const found = new Map<string, FirebaseFirestore.DocumentSnapshot | null>();
  const [byUid, owned] = await Promise.all([
    adminDb.collectionGroup('members').where('uid', '==', caller.uid).get(),
    adminDb.collection('households').where('ownerUid', '==', caller.uid).get(),
  ]);
  for (const snap of byUid.docs) {
    const household = snap.ref.parent.parent;
    if (snap.id !== caller.uid || !household || household.parent.id !== 'households') continue;
    found.set(household.id, snap);
  }
  const ownedIds = new Set(owned.docs.map((d) => d.id));
  const byId = [...new Set([...ownedIds, pointedHouseholdId])].filter((id) => id && !found.has(id));
  await Promise.all(byId.map(async (householdId) => {
    const snap = await adminDb.collection('households').doc(householdId).collection('members').doc(caller.uid).get();
    if (snap.exists) found.set(householdId, snap);
    // An owned household counts even without a membership record: the owner check runs on it.
    else if (ownedIds.has(householdId)) found.set(householdId, null);
  }));
  return found;
}

/**
 * "Delete my account" (audit PR-26). First the server-only marker
 * `accountDeletions/{uid}` is written, so from then on the person cannot create or
 * join a household (`createHousehold` and `redeemInvite` read it in their
 * transactions) and no membership can appear after the search below. Refused while
 * ANY household lists the caller as its owner (hand the household on, or delete it,
 * first), whatever the profile's household pointer says, and for a child account
 * (an owner or admin removes them first); a refusal or failure removes this
 * attempt's marker again. A second attempt while one is running is refused. Otherwise, in an order that can be run again after a partial failure:
 * 1. leave every household found with the existing `leaveHousehold` (membership
 *    record, contact document, tablet PINs and sessions, open chores unassigned,
 *    stats kept under a former-member key, owners and admins notified); a household
 *    already being deleted is left to its deletion;
 * 2. delete the profile `users/{email}` with its subcollections (private push
 *    tokens, the legacy inbox);
 * 3. delete the person's profile photos (`users/{uid}/avatars/` and the older
 *    `users/{email}/avatars/`);
 * 4. delete the Firebase Auth user last (which also revokes its sessions), so a
 *    failure before it leaves the person able to sign in and run it again; the
 *    marker is then kept, marked finished.
 */
export async function deleteMyAccount(caller: VerifiedCaller, now = new Date()): Promise<AccountDeletion> {
  const markerRef = accountDeletionRef(caller.uid);
  // Taken in a transaction, with an id for this attempt: a second attempt (another
  // tab) is refused while this one runs, and only this attempt removes its own marker.
  const attempt = randomUUID();
  await adminDb.runTransaction(async (transaction) => {
    const marker = await transaction.get(markerRef);
    if (marker.exists && accountDeletionRunning(marker.data(), now.getTime())) {
      throw new MembershipError(ACCOUNT_DELETION_ALREADY_RUNNING, 'conflict');
    }
    transaction.set(markerRef, { startedAtMs: now.getTime(), attempt }, { merge: true });
  });
  let result: AccountDeletion;
  try {
    result = await removeAccount(caller, now);
  } catch (error) {
    await adminDb.runTransaction(async (transaction) => {
      const marker = await transaction.get(markerRef);
      if (marker.exists && marker.get('attempt') === attempt) transaction.delete(markerRef);
    }).catch(() => undefined);
    throw error;
  }
  await markerRef.set({ completedAtMs: now.getTime() }, { merge: true });
  return result;
}

async function removeAccount(caller: VerifiedCaller, now: Date): Promise<AccountDeletion> {
  const profileRef = adminDb.collection('users').doc(caller.email);
  const profileSnap = await profileRef.get();
  const pointed = profileSnap.exists && typeof profileSnap.get('householdId') === 'string' ? profileSnap.get('householdId') as string : '';
  const memberships = await callerMemberships(caller, pointed);

  // Every ownership is checked before anything is changed.
  const toLeave: string[] = [];
  for (const [householdId, mine] of memberships) {
    const householdRef = adminDb.collection('households').doc(householdId);
    const [householdSnap, members] = await Promise.all([householdRef.get(), householdRef.collection('members').get()]);
    const others = members.docs.filter((d) => d.id !== caller.uid).map((d) => d.data());
    const deleting = Boolean(householdSnap.get('deletingAt'));
    const blocker = accountDeletionBlocker(mine?.data(), others, { deleting })
      ?? (householdSnap.get('ownerUid') === caller.uid ? accountDeletionBlocker({ role: 'owner' }, others) : null);
    if (blocker) throw new MembershipError(DELETION_BLOCKER_COPY[blocker], 'conflict');
    if (mine && householdSnap.exists && !deleting) toLeave.push(householdId);
  }
  for (const householdId of toLeave) await leaveHousehold(caller, householdId, now);
  const leftHousehold = toLeave.length > 0;

  await adminDb.recursiveDelete(profileRef);

  let filesDeleted = 0;
  const bucket = adminStorageBucket();
  if (bucket) {
    for (const folder of [caller.uid, caller.email]) {
      const [files] = await bucket.getFiles({ prefix: `users/${folder}/avatars/` });
      await Promise.all(files.map((f) => f.delete({ ignoreNotFound: true })));
      filesDeleted += files.length;
    }
  }

  try {
    await adminAuth.deleteUser(caller.uid);
  } catch (error) {
    if ((error as { code?: string })?.code !== 'auth/user-not-found') throw error;
  }
  return { leftHousehold, householdsLeft: toLeave.length, filesDeleted };
}
