'use client';

/**
 * This person's Pets writes still waiting on this device (audit 3 EH-23; docs/modules/pets/
 * README.md, "Server operations"): the entries of the personal offline queue for the account
 * signed in and the household shown, re-read whenever the queue changes (in this tab or
 * another), except a press this page still awaits a live answer for. The screens add them to what the listeners show as pending (`pendingFeedLogs`,
 * `pendingCareLogs`, `pendingDoseLogs`), so a feeding made offline or still on its way shows
 * at once and honestly, and leaves when the server's copy arrives or the queue drops it.
 */
import * as React from 'react';
import { useAuth } from '@/hooks/use-auth';
import { awaitingLiveAnswer, onScannerQueueChange, waitingScannerIntents } from '@/lib/scanner/scanner-client';
import { isPetsKind, type QueuedScannerIntent } from '@/lib/scanner/personal-queue';

const NONE: QueuedScannerIntent[] = [];

export function usePendingPetWrites(householdId: string | null | undefined): QueuedScannerIntent[] {
  const { currentUser } = useAuth();
  const uid = currentUser?.uid ?? null;
  const [state, setState] = React.useState<{ key: string | null; entries: QueuedScannerIntent[] }>({ key: null, entries: NONE });
  const key = uid && householdId ? `${uid}/${householdId}` : null;
  React.useEffect(() => {
    if (!uid || !householdId || !key) return;
    let live = true;
    const read = () => {
      void waitingScannerIntents({ uid, householdId }).then((entries) => {
        if (!live) return;
        // A press still waiting for its live answer is its caller's to tell (its spinner, then
        // saved, "Feed again?" or a refusal); it shows as pending once it is queued.
        const pets = entries.filter((entry) => isPetsKind(entry.capability) && !(entry.kind === 'action' && awaitingLiveAnswer(entry.opId)));
        setState((previous) => (previous.key === key && previous.entries.length === 0 && pets.length === 0 ? previous : { key, entries: pets.length > 0 ? pets : NONE }));
      });
    };
    read();
    const unsubscribe = onScannerQueueChange(read);
    return () => {
      live = false;
      unsubscribe();
    };
  }, [uid, householdId, key]);
  return state.key === key ? state.entries : NONE;
}
