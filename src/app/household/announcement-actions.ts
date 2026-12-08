'use server';

import { MembershipError, verifyCaller } from '@/lib/server/household-membership';
import { HouseAnnouncementError, postHouseAnnouncement, type HouseAnnouncementRefusal } from '@/lib/server/house-announcements';
import { OperationError } from '@/lib/server/operation-errors';

// "Message the house" (NO-25, HO3-5): owners and admins (role), from a personal session
// (`verifyCaller`: the token verified with revocation checked; a wall tablet's token is
// refused). Household > Overview and Quick Add send an `opId` taken once per message, so a
// resend answers as before; the same text again within two minutes is `duplicate`.

export type HouseAnnouncementActionResult =
  | { ok: true; data: { id: string; expiresAt: string; duplicate: boolean } }
  | { ok: false; code: HouseAnnouncementRefusal | 'unauthenticated' | 'failed'; message: string };

export async function postHouseAnnouncementAction(input: { idToken: string; householdId: string; message: string; hours: number; push: boolean; opId?: string }): Promise<HouseAnnouncementActionResult> {
  try {
    const caller = await verifyCaller(typeof input?.idToken === 'string' ? input.idToken : '');
    const result = await postHouseAnnouncement(caller, { householdId: input?.householdId, message: input?.message, hours: input?.hours, push: input?.push, opId: input?.opId });
    return { ok: true, data: { id: result.id, expiresAt: result.expiresAt, duplicate: result.status === 'duplicate' } };
  } catch (error) {
    if (error instanceof HouseAnnouncementError) return { ok: false, code: error.code, message: error.message };
    if (error instanceof OperationError) return { ok: false, code: 'invalid_input', message: 'That message changed while it was being sent. Try again.' };
    if (error instanceof MembershipError && error.code === 'unauthenticated') return { ok: false, code: 'unauthenticated', message: error.userMessage };
    console.error('House message failed', error instanceof Error ? error.message : String(error));
    return { ok: false, code: 'failed', message: 'Something went wrong on our side. Please try again in a moment.' };
  }
}
