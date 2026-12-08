'use client';

// The wall tablet's cart and item sheet (docs/modules/devices/README.md, "Shopping on the
// tablet"; audit 3 SH3-7, SH3-8; owner decision OD-9). The cart: every purchased item with its
// state (waiting to be put away, or already in the pantry) and "Not bought" (`shopping.untick`,
// face, Undo), and Put away & clear / Put away only, which open the phone's own put-away dialog
// (`PutAwayDialog`) and send its choices as one `shopping.putAway` (face, Undo), the dialog's
// trip id as the opId so a resend never puts anything away twice. The item sheet (a row's "⋯"):
// a quantity stepper, the name and the aisle (`shopping.editItem`, only the changed fields, on
// the item it opened for) and Remove (`shopping.remove`, shopping.delete), each face with Undo.
// Reads: the view's live items, plus one one-time read of the trips that already credited the
// cart's purchases when a put-away opens (as the phone's). Every write is a device action.

import { useState } from 'react';
import { Minus, Plus, Trash2, Undo2 } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useUnsavedInput } from '@/hooks/use-shell-busy';
import { CART_STATE_LABEL, cartRows, itemDraft, itemEditChanges, stepQuantity, type ItemDraft } from '@/lib/devices/tablet-cart';
import type { KitchenItem, KitchenList } from '@/lib/devices/tablet-shopping';
import { MAX_ITEM_NAME_LENGTH, MAX_ITEM_QUANTITY } from '@/lib/shopping/items';
import { tripGroup, type TripChoice, type TripMode } from '@/lib/shopping/trip-plan';
import { cn } from '@/lib/utils';
import { PutAwayDialog } from '../shopping/put-away-dialog';
import { useTablet } from './tablet-context';

const BIG = 'inline-flex min-h-14 items-center justify-center gap-2 rounded-xl px-4 text-lg font-medium disabled:opacity-60';

type PutAwayOpening = { openingId: number; mode: TripMode; items: KitchenItem[]; shelvedIds: ReadonlySet<string>; left: number };

/**
 * The cart (SH3-7): opened from "3 in the cart". `items`: the list's live items (the purchased
 * ones are shown). A put-away closes the cart and opens the put-away dialog.
 */
