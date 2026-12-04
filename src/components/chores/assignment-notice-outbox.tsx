'use client';

import { useEffect } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { flushAssignmentNotices } from '@/lib/chores/notice-outbox';
import { notifyAssignmentOnServer } from '@/lib/chores/complete-client';

/** Retries after start-up while requests wait for their chore to sync (5 s, 30 s, 2 min). */
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

/**
 * Sends "New chore assigned" requests left waiting by an earlier page (a chore saved offline,
 * then the page closed; audit 3 HH-06, `notice-outbox.ts`): on start, a few times while the
 * queued chore syncs, and whenever the device comes back online. Renders nothing.
 */
export function AssignmentNoticeOutbox() {
  const { currentUser } = useAuth();
  const uid = currentUser?.uid;
  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    const timers: number[] = [];
    const flush = () => flushAssignmentNotices(uid, notifyAssignmentOnServer);
    const schedule = (attempt: number) => {
      if (attempt >= RETRY_DELAYS_MS.length) return;
      timers.push(window.setTimeout(() => {
        if (cancelled) return;
        void flush().then((left) => { if (left > 0 && !cancelled) schedule(attempt + 1); });
      }, RETRY_DELAYS_MS[attempt]));
    };
    void flush().then((left) => { if (left > 0 && !cancelled) schedule(0); });
    const online = () => { void flush(); };
    window.addEventListener('online', online);
    return () => {
      cancelled = true;
      timers.forEach((timer) => window.clearTimeout(timer));
      window.removeEventListener('online', online);
    };
  }, [uid]);
  return null;
}
