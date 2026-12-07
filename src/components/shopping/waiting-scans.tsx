'use client';

import { useEffect, useState } from 'react';
import { CloudOff } from 'lucide-react';
import { onScannerQueueChange, waitingScannerIntents } from '@/lib/scanner/scanner-client';
import { waitingScanNames } from '@/lib/scanner/waiting';

/**
 * "Waiting to sync: Milk, Bread" above a list's items (audit 3 EH-23): the scans added to
 * this list that are still waiting in this person's queue on this device (made offline, or
 * sent without an answer yet). They are not on the list yet; each leaves this line when the
 * server has answered for it. Nothing when none wait.
 */
export function WaitingScans({ uid, householdId, listId }: { uid: string | null; householdId: string | null; listId: string | null }) {
  // Keyed by the session and list they were read for, so another list never shows them.
  const [read, setRead] = useState<{ key: string; names: string[] } | null>(null);
  const key = uid && householdId && listId ? `${uid}/${householdId}/${listId}` : null;
  useEffect(() => {
    if (!uid || !householdId || !listId || !key) return;
    let cancelled = false;
    const read = () => {
      void waitingScannerIntents({ uid, householdId }).then((entries) => {
        if (!cancelled) setRead({ key, names: waitingScanNames(entries, listId) });
      });
    };
    read();
    // A change in another tab (its sync sent these) arrives through the queue's broadcast;
    // the page shown again re-reads too, in case a message was missed while it was hidden.
    const unsubscribe = onScannerQueueChange(read);
    const visible = () => { if (document.visibilityState === 'visible') read(); };
    document.addEventListener('visibilitychange', visible);
    return () => {
      cancelled = true;
      unsubscribe();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [uid, householdId, listId, key]);
  const names = read && read.key === key ? read.names : [];
  if (names.length === 0) return null;
  return (
    <p className="flex items-center gap-2 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground" role="status" data-testid="waiting-scans">
      <CloudOff className="h-4 w-4 shrink-0" aria-hidden />
      <span>Waiting to sync: {names.join(', ')}</span>
    </p>
  );
}
