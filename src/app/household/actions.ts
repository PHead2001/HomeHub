'use server';

import {
  MembershipError,
  changeMemberRole,
  createHousehold,
  createInvite,
  deleteHousehold,
  expireGuestPasses,
  leaveHousehold,
  redeemInvite,
  remindPendingMembers,
  removeMember,
  renameHousehold,
  revokeAllInvites,
  revokeInvite,
  syncMemberProfile,
  setMemberColor,
  setMyBirthday,
  transferOwnership,
  updateHouseholdTimeZone,
  updateMemberPermissions,
  verifyCaller,
  type CreateHouseholdResult,
  type JoinResult,
  type MemberProfileSync,
  type MembershipErrorCode,
  type VerifiedCaller,
} from '@/lib/server/household-membership';
import type { HouseholdRole, InviteCode, PermissionOverrides } from '@/lib/types';

export type MembershipActionResult<T> = { ok: true; data: T } | { ok: false; message: string };

/**
 * Result of a household management action. `code` says why it was refused (a
 * policy reason from `src/lib/household-policy.ts` or a general one); `message`
 * is plain language and safe to show.
 */
export type HouseholdActionResult<T> = { ok: true; data: T } | { ok: false; code: MembershipErrorCode; message: string };

const failure = (error: unknown): { ok: false; code: MembershipErrorCode; message: string } => {
  if (error instanceof MembershipError) return { ok: false, code: error.code, message: error.userMessage };
  console.error('Household membership action failed', error);
  return { ok: false, code: 'failed', message: 'Something went wrong on our side. Please try again in a moment.' };
};

export async function joinHouseholdWithInvite(input: { idToken: string; code: string }): Promise<MembershipActionResult<JoinResult>> {
  try {
    const caller = await verifyCaller(input.idToken);
    const result = await redeemInvite(caller, input.code);
    // Only the household's id and name and the caller's own pending status (no
    // household document, no other member's data). Plain JSON for the client boundary.
    return { ok: true, data: JSON.parse(JSON.stringify(result)) as JoinResult };
  } catch (error) {
    return failure(error);
  }
}

export async function leaveHouseholdAction(input: { idToken: string; householdId: string }): Promise<MembershipActionResult<null>> {
  try {
    const caller = await verifyCaller(input.idToken);
    await leaveHousehold(caller, input.householdId);
    return { ok: true, data: null };
  } catch (error) {
    return failure(error);
  }
}

export async function deleteHouseholdAction(input: { idToken: string; householdId: string; confirmName: string }): Promise<MembershipActionResult<null>> {
  try {
    const caller = await verifyCaller(input.idToken);
    await deleteHousehold(caller, input.householdId, input.confirmName);
    return { ok: true, data: null };
  } catch (error) {
    return failure(error);
  }
}

// Household management. The caller is whoever the ID token proves; the policy is
// applied on the server inside the transaction that performs the change.
const manage = async <T>(idToken: string, run: (caller: VerifiedCaller) => Promise<T>): Promise<HouseholdActionResult<T>> => {
  try {
    const caller = await verifyCaller(idToken);
    return { ok: true, data: await run(caller) };
  } catch (error) {
    return failure(error);
  }
};

/**
 * Creates a household owned by the caller (household, owner membership, profile
 * pointer and `household.created` activity entry in one transaction).
 */
export async function createHouseholdAction(input: { idToken: string; name: string; timeZone?: string }): Promise<HouseholdActionResult<CreateHouseholdResult>> {
  return manage(input?.idToken, async caller => {
    const result = await createHousehold(caller, { name: input?.name, timeZone: input?.timeZone });
    // Plain JSON for the client boundary.
    return JSON.parse(JSON.stringify(result)) as CreateHouseholdResult;
  });
}

export async function renameHouseholdAction(input: { idToken: string; householdId: string; name: string }): Promise<HouseholdActionResult<{ name: string }>> {
  return manage(input?.idToken, caller => renameHousehold(caller, input.householdId, input.name));
}

/** Household time zone (HO-19): owners and admins; validated and logged on the server. */
export async function updateHouseholdTimeZoneAction(input: { idToken: string; householdId: string; timeZone: string }): Promise<HouseholdActionResult<{ timeZone: string }>> {
  return manage(input?.idToken, caller => updateHouseholdTimeZone(caller, input.householdId, input.timeZone));
}

