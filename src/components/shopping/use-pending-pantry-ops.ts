'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onScannerQueueChange, waitingScannerIntents } from '@/lib/scanner/scanner-client';
import { neverSent } from '@/lib/scanner/personal-queue';
import { ANSWERED_GRACE_MS, pantryOpFromQueued, reconcilePantryOps, type PantryPendingOp, type TrackedPantryOp } from '@/lib/shopping/pantry-pending-ops';
import type { PantryBatch } from '@/lib/shopping/pantry-batches';

type Held = { key: string | null; ops: TrackedPantryOp[] };

/**
 * The Pantry page's pending writes (audit 3 EH-23; src/lib/shopping/pantry-pending-ops.ts): the
 * ops made here (`track`) and the ones waiting in this person's queue on this device (read again
 * on every queue change, another tab's included, and when the page is shown again). The caller
 * lays `ops` over the live batches with `overlayBatches`. `live`: the listener's batches now (an
 * answered op leaves once they show it); `ready`: the pantry has loaded.
 */
export function usePendingPantryOps(session: { uid: string | null; householdId: string | null }, live: readonly PantryBatch[], ready: boolean) {
  const { uid, householdId } = session;
  const sessionKey = uid && householdId ? `${uid}/${householdId}` : null;
  // Held per session: another account or household never sees these.
  const [held, setHeld] = useState<Held>({ key: sessionKey, ops: [] });
  const ops = useMemo(() => (held.key === sessionKey ? held.ops : []), [held, sessionKey]);
  const update = useCallback((change: (current: TrackedPantryOp[]) => TrackedPantryOp[]) => {
    setHeld((current) => ({ key: sessionKey, ops: change(current.key === sessionKey ? current.ops : []) }));
  }, [sessionKey]);

  const liveRef = useRef<{ batches: readonly PantryBatch[]; ready: boolean }>({ batches: live, ready });
  useEffect(() => {
    liveRef.current = { batches: live, ready };
  });

  // Only the latest read started is applied: an older one can hold an entry answered since, or
  // one sent since still as never sent (see use-pending-item-ops.ts).
  const readSeqRef = useRef(0);
  const readQueue = useCallback(async () => {
    if (!uid || !householdId) return;
    const seq = ++readSeqRef.current;
    const entries = await waitingScannerIntents({ uid, householdId });
    if (seq !== readSeqRef.current) return;
    const queued = entries.flatMap((entry) => {
      const op = pantryOpFromQueued(entry);
      return op ? [op] : [];
    });
    // Never sent: the server cannot have it (applied as what it does, see pantry-pending-ops.ts).
    const unsent = new Set(entries.filter((entry) => neverSent(entry)).map((entry) => entry.opId));
    const current = liveRef.current;
    update((ops) => reconcilePantryOps(ops, queued.map((op) => ops.find((t) => t.op.key === op.key)?.op ?? op), Date.now(), current.ready ? current.batches : undefined, unsent));
  }, [uid, householdId, update]);

  useEffect(() => {
    if (!uid || !householdId) return;
    const unsubscribe = onScannerQueueChange(() => void readQueue());
    const visible = () => { if (document.visibilityState === 'visible') void readQueue(); };
    document.addEventListener('visibilitychange', visible);
    const first = window.setTimeout(() => void readQueue(), 0);
    return () => {
      window.clearTimeout(first);
      unsubscribe();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [uid, householdId, readQueue]);

  // Answered ops leave once the listener shows them, or after the grace even when nothing else changes.
  const answered = ops.some((tracked) => tracked.phase === 'answered');
  useEffect(() => {
    if (!answered) return;
    const timer = window.setTimeout(() => void readQueue(), ANSWERED_GRACE_MS + 50);
    return () => window.clearTimeout(timer);
  }, [answered, ops, readQueue]);
  // A never-sent op is rebased on every change of the listener (another member's write, or an
  // earlier change landing), so once sent it is recognised by the count it then applies to.
  const unsent = ops.some((tracked) => tracked.unsent);
  useEffect(() => {
    if (!answered && !unsent) return;
    const timer = window.setTimeout(() => void readQueue(), 0);
    return () => window.clearTimeout(timer);
  }, [answered, unsent, live, readQueue]);

  /** Shows `op` at once (before it is stored). */
  const track = useCallback((op: PantryPendingOp) => {
    update((current) => [...current.filter((tracked) => tracked.op.key !== op.key), { op, phase: 'storing' }]);
  }, [update]);
  /** Its answer: `saved` (shown until the listener has it, at most the grace) or `queued` (the queue reads decide). */
  const settle = useCallback((key: string, state: 'saved' | 'queued', patch?: Partial<PantryPendingOp>) => {
    update((current) => current.map((tracked): TrackedPantryOp => {
      if (tracked.op.key !== key) return tracked;
      const op = { ...tracked.op, ...patch } as PantryPendingOp;
      return state === 'saved' ? { op, phase: 'answered', answeredAt: Date.now() } : { op, phase: 'queued' };
    }));
    void readQueue();
  }, [update, readQueue]);
  /** Refused, did nothing, never stored, or removed before it was sent: shown no more. */
  const drop = useCallback((key: string) => {
    update((current) => current.filter((tracked) => tracked.op.key !== key));
  }, [update]);

  return useMemo(() => ({ ops, track, settle, drop }), [ops, track, settle, drop]);
}
