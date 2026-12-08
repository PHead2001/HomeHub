'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onScannerQueueChange, waitingScannerIntents } from '@/lib/scanner/scanner-client';
import { ANSWERED_GRACE_MS, addBaselineOf, opFromQueued, reconcileOps, undoOpFromQueued, type PendingItemOp, type TrackedOp } from '@/lib/shopping/pending-ops';
import type { ShoppingListItem } from '@/lib/types';

type Live = { listId: string | null; items: readonly ShoppingListItem[] };
type Held = { key: string | null; ops: TrackedOp[] };

/** An add without a baseline gets its list's needed items now (when the listener shows that list). */
const withBaseline = (op: PendingItemOp, live: Live): PendingItemOp =>
  (op.kind === 'add' && !op.baseline && live.listId === op.listId ? { ...op, baseline: addBaselineOf(live.items) } : op);

/**
 * This page's pending Shopping writes (audit 3 EH-23; src/lib/shopping/pending-ops.ts): the ops
 * made here (`track`) and the ones waiting in this person's queue on this device (read again on
 * every queue change, another tab's included, and when the page is shown again). The caller lays
 * `ops` over the live items with `overlayItems`. `live`: the listener's items now (an answered
 * op leaves once they show it); `guessCategory`: the aisle a pending new row rebuilt from the
 * queue shows until the server's item arrives.
 */
export function usePendingItemOps(session: { uid: string | null; householdId: string | null }, live: Live, guessCategory: (name: string) => string) {
  const { uid, householdId } = session;
  const sessionKey = uid && householdId ? `${uid}/${householdId}` : null;
  // Held per session: another account or household never sees these.
  const [held, setHeld] = useState<Held>({ key: sessionKey, ops: [] });
  const ops = useMemo(() => (held.key === sessionKey ? held.ops : []), [held, sessionKey]);
  const update = useCallback((change: (current: TrackedOp[]) => TrackedOp[]) => {
    setHeld((current) => ({ key: sessionKey, ops: change(current.key === sessionKey ? current.ops : []) }));
  }, [sessionKey]);

  const opsRef = useRef<TrackedOp[]>([]);
  const liveRef = useRef<Live>(live);
  const guessRef = useRef(guessCategory);
  useEffect(() => {
    opsRef.current = ops;
    liveRef.current = live;
    guessRef.current = guessCategory;
  });

  const readQueue = useCallback(async () => {
    if (!uid || !householdId) return;
    const entries = await waitingScannerIntents({ uid, householdId });
    const queued: PendingItemOp[] = [];
    const byOpId = new Map<string, PendingItemOp>();
    for (const entry of entries) {
      const op = opFromQueued(entry, guessRef.current);
      if (op) {
        queued.push(op);
        byOpId.set(entry.serverOpId, op);
      }
    }
    for (const entry of entries) {
      // An Undo names only its operation: its target comes from that operation, still queued or
      // still tracked on this page.
      const tracked = opsRef.current.find((t) => t.op.key === entry.serverOpId)?.op;
      const op = undoOpFromQueued(entry, byOpId.get(entry.serverOpId) ?? tracked);
      if (op) queued.push(op);
    }
    const { listId, items } = liveRef.current;
    // An op this page tracks keeps its own copy (an add's answer, an undone remove's item); an
    // add first seen in the queue (a reload) takes the list as it is now as its baseline.
    update((current) => reconcileOps(current, queued.map((op) => current.find((t) => t.op.key === op.key)?.op ?? withBaseline(op, liveRef.current)), Date.now(), listId ? { listId, items } : undefined));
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
  useEffect(() => {
    if (!answered) return;
    const timer = window.setTimeout(() => void readQueue(), 0);
    return () => window.clearTimeout(timer);
  }, [answered, live.items, readQueue]);

  /** Shows `op` at once (before it is stored). */
  const track = useCallback((op: PendingItemOp) => {
    const shown = withBaseline(op, liveRef.current);
    update((current) => [...current.filter((tracked) => tracked.op.key !== op.key), { op: shown, phase: 'storing' }]);
  }, [update]);
  /**
   * Its answer: `saved` (applied: shown until the listener has it, at most the grace) or
   * `queued` (waiting in the queue: the queue reads decide from now on). `patch`: what the
   * answer adds (an add's created items).
   */
  const settle = useCallback((key: string, state: 'saved' | 'queued', patch?: Record<string, unknown>) => {
    update((current) => current.map((tracked): TrackedOp => {
      if (tracked.op.key !== key) return tracked;
      const op = { ...tracked.op, ...patch } as PendingItemOp;
      return state === 'saved' ? { op, phase: 'answered', answeredAt: Date.now() } : { op, phase: 'queued' };
    }));
    void readQueue();
  }, [update, readQueue]);
  /** Refused, never stored, or removed before it was sent: shown no more. */
  const drop = useCallback((key: string) => {
    update((current) => current.filter((tracked) => tracked.op.key !== key));
  }, [update]);

  return useMemo(() => ({ ops, track, settle, drop }), [ops, track, settle, drop]);
}
