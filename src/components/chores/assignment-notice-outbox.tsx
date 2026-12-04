'use client';

import { useEffect } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { flushAssignmentNotices } from '@/lib/chores/notice-outbox';
import { notifyAssignmentOnServer } from '@/lib/chores/complete-client';

/** Retries while requests wait for their chore to sync (5 s, 30 s, 2 min after a flush). */
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

/**
 * Sends "New chore assigned" requests left waiting by an earlier page (a chore saved offline,
 * then the page closed; audit 3 HH-06, `notice-outbox.ts`): on start and whenever the device
 * comes back online, each time followed by a few retries while the queued chore syncs (a request
 * can reach the server before the chore does). Renders nothing.
 */
export function AssignmentNoticeOutbox() {
  const { currentUser } = useAuth();
  const uid = currentUser?.uid;
  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    let timer: number | null = null;
    // A reconnect starts a new schedule; an older flush still running never schedules again.
    let generation = 0;
    const clear = () => { if (timer !== null) window.clearTimeout(timer); timer = null; };
    // Flush now, then again after each delay while anything is still waiting.
    const run = (attempt: number, current = generation) => {
      void flushAssignmentNotices(uid, (householdId, source) => notifyAssignmentOnServer(householdId, source, uid)).then((left) => {
        if (cancelled || current !== generation || left === 0 || attempt >= RETRY_DELAYS_MS.length) return;
        clear();
        timer = window.setTimeout(() => run(attempt + 1, current), RETRY_DELAYS_MS[attempt]);
      });
    };
    run(0);
    // Back online: start the schedule over (the queued chore uploads only now).
    const online = () => { generation += 1; clear(); run(0); };
    window.addEventListener('online', online);
    return () => {
      cancelled = true;
      clear();
      window.removeEventListener('online', online);
    };
  }, [uid]);
  return null;
}
