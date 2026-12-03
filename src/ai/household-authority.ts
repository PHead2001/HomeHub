import type { HouseholdPermission, HouseholdRole } from '@/lib/types';
import { HomeHubAiError } from '@/ai/errors';
import { resolveMemberAuthority } from '@/lib/member-authority';

export type ResolvedHouseholdAuthority = {
  role: HouseholdRole;
  permissions: Record<HouseholdPermission, boolean>;
};

/**
 * The AI module's view of `resolveMemberAuthority` (src/lib/member-authority.ts, the one
 * resolver; audit 3 EH-10): the same answer, refusing with `HomeHubAiError('forbidden')`.
 */
export const resolveHouseholdAuthority = ({
  uid,
  member,
}: {
  uid: string;
  member?: Record<string, unknown>;
}): ResolvedHouseholdAuthority => {
  const authority = resolveMemberAuthority(uid, member);
  if (!authority) throw new HomeHubAiError('forbidden');
  return authority;
};
