import 'server-only';

import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth, adminDb } from '@/lib/server/firebase-admin';
import { classifyVerifyError } from '@/lib/devices/verify-errors';
import { resolveMemberAuthority, type MemberAuthority } from '@/lib/member-authority';
import type { HouseholdPermission } from '@/lib/types';

// Personal (signed-in person) authorization for server actions (audit 3 EH-10, HH-04).
// One verifier for every feature action: the Firebase ID token is checked for revocation
// (`verifyIdToken(token, true)`), so a signed-out-everywhere, disabled or deleted account
// is refused at once, as the membership, My Account and tablet paths already were.
// Household authority then comes from the membership record only. Neutral: no AI imports;
// `src/ai/action-auth.ts` translates these errors for the AI flows.

export type AuthorizationFailure =
  /** No token, or a token that is invalid, expired, revoked, or whose user is disabled or gone. */
  | 'unauthenticated'
  /** A valid person who is not an approved member, or lacks the permission. */
  | 'forbidden'
  /** The verifier itself could not answer (network, quota, internal error): try again later. */
  | 'unavailable';

export class AuthorizationError extends Error {
  readonly code: AuthorizationFailure;

  constructor(code: AuthorizationFailure, options?: { cause?: unknown }) {
    super(code === 'unauthenticated'
      ? 'Your sign-in could not be verified. Please sign in again.'
      : code === 'forbidden'
        ? 'You do not have permission to do that in this household.'
        : 'Your sign-in could not be checked right now. Please try again in a moment.', options);
    this.name = 'AuthorizationError';
    this.code = code;
  }
}

/** `adminAuth.verifyIdToken`, injectable so tests can simulate expiry and verifier outages. */
export type IdTokenVerifier = (idToken: string, checkRevoked: boolean) => Promise<DecodedIdToken>;

const verifyWithAdmin: IdTokenVerifier = (idToken, checkRevoked) => adminAuth.verifyIdToken(idToken, checkRevoked);

export type VerifiedPerson = { uid: string; email: string; token: DecodedIdToken };

/**
 * A signed-in person, from their ID token, with revocation checked (one Auth lookup per
 * call; no cache, so a revocation is never outlived). A verdict on the credential
 * (revoked, disabled, deleted, expired, malformed) is `unauthenticated`; a verifier outage
 * is `unavailable` and never mistaken for a refusal. Wall-tablet tokens carry no email and
 * are refused here (tablets use the device gate).
 */
export const verifyPersonIdToken = async (
  idToken: unknown,
  verify: IdTokenVerifier = verifyWithAdmin,
): Promise<VerifiedPerson> => {
  if (!idToken || typeof idToken !== 'string') throw new AuthorizationError('unauthenticated');
  let token: DecodedIdToken;
  try {
    token = await verify(idToken, true);
  } catch (error) {
    throw new AuthorizationError(classifyVerifyError(error) === 'transient' ? 'unavailable' : 'unauthenticated', { cause: error });
  }
  const email = typeof token.email === 'string' ? token.email : '';
  if (!email) throw new AuthorizationError('unauthenticated');
  return { uid: token.uid, email, token };
};

/** One permission, or a list of which the member needs at least one (an empty list grants nothing). */
export type PermissionRequirement = HouseholdPermission | readonly HouseholdPermission[];

export type AuthorizedMember = MemberAuthority & {
  uid: string;
  email: string;
  householdId: string;
  /**
   * The same authority re-checked inside a transaction (audit 3 HH-03): call it first in
   * every transaction that writes on this member's behalf, so a removal, pause or permission
   * change that commits before the write is honored. Throws `AuthorizationError('forbidden')`.
   */
  recheck: MemberRecheck;
  /** `recheck` (without `alsoRequire`), answering the authority it read in the transaction. */
  recheckAuthority: (tx: FirebaseFirestore.Transaction) => Promise<MemberAuthority>;
  /**
   * The membership record's `displayName` as stored (null when it is not a string), from the
   * read this authorization already made (audit 3 EH-16): callers name the actor from it instead
   * of reading the member document again. Not normalised: each caller applies its own rule
   * (`publicDisplayName`, or null / '' when absent). Never an authority.
   */
  displayName: string | null;
  /**
   * The household document's `timeZone` as stored (null when unset or not a string), from the
   * same read (EH-16), so a request reads the household once. Callers resolve it with
   * `safeTimeZone` / `householdDayZone` as before.
   */
  timeZone: string | null;
};

