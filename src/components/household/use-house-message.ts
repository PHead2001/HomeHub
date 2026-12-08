'use client';

import { useCallback, useRef, useState } from 'react';
import { auth } from '@/lib/firebase-app';
import { houseMessageKey, validateHouseAnnouncement, type HouseAnnouncementInput } from '@/lib/house-announcements';
import { postHouseAnnouncementAction } from '@/app/household/announcement-actions';

export type HouseMessageSendResult = { ok: true; duplicate: boolean } | { ok: false; message: string };

/**
 * Sends "Message the house" from a personal session (Household > Overview and the phone's
 * Quick Add, HO3-5). One `opId` per message: a retry of the same message (same text, hours
 * and push) after a lost answer keeps it, so the server answers as before instead of sending
 * twice; a changed message or a sent one takes a new one. The server also treats the same
 * text within two minutes as already sent (`duplicate`).
 */
export function useHouseMessageSend(householdId: string | null | undefined) {
  const op = useRef<{ key: string; opId: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);

  const send = useCallback(async (input: HouseAnnouncementInput): Promise<HouseMessageSendResult> => {
    if (busy.current) return { ok: false, message: 'Still sending.' };
    const user = auth.currentUser;
    if (!householdId || !user) return { ok: false, message: 'Sign in again to send a message.' };
    const checked = validateHouseAnnouncement(input);
    if (!checked.ok) return { ok: false, message: checked.message };
    const key = JSON.stringify([houseMessageKey(checked.value.message), checked.value.hours, checked.value.push]);
    if (op.current?.key !== key) op.current = { key, opId: crypto.randomUUID() };
    busy.current = true;
    setSaving(true);
    try {
      const result = await postHouseAnnouncementAction({ idToken: await user.getIdToken(), householdId, ...checked.value, opId: op.current.opId });
      if (!result.ok) {
        // Refused (not a lost answer): the next try is a new message.
        if (result.code !== 'failed') op.current = null;
        return { ok: false, message: result.message };
      }
      op.current = null;
      return { ok: true, duplicate: result.data.duplicate };
    } catch {
      return { ok: false, message: "Couldn't send. Try again." };
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }, [householdId]);

  return { send, saving };
}