export function TabletCart({ open, onOpenChange, list, items, today, offline }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  list: KitchenList;
  items: readonly KitchenItem[];
  today: string;
  offline: boolean;
}) {
  const { householdId, runAction } = useTablet();
  const rows = cartRows(items);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [opening, setOpening] = useState<PutAwayOpening | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [openings, setOpenings] = useState(0);

  const notBought = async (item: KitchenItem) => {
    if (busy.has(item.id)) return;
    setBusy((current) => new Set(current).add(item.id));
    try {
      await runAction({ capability: 'shopping.untick', label: item.name, intent: { listId: list.id, itemId: item.id } });
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
  };

  // As the phone: the trips that already credited these purchases are read once (a failure or a
  // slow answer reads as none: the server's own check still applies), then the dialog opens on
  // at most one trip's worth of purchases.
  const startPutAway = async (mode: TripMode) => {
    if (preparing) return;
    setPreparing(true);
    try {
      const purchased = items.filter((item) => item.status === 'purchased');
      const ids = purchased.flatMap((item) => (item.purchaseOpId ? [item.purchaseOpId] : []));
      const credited = ids.length > 0
        ? await import('@/lib/shopping/trip-live').then(({ purchasesAlreadyPutAway }) => purchasesAlreadyPutAway(householdId, ids)).catch(() => new Set<string>())
        : new Set<string>();
      const group = tripGroup(purchased, mode, credited);
      onOpenChange(false);
      if (group.items.length === 0) return;
      const openingId = openings + 1;
      setOpenings(openingId);
      setOpening({ openingId, mode, items: group.items, shelvedIds: group.shelvedIds, left: group.left });
    } finally {
      setPreparing(false);
    }
  };

  const confirm = async (current: PutAwayOpening, tripId: string, choices: TripChoice[]) => {
    const outcome = await runAction({
      capability: 'shopping.putAway',
      label: current.mode === 'putAway' ? 'Put away' : 'Put away & clear',
      opId: tripId,
      intent: { listId: list.id, mode: current.mode, items: choices },
    });
    return outcome.ok && !outcome.queued;
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px))] max-w-2xl overflow-y-auto" data-testid="tablet-cart">
          <DialogHeader>
            <DialogTitle className="text-2xl">In the cart</DialogTitle>
            <DialogDescription>Bought and waiting to be put away. Put away puts food on the pantry shelves; anything you untick there only leaves the list.</DialogDescription>
          </DialogHeader>
          {rows.length === 0 ? (
            <p className="text-lg text-muted-foreground" data-testid="tablet-cart-empty">Nothing in the cart.</p>
          ) : (
            <ul className="space-y-2">
              {rows.map(({ item, state }) => (
                <li key={item.id} className="flex items-center gap-3 rounded-xl border bg-card px-4 py-2" data-testid={`tablet-cart-item-${item.id}`}>
                  <span className="min-w-0 flex-1">
                    <span className="block text-lg font-medium">
                      {item.name}
                      {item.quantity > 1 && <span className="font-normal text-muted-foreground"> ×{item.quantity}</span>}
                    </span>
                    <span className={cn('block text-sm', state === 'in_pantry' ? 'text-success' : 'text-muted-foreground')} data-testid={`tablet-cart-state-${item.id}`}>{CART_STATE_LABEL[state]}</span>
                  </span>
                  <button
                    type="button"
                    disabled={busy.has(item.id)}
                    onClick={() => void notBought(item)}
                    className={cn(BIG, 'shrink-0 border bg-background text-base')}
                    data-testid={`tablet-cart-untick-${item.id}`}
                  >
                    <Undo2 aria-hidden className="h-5 w-5" /> Not bought
                  </button>
                </li>
              ))}
            </ul>
          )}
          {rows.length > 0 && (
            <div className="grid grid-cols-2 gap-2 border-t pt-3">
              <button type="button" disabled={preparing || offline} onClick={() => void startPutAway('putAwayAndClear')} className={cn(BIG, 'bg-primary text-primary-foreground')} data-testid="tablet-cart-put-away-clear">
                Put away &amp; clear
              </button>
              <button type="button" disabled={preparing || offline} onClick={() => void startPutAway('putAway')} className={cn(BIG, 'border bg-background')} data-testid="tablet-cart-put-away">
                Put away only
              </button>
              {offline && <p className="col-span-2 text-sm text-muted-foreground">Putting away needs a connection.</p>}
            </div>
          )}
        </DialogContent>
      </Dialog>
      {opening && (
        <PutAwayDialog
          key={opening.openingId}
          open
          onOpenChange={(next) => { if (!next) setOpening((current) => (current?.openingId === opening.openingId ? null : current)); }}
          items={opening.items}
          shelvedIds={opening.shelvedIds}
          left={opening.left}
          mode={opening.mode}
          today={today}
          offline={offline}
          onConfirm={(tripId, choices) => confirm(opening, tripId, choices)}
        />
      )}
    </>
  );
}

/**
 * The item sheet (SH3-8), opened from a row's "⋯": it keeps the item id and the values it opened
 * with, so a save changes that item only and sends only what was changed here. An item bought or
 * removed while it is open says so instead of saving.
 */
