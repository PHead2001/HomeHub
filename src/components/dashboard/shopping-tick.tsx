'use client';

/**
 * HP-33c / HP-36b: tick a needed item from the dashboard's Shopping tile with the same server
 * operation the Shopping page's rows send (`shopping.tick` through the personal offline queue,
 * src/lib/shopping/personal-item-ops.ts; audit 3 EH-23): the reader as the buyer, the server's
 * time, this tap's opId as `purchaseOpId`, never over a purchase someone made first (the
 * server answers `already`), queued on this device when offline with the same honest status,
 * and a 10 s Undo (`shopping.tick.undo`, refused with "Changed by someone else — not undone"
 * when the item changed since).
 *
 * The row shows "saving" until the server (or the queue on this device) has the tick, then
 * done; the dashboard's live listeners drop it once the server's write arrives. A refused
 * tick comes back with Retry.
 * Focus after a keyboard tick (SH-26a) is the dashboard's shared rule for one-tap
 * actions (`ActionButton` and `focus-after-action.ts`).
 *
 * On a registered wall tablet (HP-33, HP-36) Tick is the device action `shopping.tick` for
 * the person chosen in "Who's here?": the server records them as the buyer with the tablet,
 * and the tablet's runtime shows the result and its Undo (docs/modules/devices/README.md).
 */
import { useCallback, useContext, useEffect, useRef } from 'react';
import { TabletContext } from '@/components/devices/tablet-context';
import Link from 'next/link';
import { ToastAction } from '@/components/ui/toast';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { playFeedback } from '@/lib/feedback';
import { UNDO_WINDOW_MS } from '@/lib/undo-window';
import { offlineTickNote } from '@/lib/shopping/save-status';
import { notUndoneNotice } from '@/lib/shopping/tick';
import { shoppingTickIO } from '@/lib/shopping/tick-firestore';
import { tickItem, undoTickItem } from '@/lib/shopping/personal-item-ops';
import { scannerRefusalCopy, scannerUndoCopy } from '@/lib/scanner/copy';
import type { ShoppingTileItem } from '@/lib/dashboard/facts';
import { shoppingRowKey, TICK_DONE_STATES, type TickRowState } from '@/lib/dashboard/shopping-tile';
import { cn } from '@/lib/utils';
import { ActionButton } from './one-tap';
import { useDoneTracking } from './use-done-tracking';
import styles from './dashboard.module.css';

/**
 * The tile's tick states. `liveKeys` are the listed rows' keys from live (or stale)
 * listener data, undefined while loading; a row is tickable only while it is listed.
 */