export async function createInviteAction(input: {
  idToken: string;
  householdId: string;
  suggestedRole?: HouseholdRole | null;
  /** A guest pass (HO-14): 4, 24 or 168 hours from approval as Guest. */
  guestPassHours?: number | null;
}): Promise<HouseholdActionResult<InviteCode>> {
  return manage(input?.idToken, caller => createInvite(caller, input.householdId, new Date(), {
    suggestedRole: input?.suggestedRole,
    guestPassHours: input?.guestPassHours,
  }));
}

/** Removes guest passes that have ended (HO-14); any approved member may trigger it. */
export async function expireGuestPassesAction(input: { idToken: string; householdId: string }): Promise<HouseholdActionResult<{ count: number }>> {
  return manage(input?.idToken, caller => expireGuestPasses(caller, input.householdId));
}

export async function revokeInviteAction(input: { idToken: string; householdId: string; code: string }): Promise<HouseholdActionResult<{ code: string }>> {
  return manage(input?.idToken, caller => revokeInvite(caller, input.householdId, input.code));
}

export async function revokeAllInvitesAction(input: { idToken: string; householdId: string }): Promise<HouseholdActionResult<{ count: number }>> {
  return manage(input?.idToken, caller => revokeAllInvites(caller, input.householdId));
}

/** The daily reminder about pending people; returns how many were due. */
export async function remindPendingMembersAction(input: { idToken: string; householdId: string }): Promise<HouseholdActionResult<{ count: number }>> {
  return manage(input?.idToken, caller => remindPendingMembers(caller, input.householdId));
}

/** Approves a pending person or changes a member's role. */
export async function changeMemberRoleAction(input: { idToken: string; householdId: string; memberUid: string; role: HouseholdRole }): Promise<HouseholdActionResult<{ role: HouseholdRole; approved: boolean }>> {
  return manage(input?.idToken, caller => changeMemberRole(caller, input.householdId, input.memberUid, input.role));
}

export async function updateMemberPermissionsAction(input: {
  idToken: string;
  householdId: string;
  memberUid: string;
  overrides: PermissionOverrides;
  /** The role the editor was showing; a role change in between refuses the save. */
  expectedRole?: HouseholdRole;
}): Promise<HouseholdActionResult<{ permissions: PermissionOverrides }>> {
  return manage(input?.idToken, caller => updateMemberPermissions(caller, input.householdId, input.memberUid, input.overrides, input.expectedRole));
}

export async function removeMemberAction(input: { idToken: string; householdId: string; memberUid: string }): Promise<HouseholdActionResult<{ denied: boolean }>> {
  return manage(input?.idToken, caller => removeMember(caller, input.householdId, input.memberUid));
}

export async function transferOwnershipAction(input: { idToken: string; householdId: string; memberUid: string }): Promise<HouseholdActionResult<{ ownerUid: string }>> {
  return manage(input?.idToken, caller => transferOwnership(caller, input.householdId, input.memberUid));
}

/**
 * The server's clock, for a signed-in caller. The Invite Codes list measures expiry
 * against it instead of the device clock, which may be wrong (HO-8).
 */
export async function householdServerTimeAction(input: { idToken: string }): Promise<HouseholdActionResult<{ serverNow: string }>> {
  return manage(input?.idToken, async () => ({ serverNow: new Date().toISOString() }));
}

/**
 * Copies the caller's own profile name and photo onto their membership record,
 * the public member data housemates read (members cannot write their own record).
 */
export async function syncMyMemberProfileAction(input: { idToken: string; householdId: string }): Promise<HouseholdActionResult<MemberProfileSync>> {
  return manage(input?.idToken, caller => syncMemberProfile(caller, input.householdId));
}

/** PR-24: your own member colour (or, for an owner or admin, another member's when two clash). */
export async function setMemberColorAction(input: { idToken: string; householdId: string; memberUid?: string | null; color: number | null }): Promise<HouseholdActionResult<{ color: number | null }>> {
  return manage(input?.idToken, caller => setMemberColor(caller, input.householdId, input.memberUid ?? null, input.color));
}

/** PR-25: your own opt-in birthday (month and day), or null to remove it. */
export async function setMyBirthdayAction(input: { idToken: string; householdId: string; birthday: { month: number; day: number } | null }): Promise<HouseholdActionResult<{ birthday: { month: number; day: number } | null }>> {
  return manage(input?.idToken, caller => setMyBirthday(caller, input.householdId, input.birthday));
}