export function TabletItemSheet({ itemId, list, items, categories, onClose }: {
  itemId: string | null;
  list: KitchenList;
  items: readonly KitchenItem[];
  categories: readonly string[];
  onClose: () => void;
}) {
  const { runAction } = useTablet();
  const live = itemId ? items.find((item) => item.id === itemId && item.status === 'needed') ?? null : null;
  // The values the sheet opened with, kept for this item only.
  const [opened, setOpened] = useState<{ itemId: string; base: ItemDraft; draft: ItemDraft } | null>(null);
  const [saving, setSaving] = useState(false);
  const current = opened && opened.itemId === itemId ? opened : null;
  // Closed: the next opening starts from the item as it is then.
  if (!itemId && opened) setOpened(null);
  if (itemId && live && !current) {
    const base = itemDraft(live);
    setOpened({ itemId, base, draft: base });
  }
  const changes = current ? itemEditChanges(current.base, current.draft) : {};
  useUnsavedInput(Object.keys(changes).length > 0);
  if (!itemId) return null;
  const setDraft = (draft: ItemDraft) => setOpened((previous) => (previous && previous.itemId === itemId ? { ...previous, draft } : previous));
  const aisles = categories.length > 0 ? categories : [current?.base.category ?? 'Other'];
  const save = async () => {
    if (!current || saving) return;
    if (Object.keys(changes).length === 0) { onClose(); return; }
    setSaving(true);
    const outcome = await runAction({ capability: 'shopping.editItem', label: changes.name ?? current.base.name, intent: { listId: list.id, itemId, ...changes } });
    setSaving(false);
    if (outcome.ok) onClose();
  };
  const remove = () => {
    if (!current) return;
    onClose();
    void runAction({ capability: 'shopping.remove', label: current.base.name, intent: { listId: list.id, itemId } });
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px))] max-w-xl overflow-y-auto" data-testid="tablet-item-sheet">
        <DialogHeader>
          <DialogTitle className="text-2xl">{current?.base.name ?? 'Item'}</DialogTitle>
          <DialogDescription>Change how many, the name or the aisle, or remove it from {list.name}.</DialogDescription>
        </DialogHeader>
        {!live || !current ? (
          <div className="space-y-3" data-testid="tablet-item-sheet-gone">
            <p className="text-lg text-muted-foreground">That item was bought or removed meanwhile, so nothing was changed.</p>
            <button type="button" className={cn(BIG, 'w-full border')} onClick={onClose}>Close</button>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <div className="flex items-center gap-3" role="group" aria-label="How many">
              <button type="button" aria-label="One fewer" disabled={current.draft.quantity <= 1} onClick={() => setDraft({ ...current.draft, quantity: stepQuantity(current.draft.quantity, -1) })} className={cn(BIG, 'w-16 border')} data-testid="tablet-item-sheet-minus">
                <Minus aria-hidden className="h-6 w-6" />
              </button>
              <span className="min-w-16 text-center text-3xl font-semibold tabular-nums" data-testid="tablet-item-sheet-quantity">{current.draft.quantity}</span>
              <button type="button" aria-label="One more" disabled={current.draft.quantity >= MAX_ITEM_QUANTITY} onClick={() => setDraft({ ...current.draft, quantity: stepQuantity(current.draft.quantity, 1) })} className={cn(BIG, 'w-16 border')} data-testid="tablet-item-sheet-plus">
                <Plus aria-hidden className="h-6 w-6" />
              </button>
            </div>
            <label className="block space-y-1 text-base font-medium">Name
              <Input value={current.draft.name} maxLength={MAX_ITEM_NAME_LENGTH} onChange={(event) => setDraft({ ...current.draft, name: event.target.value })} className="min-h-12 text-lg" data-testid="tablet-item-sheet-name" />
            </label>
            <fieldset className="space-y-1">
              <legend className="text-base font-medium">Aisle</legend>
              <div className="flex flex-wrap gap-2">
                {aisles.map((aisle) => {
                  const chosen = aisle.toLowerCase() === current.draft.category.toLowerCase();
                  return (
                    <button key={aisle} type="button" aria-pressed={chosen} onClick={() => setDraft({ ...current.draft, category: aisle })}
                      className={cn('min-h-12 rounded-full border px-4 text-base', chosen ? 'border-primary bg-primary/10 font-semibold text-primary' : 'border-border bg-card')}
                      data-testid={`tablet-item-sheet-aisle-${aisle.toLowerCase()}`}>
                      {aisle}
                    </button>
                  );
                })}
              </div>
            </fieldset>
            <div className="grid grid-cols-2 gap-2 border-t pt-3">
              <button type="submit" disabled={saving || !current.draft.name.trim()} className={cn(BIG, 'bg-primary text-primary-foreground')} data-testid="tablet-item-sheet-save">Save</button>
              <button type="button" onClick={remove} className={cn(BIG, 'border bg-background text-destructive')} data-testid="tablet-item-sheet-remove">
                <Trash2 aria-hidden className="h-5 w-5" /> Remove
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