export function useShoppingTick(liveKeys?: readonly string[]) {
  const { currentUser } = useAuth();
  const { toast } = useToast();
  const { states, set, settle } = useDoneTracking<TickRowState>(liveKeys, TICK_DONE_STATES);
  const busy = useRef(new Set<string>());
  const live = useRef<ReadonlySet<string>>(new Set());
  // The first offline tick on this page carries the offline note in its Undo (SH-7c).
  const offlineNoted = useRef(false);
  const liveKey = liveKeys?.join('|');
  const householdId = currentUser?.householdId ?? null;
  const uid = currentUser?.uid ?? null;
  const tablet = useContext(TabletContext);

  useEffect(() => {
    live.current = new Set(liveKeys ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveKey]);

  const undo = useCallback(async (item: ShoppingTileItem, opId: string) => {
    if (!uid || !householdId) return;
    // The dashboard lists only needed items, so it cannot tell a newer purchase: the server
    // decides (only while this tick is still this person's purchase).
    const answer = await undoTickItem({ uid, householdId }, opId).catch(() => null);
    if (!answer) {
      toast({ variant: 'destructive', title: `Could not undo ${item.name}`, description: scannerRefusalCopy('failed') });
      return;
    }
    if (answer.state === 'removed') shoppingTickIO.settleLocal?.({ householdId, listId: item.listId, itemId: item.id }, opId, 'refused');
    if (answer.state === 'refused') {
      if (answer.code === 'changed_since' || answer.code === 'not_undoable') toast(notUndoneNotice(item.name)!);
      else if (answer.code !== 'already_undone') toast({ variant: 'destructive', title: `Could not undo ${item.name}`, description: scannerRefusalCopy(answer.code) });
      return;
    }
    const copy = scannerUndoCopy(answer);
    if (copy) toast(copy);
    set(shoppingRowKey(item), null);
  }, [householdId, uid, set, toast]);

  const tick = useCallback(async (item: ShoppingTileItem) => {
    const key = shoppingRowKey(item);
    if (tablet) {
      // A wall tablet has no signed-in person: the device action credits the chosen face.
      if (busy.current.has(key)) return;
      if (!live.current.has(key)) {
        set(key, null);
        toast({ title: 'Already changed', description: `${item.name} was ticked or removed on another device.` });
        return;
      }
      busy.current.add(key);
      set(key, 'saving');
      try {
        // Undone later (or a queued tick dropped at sync): the row's Tick works again.
        const result = await tablet.runAction({ capability: 'shopping.tick', label: item.name, intent: { listId: item.listId, itemId: item.id }, onReverted: () => set(key, null) });
        if (result.ok) {
          playFeedback('complete');
          settle(key);
        } else set(key, null);
      } finally {
        busy.current.delete(key);
      }
      return;
    }
    if (!householdId || !uid || busy.current.has(key)) return;
    // The live list lists needed items only: a row no longer in it was ticked or removed elsewhere.
    if (!live.current.has(key)) {
      set(key, null);
      toast({ title: 'Already changed', description: `${item.name} was ticked or removed on another device.` });
      return;
    }
    busy.current.add(key);
    set(key, 'saving');
    playFeedback('complete');
    const path = { householdId, listId: item.listId, itemId: item.id };
    const opId = crypto.randomUUID();
    shoppingTickIO.recordLocal?.(path, opId);
    try {
      const answer = await tickItem({ uid, householdId }, { listId: item.listId, itemId: item.id, name: item.name }, opId).catch(() => null);
      if (!answer || answer.state === 'refused') {
        shoppingTickIO.settleLocal?.(path, opId, 'refused');
        set(key, 'failed');
        toast({ variant: 'destructive', title: `Could not tick ${item.name}`, description: `It is still on the list. ${scannerRefusalCopy(answer?.state === 'refused' ? answer.code : 'failed')}` });
        return;
      }
      if (answer.state === 'saved') {
        shoppingTickIO.settleLocal?.(path, opId, 'acknowledged');
        if (answer.data.status !== 'ticked') {
          set(key, null);
          toast({ title: 'Already changed', description: `${item.name} was ticked or removed on another device.` });
          return;
        }
      }
      let note: string | undefined;
      if (answer.state === 'queued' && !offlineNoted.current) {
        offlineNoted.current = true;
        note = offlineTickNote(answer.durable);
      }
      // The Undo, as on the Shopping page.
      const handle = toast({
        group: 'shopping-tick',
        title: `${item.name} is in the cart`,
        description: note,
        duration: UNDO_WINDOW_MS,
        action: (
          <ToastAction altText={`Undo ticking ${item.name}`} onClick={() => { handle.dismiss(); void undo(item, opId); }}>
            Undo
          </ToastAction>
        ),
      });
      // Done until the row leaves.
      settle(key);
      if (answer.state === 'queued') {
        // Refused when a sync on this page sends it (the item stays needed, so the row never
        // leaves): the row's Tick works again, as after an immediate refusal.
        void answer.later?.then((late) => {
          if (late.state === 'refused') {
            shoppingTickIO.settleLocal?.(path, opId, 'refused');
            handle.dismiss();
            set(key, 'failed');
            toast({ variant: 'destructive', title: `Could not tick ${item.name}`, description: `It is still on the list. ${scannerRefusalCopy(late.code)}` });
            return;
          }
          if (late.state !== 'saved') return;
          shoppingTickIO.settleLocal?.(path, opId, 'acknowledged');
          if (late.data.status !== 'ticked') {
            handle.dismiss();
            set(key, null);
          }
        });
      }
    } finally {
      busy.current.delete(key);
    }
  }, [householdId, uid, set, settle, toast, undo, tablet]);

  return { states, tick };
}

export type ShoppingTick = ReturnType<typeof useShoppingTick>;

/**
 * The needed items below the tile's link, each with a tick for members with
 * `shopping.edit`. Beside the house only as many rows show as the screen height allows
 * (`.shoppingRows` in dashboard.module.css, `WIDE_TICK_ROW_STEPS`), and "+N more" is
 * left to the tile link.
 */
export function ShoppingTickRows({
  rows, more, showLists, canTick, tick,
}: {
  rows: ShoppingTileItem[];
  more: number;
  showLists: boolean;
  canTick: boolean;
  tick: ShoppingTick;
}) {
  if (rows.length === 0) return null;
  return (
    <div className={cn(styles.shoppingWork, 'flex min-w-0 flex-col gap-2')} data-testid="dashboard-shopping-items">
      <ul className={cn(styles.shoppingRows, 'flex flex-col gap-1.5')} aria-label="Needed shopping items">
        {rows.map((item) => {
          const key = shoppingRowKey(item);
          return (
            <li key={key} className="flex min-w-0 items-center justify-between gap-2" data-testid={`dashboard-shopping-item-${item.listId}-${item.id}`}>
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">
                  {item.name}
                  {item.quantity > 1 && <span className="font-normal text-muted-foreground"> ×{item.quantity}</span>}
                </span>
                {showLists && <span className="block truncate text-xs text-muted-foreground">{item.listName}</span>}
              </span>
              {canTick && (
                <ActionButton
                  state={tick.states[key]}
                  idle="Tick"
                  label={`Tick ${item.name}`}
                  testId={`shopping-tick-${item.listId}-${item.id}`}
                  actionKey={key}
                  onClick={() => void tick.tick(item)}
                />
              )}
            </li>
          );
        })}
      </ul>
      {more > 0 && (
        <Link prefetch={false} href="/shopping" className={cn(styles.hitSlop, styles.wideHide, 'self-start text-xs text-muted-foreground hover:text-foreground')} data-testid="dashboard-shopping-more">
          +{more} more
        </Link>
      )}
    </div>
  );
}
