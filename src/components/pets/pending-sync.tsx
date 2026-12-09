'use client';

import { CloudOff } from 'lucide-react';

/**
 * The honest pending state of a Pets write this device has not had confirmed yet (audit 3
 * EH-23): shown next to an entry that is still in the personal offline queue (on its way, or
 * stored on this device while offline). It leaves when the server's copy arrives.
 */
export function PendingSync({ label = 'Not synced yet' }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground" data-testid="pet-pending-sync">
      <CloudOff className="h-3 w-3" aria-hidden />
      {label}
    </span>
  );
}

/** Whether an entry is a pending one (built from the queue, not read from the server). */
export const isPendingEntry = (entry: unknown): boolean => Boolean(entry && typeof entry === 'object' && (entry as { pending?: unknown }).pending === true);
