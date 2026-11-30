/**
 * Account controls (audit PR-26): what "Download my data" contains and when
 * "Delete my account" must refuse. Pure; tests/unit/profile-account.test.ts. The
 * server side is src/lib/server/my-account.ts.
 */

import { isAssignedTo } from '../../../functions/src/shared/assignee';
import { creditedPerson } from '../../../functions/src/shared/chore-stats';
import { hasAudience, isAddressedToMember } from '../../../functions/src/shared/notification-audience';

/** Profile fields never exported: device push tokens are delivery credentials, not personal data. */
const NOT_EXPORTED = new Set(['fcmTokens']);

/** Firestore values as plain JSON: Timestamps become ISO strings, nested maps and lists kept. */
export function toPlain(value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'object') {
    const candidate = value as { toDate?: () => Date };
    if (typeof candidate.toDate === 'function') {
      try {
        return candidate.toDate().toISOString();
      } catch {
        return null;
      }
    }
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(toPlain);
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, toPlain(entry)]));
  }
  return value;
}

export function exportableProfile(data: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!data) return null;
  return toPlain(Object.fromEntries(Object.entries(data).filter(([key]) => !NOT_EXPORTED.has(key)))) as Record<string, unknown>;
}

/** Deleting an account needs a sign-in within this many seconds (checked on the server). */
export const RECENT_SIGN_IN_SECONDS = 5 * 60;

/** Whether an ID token's `auth_time` (seconds) is recent enough for account deletion. */
export function isRecentSignIn(authTimeSeconds: unknown, nowMs: number, maxAgeSeconds = RECENT_SIGN_IN_SECONDS): boolean {
  if (typeof authTimeSeconds !== 'number' || !Number.isFinite(authTimeSeconds)) return false;
  const age = nowMs / 1000 - authTimeSeconds;
  return age >= -60 && age <= maxAgeSeconds;
}

/** The person a data export is for: their account ID and email (email only to match older records). */
export type ExportPerson = { uid: string; email: string };

type Candidate = { id: string; data: Record<string, unknown> };

/** Candidates from several queries, each document once (first copy kept). */
export function uniqueById<T extends Candidate>(...lists: ReadonlyArray<ReadonlyArray<T>>): T[] {
  const seen = new Map<string, T>();
  for (const list of lists) for (const entry of list) if (!seen.has(entry.id)) seen.set(entry.id, entry);
  return [...seen.values()];
}

/**
 * Chores assigned to the person, the way every reader decides it (`isAssignedTo`,
 * functions/src/shared/assignee.ts): a stored assignee email decides when there is
 * one (older records, and a uid left behind by an older build that reassigned by
 * email is stale), else the uid.
 */
export const isMyAssignedChore = (data: Record<string, unknown>, person: ExportPerson): boolean =>
  isAssignedTo(data, person);

/**
 * Chores the person gets the credit for (`creditedPerson`, functions/src/shared/chore-stats.ts):
 * the recorded completer (`completedByUid`, or an older `completedByEmail`), else, for a
 * completion made before attribution existed, its assignee. Open chores are not completed.
 */
export const isMyCompletedChore = (data: Record<string, unknown>, person: ExportPerson): boolean =>
  data.isCompleted === true && creditedPerson(data, [person])?.uid === person.uid;

/**
 * Notifications addressed to the person personally (`isAddressedToMember`,
 * functions/src/shared/notification-audience.ts: a stored `audience` decides on its
 * own, else the older `targetUserUid` / `targetUserEmail`). Household-wide notices
 * (audience `*`, or untargeted) are shared household records and are not exported.
 */
export function isMyNotification(data: Record<string, unknown>, person: ExportPerson): boolean {
  if (hasAudience(data.audience)) return data.audience.includes(person.uid);
  const targeted = Boolean(data.targetUserUid) || Boolean(data.targetUserEmail);
  return targeted && isAddressedToMember(data, person);
}

/** The caller's matches among query candidates, capped after filtering. */
export const selectMine = <T extends Candidate>(
  candidates: ReadonlyArray<T>,
  matches: (data: Record<string, unknown>, person: ExportPerson) => boolean,
  person: ExportPerson,
  cap: number,
): T[] => candidates.filter((entry) => matches(entry.data, person)).slice(0, cap);

export type DeletionBlocker = 'owner_with_members' | 'owner_alone' | 'child';

/**
 * Why an account cannot be deleted yet, or null. An owner must hand the household
 * on first (Household > Members > Make owner) when other people with an account are
 * in it, or delete the household (Household > Danger Zone) when they are its only
 * account holder; kid profiles have no account and go with the household.
 */
export function accountDeletionBlocker(
  me: { role?: unknown } | null | undefined,
  others: ReadonlyArray<{ kind?: unknown; status?: unknown }>,
  context: { deleting?: boolean } = {},
): DeletionBlocker | null {
  // A child account cannot leave on its own (canLeaveHousehold, child_cannot_leave):
  // an owner or admin removes them first. A household being deleted is left to its
  // deletion and does not block.
  if (me?.role === 'child' && !context.deleting) return 'child';
  if (!me || me.role !== 'owner') return null;
  const accounts = others.filter((member) => member.kind !== 'identity');
  return accounts.length > 0 ? 'owner_with_members' : 'owner_alone';
}

export const DELETION_BLOCKER_COPY: Record<DeletionBlocker, string> = {
  owner_with_members: 'You own this household. Make someone else the owner first (Household, Members), then delete your account.',
  owner_alone: 'You are the only account in this household. Delete the household first (Household, Danger Zone), then delete your account.',
  child: 'Ask an owner or admin to remove you from the household first, then delete your account.',
};

/**
 * While an account is being deleted, the person may not create or join a household
 * (src/lib/server/household-membership.ts reads the server-only
 * `accountDeletions/{uid}` marker inside those transactions), so no new membership
 * appears after deletion has looked for them. A finished deletion blocks for good
 * (the account is gone); an unfinished one only for this long, so a run that crashed
 * cannot lock the person out.
 */
export const ACCOUNT_DELETION_HOLD_MS = 15 * 60 * 1000;

export function accountDeletionHolds(
  marker: { startedAtMs?: unknown; completedAtMs?: unknown } | null | undefined,
  nowMs: number,
): boolean {
  if (!marker) return false;
  if (typeof marker.completedAtMs === 'number') return true;
  const started = marker.startedAtMs;
  return typeof started === 'number' && Number.isFinite(started) && nowMs - started < ACCOUNT_DELETION_HOLD_MS;
}

/**
 * Whether another deletion attempt is still running (held and not finished). A new
 * attempt is refused then, so two tabs cannot run at once and one failing cannot lift
 * the other's hold; a finished or stale marker may be taken over.
 */
export const accountDeletionRunning = (
  marker: { startedAtMs?: unknown; completedAtMs?: unknown } | null | undefined,
  nowMs: number,
): boolean => Boolean(marker) && typeof marker?.completedAtMs !== 'number' && accountDeletionHolds(marker, nowMs);

export const ACCOUNT_DELETION_ALREADY_RUNNING = 'Your account is already being deleted. Try again in a few minutes.';

export const ACCOUNT_DELETION_IN_PROGRESS = 'Your account is being deleted, so you cannot create or join a household.';

/** The words typed to confirm deletion. */
export const DELETE_CONFIRMATION = 'DELETE';
