'use client';

import { useEffect } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { onScannerLateNotice, onScannerQueueChange, setScannerSession, syncScannerIntents, waitingScannerIntents } from '@/lib/scanner/scanner-client';

/** While anything waits: a retry this often (each entry keeps its own backoff, 5 s to 5 min). */
const POLL_MS = 15_000;

/**
 * Sends the scanner writes, and a person's Pets writes, waiting on this device for the person
 * signed in now (audit 3 EH-23; `scanner-client.ts`): on start, when the device comes back online or the page is
 * shown again, and every 15 s while anything waits. Only this account's entries for the
 * household shown are sent. A queued change refused at sync, or one that turned out to do
 * nothing (the product was no longer in the pantry), is told in one toast. Renders nothing.
 */
export function ScannerOutbox() {
  const { currentUser } = useAuth();
  const { toast } = useToast();
  const uid = currentUser?.uid ?? null;
  const householdId = currentUser?.householdId ?? null;
  useEffect(() => onScannerLateNotice((description, about) => toast({ title: about === 'pets' ? 'A pet change did not sync' : 'A scan did not sync', description })), [toast]);
  useEffect(() => {
    if (!uid || !householdId) {
      setScannerSession(null);
      return;
    }
    const session = { uid, householdId };
    setScannerSession(session);
    let cancelled = false;
    let timer: number | null = null;
    const schedule = () => {
      void waitingScannerIntents(session).then((left) => {
        if (cancelled) return;
        if (timer !== null) window.clearTimeout(timer);
        timer = left.length > 0 ? window.setTimeout(run, POLL_MS) : null;
      });
    };
    const run = () => { void syncScannerIntents(session).then(() => { if (!cancelled) schedule(); }); };
    run();
    const visible = () => { if (document.visibilityState === 'visible') run(); };
    window.addEventListener('online', run);
    document.addEventListener('visibilitychange', visible);
    const unsubscribe = onScannerQueueChange(schedule);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener('online', run);
      document.removeEventListener('visibilitychange', visible);
      unsubscribe();
      setScannerSession(null);
    };
  }, [uid, householdId]);
  return null;
}
