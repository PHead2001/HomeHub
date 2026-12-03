import type { HouseholdPermission, HouseholdRole } from '@/lib/types';
import { memberIsCurrent } from '@/lib/guest-pass';
import { effectivePermissions } from '@/lib/household-policy';

// What a signed-in person may do in a household, from their membership record alone
// (audit 3 EH-10: one resolver for personal server actions and AI actions). Mirrors
// firestore.rules: households/{id}/members/{uid} is the only authority; legacy household
// fields (memberEmails, ownerEmail, ownerUid) never grant access.

export type MemberAuthority = {
  role: HouseholdRole;
  permissions: Record<HouseholdPermission, boolean>;
};

const APPROVED_ROLES: readonly HouseholdRole[] = ['owner', 'admin', 'member', 'child', 'guest'];

/**
 * The caller's role and effective permissions, or null when the record grants nothing:
 * missing, written for another uid, pending or any non-approved role, inactive, or a guest
 * pass that has ended (HO-14, checked on the raw record so `accessUntil` is never dropped).
 * Permissions come from `effectivePermissions` (household-policy), the same resolver the
 * Household manager and the membership actions use, so the owner-only permissions
 * (`household.delete`, `household.transferOwnership`) are never granted to anyone else
 * through an override, as in firestore.rules.
 */
export const resolveMemberAuthority = (
  uid: string,
  member: Record<string, unknown> | null | undefined,
  nowMs: number = Date.now(),
): MemberAuthority | null => {
  if (!member) return null;
  if (typeof member.uid === 'string' && member.uid !== uid) return null;
  const role = member.role as HouseholdRole;
  if (!APPROVED_ROLES.includes(role) || !memberIsCurrent(member, nowMs)) return null;
  const permissions = effectivePermissions({
    uid,
    role,
    status: 'active',
    permissions: (member.permissions || {}) as Record<string, boolean>,
  });
  return { role, permissions };
};