/**
 * A member's in-transaction re-check: the original requirement, plus every permission in
 * `alsoRequire` (all of them; for actions that need more than one, such as completing a
 * maintenance schedule). Assignable to `TxAuthorityCheck`.
 */
export type MemberRecheck = (tx: FirebaseFirestore.Transaction, alsoRequire?: readonly HouseholdPermission[]) => Promise<void>;

export type MemberContext = { idToken: unknown; householdId: unknown };

/**
 * A verified person who is an approved, current member of `householdId` and, when
 * `permission` is given, holds it (or one of the list). The household id is used only after
 * the person is verified and only to build the member path, so another household is never
 * reachable by naming it. Refusals: see `AuthorizationFailure`.
 */
export const authorizeMember = async (
  context: MemberContext,
  permission?: PermissionRequirement,
  options: { verify?: IdTokenVerifier; nowMs?: number } = {},
): Promise<AuthorizedMember> => {
  const householdId = context?.householdId;
  if (!context?.idToken || typeof householdId !== 'string' || !householdId || householdId.includes('/')) {
    throw new AuthorizationError('unauthenticated');
  }
  const person = await verifyPersonIdToken(context.idToken, options.verify);

  const householdRef = adminDb.collection('households').doc(householdId);
  const [householdSnapshot, memberSnapshot] = await Promise.all([
    householdRef.get(),
    householdRef.collection('members').doc(person.uid).get(),
  ]);
  if (!householdSnapshot.exists) throw new AuthorizationError('forbidden');

  const authority = grantedAuthority(person.uid, memberSnapshot.data(), permission, options.nowMs);
  const memberRef = householdRef.collection('members').doc(person.uid);
  const recheck: MemberRecheck = async (tx, alsoRequire = []) => {
    const current = grantedAuthority(person.uid, (await tx.get(memberRef)).data(), permission);
    if (!alsoRequire.every(name => current.permissions[name])) throw new AuthorizationError('forbidden');
  };
  // The same re-check, answering the authority read in the transaction (for operations that
  // decide a record's rules on the member's current permissions, such as Pets' author windows).
  const recheckAuthority = async (tx: FirebaseFirestore.Transaction): Promise<MemberAuthority> =>
    grantedAuthority(person.uid, (await tx.get(memberRef)).data(), permission);
  const displayName = memberSnapshot.get('displayName');
  const timeZone = householdSnapshot.get('timeZone');
  return {
    uid: person.uid,
    email: person.email,
    householdId,
    ...authority,
    recheck,
    recheckAuthority,
    displayName: typeof displayName === 'string' ? displayName : null,
    timeZone: typeof timeZone === 'string' ? timeZone : null,
  };
};

/** The authority a membership record grants, refusing when it lacks `permission`. */
const grantedAuthority = (
  uid: string,
  member: Record<string, unknown> | undefined,
  permission: PermissionRequirement | undefined,
  nowMs?: number,
): MemberAuthority => {
  const authority = resolveMemberAuthority(uid, member, nowMs);
  if (!authority) throw new AuthorizationError('forbidden');
  if (permission !== undefined) {
    const anyOf: readonly HouseholdPermission[] = typeof permission === 'string' ? [permission] : permission;
    if (!anyOf.some(name => authority.permissions[name])) throw new AuthorizationError('forbidden');
  }
  return authority;
};
