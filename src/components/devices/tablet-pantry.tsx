'use client';

// The pantry on a registered wall tablet (docs/modules/devices/README.md, "The pantry on the
// tablet"; audit 3 SH3-1, SH3-9, HP3-34; owner decisions OD-1, OD-9). The kitchen tablet stands
// next to the fridge, so Shopping has a Pantry view: the summary counts (In stock, Use soon,
// Running low, each a filter), a search field, and the three shelves side by side (Fridge,
// Freezer, Pantry), soonest expiry first, as large product cards or, for a big pantry, a compact
// list (the choice is kept on this tablet). Everything is read through the tablet's own listener
// (the caller's `pantry:` listener) under the tablet's read rules; every write is a device action
// on the server, never a client write:
// - face level, with Undo (a tapped face is attribution, OD-9): Used one (`pantry.useUp` on the
//   product's soonest batch), +1 (`pantry.restock` on it), Out of this (`pantry.outOf`: every
//   batch of the product, then "Add to list?", D-8), Tossed it (`pantry.discard`, recorded as
//   thrown away) and Add to list (`shopping.add` onto the list Shopping resolved);
// - PIN level, no Undo (WT-6): Correct details (`pantry.edit`), Move to (`pantry.move`) and
//   Delete for good (`pantry.delete`, shopping.delete).
// The same action sheet opens from the list view's Use soon chips (SH3-9), with "Open in pantry".

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowRightLeft, ChefHat, LayoutGrid, List as ListIcon, Minus, MoreHorizontal, Pencil, Plus, ScanLine, Search, ShoppingCart, Trash2, X } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useUnsavedInput } from '@/hooks/use-shell-busy';
import { batchAmountLabel, chooseUsedUpBatch, planAddOne, productSummary, usableRecipeItems, type PantryBatch, type PantryProduct } from '@/lib/shopping/pantry-batches';
import { expiryLabelForDays } from '@/lib/shopping/pantry';
import { browserStorage } from '@/lib/shopping/overview';
import {
  TABLET_SHELVES,
  defaultPantryLayout,
  isRunningLow,
  pantryShelves,
  pantrySummary,
  pantryEditChanged,
  pantryEditChanges,
  pantryEditDraft,
  pantryTargetOf,
  productExpiry,
  readPantryLayout,
  rememberPantryLayout,
  tabletPantryProducts,
  type PantryEditDraft,
  type PantryFilter,
  type PantryLayout,
} from '@/lib/devices/tablet-pantry';
import type { KitchenList } from '@/lib/devices/tablet-shopping';
import type { PantryItemLocation } from '@/lib/types';
import { cn } from '@/lib/utils';
import { preloadScannerProps } from '@/lib/barcode/zxing-loader';
import { useTablet } from './tablet-context';

type Docs = ReadonlyArray<{ id: string } & Record<string, unknown>>;

/** The question after the last package went (D-8): Add to list / Not now; nothing is added without the tap. */
type AskAdd = { name: string; token: number };

const BIG = 'inline-flex min-h-14 items-center justify-center gap-2 rounded-xl px-4 text-lg font-medium disabled:opacity-60';

/**
 * The pantry's device actions for one view, shared by the shelves and the action sheet: each asks
 * "Who's here?" when nobody is remembered and runs through the tablet's action runtime (opId,
 * offline queue for the face actions, Undo toast). Returns the "Add to list?" question.
 */
function usePantryActions(list: KitchenList | null) {
  const { runAction } = useTablet();
  const [ask, setAsk] = useState<AskAdd | null>(null);
  const tokens = useRef(0);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const guard = async (key: string, work: () => Promise<void>) => {
    if (busy.has(key)) return;
    setBusy((current) => new Set(current).add(key));
    try {
      await work();
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };
  const askAfter = (name: string, outcome: { ok: boolean; data?: unknown }) => {
    const result = ((outcome.data ?? {}) as { result?: { askAddToList?: boolean } }).result;
    if (!outcome.ok || result?.askAddToList !== true) return null;
    const token = ++tokens.current;
    setAsk({ name, token });
    return token;
  };
  // Undone: the stock is back, so the question it raised no longer applies.
  const withdraw = (token: { current: number | null }) => () => setAsk((asked) => (asked && asked.token === token.current ? null : asked));

  const usedOne = (product: PantryProduct, batch: PantryBatch | undefined = chooseUsedUpBatch(product.batches)) => guard(product.key, async () => {
    if (!batch) return;
    const token = { current: null as number | null };
    const outcome = await runAction({ capability: 'pantry.useUp', label: product.name, intent: { itemId: batch.id }, onReverted: withdraw(token) });
    token.current = askAfter(product.name, outcome);
  });
  /**
   * One more: on the batch the sheet shows when it names one (a chip, a link, More), else on the
   * product's soonest batch (the card's +1, `planAddOne`). A full batch (10,000): the server
   * answers that a phone must split it.
   */
  const addOne = (product: PantryProduct, shown?: PantryBatch) => guard(product.key, async () => {
    const plan = shown ? null : planAddOne(product.batches);
    const batch = shown ?? (plan ? (plan.kind === 'increment' ? plan.batch : plan.full) : undefined);
    if (!batch) return;
    await runAction({ capability: 'pantry.restock', label: product.name, intent: { itemId: batch.id } });
  });
  const outOf = (product: PantryProduct) => guard(product.key, async () => {
    const itemIds = product.batches.filter((batch) => batch.packages > 0).map((batch) => batch.id);
    if (itemIds.length === 0) return;
    const token = { current: null as number | null };
    const outcome = await runAction({ capability: 'pantry.outOf', label: `Out of ${product.name}`, intent: { itemIds }, onReverted: withdraw(token) });
    token.current = askAfter(product.name, outcome);
  });
  const discard = (product: PantryProduct, batch: PantryBatch) => guard(product.key, async () => {
    await runAction({ capability: 'pantry.discard', label: `Tossed ${product.name}`, intent: { itemIds: [batch.id] } });
  });
  const addToList = (name: string) => guard(`list:${name}`, async () => {
    if (!list) return;
    await runAction({ capability: 'shopping.add', label: `Add to ${list.name}`, intent: { listId: list.id, entries: [{ name, quantity: 1 }] } });
  });
  const edit = async (product: PantryProduct, batch: PantryBatch, changes: { name?: string; packages?: number; expiryDate?: string | null }) =>
    (await runAction({ capability: 'pantry.edit', label: `Saved ${changes.name ?? product.name}`, intent: { itemId: batch.id, ...changes } })).ok;
  const move = async (product: PantryProduct, location: PantryItemLocation) =>
    (await runAction({ capability: 'pantry.move', label: `${product.name} moved to the ${location.toLowerCase()}`, intent: { itemIds: product.batches.map((batch) => batch.id), location } })).ok;
  const remove = async (product: PantryProduct) =>
    (await runAction({ capability: 'pantry.delete', label: `Deleted ${product.name}`, intent: { itemIds: product.batches.map((batch) => batch.id) } })).ok;
  return { ask, setAsk, busy, usedOne, addOne, outOf, discard, addToList, edit, move, remove };
}

type PantryActions = ReturnType<typeof usePantryActions>;

function AskAddPrompt({ actions, list }: { actions: PantryActions; list: KitchenList | null }) {
  const { ask } = actions;
  if (!ask) return null;
  return (
    <div role="alert" className="space-y-2 rounded-xl border bg-card p-3" data-testid="tablet-pantry-ask">
      <p className="text-lg font-medium">{list ? `That was the last ${ask.name}. Add to ${list.name}?` : `That was the last ${ask.name}.`}</p>
      <div className="flex gap-2">
        {list && (
          <button type="button" className={cn(BIG, 'flex-1 bg-primary text-primary-foreground')} onClick={() => { actions.setAsk(null); void actions.addToList(ask.name); }} data-testid="tablet-pantry-ask-add">
            Add
          </button>
        )}
        <button type="button" className={cn(BIG, 'flex-1 border')} onClick={() => actions.setAsk(null)} data-testid="tablet-pantry-ask-dismiss">Not now</button>
      </div>
    </div>
  );
}

/** "Expires tomorrow", "Expired 2 days ago": coloured like the shelves (red once past, amber within three days). */
function ExpiryBadge({ product, today, timeZone }: { product: PantryProduct; today: string; timeZone: string }) {
  const { days, state } = productExpiry(product, today, timeZone);
  const label = expiryLabelForDays(days);
  if (!label) return null;
  return (
    <span className={cn('rounded-full px-2.5 py-0.5 text-sm font-medium', state === 'expired' ? 'bg-destructive/10 text-destructive' : state === 'soon' ? 'bg-warning/15 text-warning' : 'bg-muted text-muted-foreground')}>
      {label}
    </span>
  );
}

function ProductButtons({ product, actions, onMore, compact }: { product: PantryProduct; actions: PantryActions; onMore: () => void; compact?: boolean }) {
  const busy = actions.busy.has(product.key);
  const size = compact ? 'min-h-12 px-3 text-base' : '';
  return (
    <div className="flex gap-2">
      <button type="button" disabled={busy || !chooseUsedUpBatch(product.batches)} onClick={() => void actions.usedOne(product)} className={cn(BIG, size, 'flex-1 bg-primary text-primary-foreground')} aria-label={`Used one ${product.name}`} data-testid={`tablet-pantry-use-${product.key}`}>
        <Minus aria-hidden className="h-5 w-5" /> Used one
      </button>
      <button type="button" disabled={busy} onClick={() => void actions.addOne(product)} className={cn(BIG, size, 'border bg-background')} aria-label={`One more ${product.name}`} data-testid={`tablet-pantry-add-${product.key}`}>
        <Plus aria-hidden className="h-5 w-5" /> 1
      </button>
      <button type="button" disabled={busy} onClick={onMore} className={cn(BIG, size, 'border bg-background')} aria-label={`More for ${product.name}`} data-testid={`tablet-pantry-more-${product.key}`}>
        <MoreHorizontal aria-hidden className="h-5 w-5" />
      </button>
    </div>
  );
}

function ProductCard({ product, today, timeZone, actions, onMore, focused }: { product: PantryProduct; today: string; timeZone: string; actions: PantryActions; onMore: () => void; focused: boolean }) {
  return (
    <li className={cn('space-y-3 rounded-2xl border bg-card p-4', focused && 'ring-4 ring-primary')} data-testid="tablet-pantry-product" data-product={product.key} data-focused={focused ? 'true' : undefined}>
      <div className="space-y-1">
        <p className="flex flex-wrap items-baseline gap-x-2 text-xl font-semibold">
          <span className="min-w-0 break-words">{product.name}</span>
          {isRunningLow(product) && <span className="text-sm font-medium text-muted-foreground">Running low</span>}
        </p>
        <ExpiryBadge product={product} today={today} timeZone={timeZone} />
        <p className="text-base text-muted-foreground">{productSummary(product, today)}</p>
      </div>
      <ProductButtons product={product} actions={actions} onMore={onMore} />
    </li>
  );
}

function ProductRow({ product, today, timeZone, actions, onMore, focused }: { product: PantryProduct; today: string; timeZone: string; actions: PantryActions; onMore: () => void; focused: boolean }) {
  return (
    <li className={cn('flex items-center gap-2 rounded-xl border bg-card px-3 py-2', focused && 'ring-4 ring-primary')} data-testid="tablet-pantry-product" data-product={product.key} data-focused={focused ? 'true' : undefined}>
      <div className="min-w-0 flex-1">
        <p className="truncate text-base font-semibold">{product.name}</p>
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
          <span>{product.totalPackages}</span>
          <ExpiryBadge product={product} today={today} timeZone={timeZone} />
        </p>
      </div>
      <ProductButtons product={product} actions={actions} onMore={onMore} compact />
    </li>
  );
}

/** What the action sheet is about: a product, and the batch a chip or a link named (else its soonest). */
export type PantrySheetTarget = { productKey: string; batchId: string | null; fromChip?: true };

const SHELF_LABEL: Record<PantryItemLocation, string> = { Fridge: 'Fridge', Freezer: 'Freezer', Pantry: 'Pantry' };

/**
 * The action sheet for one product (the shelves' More, and the Use soon chips, SH3-9).
 * Face level, with Undo: Used one, Restock one, Out of this, Tossed it, Add to list. PIN level:
 * Correct details, Move to, Delete for good. "Open in pantry" from a chip.
 */
export function PantryActionSheet({ target, docs, list, today, timeZone, onClose, actions, onOpenInPantry }: {
  target: PantrySheetTarget | null;
  docs: Docs;
  list: KitchenList | null;
  today: string;
  timeZone: string;
  onClose: () => void;
  actions: PantryActions;
  onOpenInPantry?: (batchId: string) => void;
}) {
  const products = useMemo(() => tabletPantryProducts(docs, timeZone), [docs, timeZone]);
  const found = target ? (target.batchId ? pantryTargetOf(products, target.batchId) : null) ?? (() => {
    const product = products.find((entry) => entry.key === target.productKey);
    const batch = product ? chooseUsedUpBatch(product.batches) ?? product.batches[0] : undefined;
    return product && batch ? { product, batch } : null;
  })() : null;
  // A new target starts on the actions.
  const targetKey = target ? `${target.productKey}|${target.batchId ?? ''}` : '';
  const [modeOf, setModeOf] = useState<{ key: string; mode: 'actions' | 'edit' | 'move' | 'delete' }>({ key: '', mode: 'actions' });
  const mode = modeOf.key === targetKey ? modeOf.mode : 'actions';
  const setMode = (next: 'actions' | 'edit' | 'move' | 'delete') => setModeOf({ key: targetKey, mode: next });
  const [draft, setDraft] = useState<PantryEditDraft>({ name: '', packages: '', expiry: '' });
  // Correct works on the batch it was opened for, against the values the form started from: a
  // live update meanwhile (another member's Used one, a batch emptied or removed) never moves the
  // correction to another batch or sends back a value nobody typed.
  const [editOf, setEditOf] = useState<{ key: string; batchId: string; base: PantryEditDraft } | null>(null);
  const editBase = mode === 'edit' && editOf?.key === targetKey ? editOf : null;
  const editTarget = editBase ? pantryTargetOf(products, editBase.batchId) : null;
  const [saving, setSaving] = useState(false);
  useUnsavedInput(editBase !== null && pantryEditChanged(editBase.base, draft));
  if (!target) return null;
  const close = () => { setMode('actions'); onClose(); };
  const faceThen = (work: () => Promise<void>) => { close(); void work(); };
  const startEdit = () => {
    if (!found) return;
    const base = pantryEditDraft(found.product.name, found.batch);
    setDraft(base);
    setEditOf({ key: targetKey, batchId: found.batch.id, base });
    setMode('edit');
  };
  const content = (): ReactNode => {
    if (mode === 'edit') {
      if (!editBase || !editTarget) {
        return (
          <div className="space-y-3" data-testid="tablet-pantry-edit-gone">
            <p className="text-lg text-muted-foreground">That batch was used up or removed meanwhile, so nothing was changed.</p>
            <button type="button" className={cn(BIG, 'w-full border')} onClick={() => setMode('actions')}>Back</button>
          </div>
        );
      }
      const { product, batch } = editTarget;
      const packages = Number(draft.packages);
      const valid = draft.name.trim().length > 0 && Number.isInteger(packages) && packages >= 1 && packages <= 10_000;
      return (
        <form
          className="space-y-3"
          data-testid="tablet-pantry-edit"
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid || saving) return;
            const changes = pantryEditChanges(editBase.base, draft);
            if (Object.keys(changes).length === 0) { close(); return; }
            setSaving(true);
            void actions.edit(product, batch, changes).then((ok) => { setSaving(false); if (ok) close(); });
          }}
        >
          <label className="block space-y-1 text-base font-medium">Name
            <Input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} maxLength={120} className="min-h-12 text-lg" data-testid="tablet-pantry-edit-name" />
          </label>
          <label className="block space-y-1 text-base font-medium">How many ({batchAmountLabel({ ...batch, packages: 1 })} each)
            <Input type="number" inputMode="numeric" min={1} max={10_000} value={draft.packages} onChange={(event) => setDraft({ ...draft, packages: event.target.value })} className="min-h-12 text-lg" data-testid="tablet-pantry-edit-packages" />
          </label>
          <label className="block space-y-1 text-base font-medium">Use by
            <div className="flex gap-2">
              <Input type="date" value={draft.expiry} onChange={(event) => setDraft({ ...draft, expiry: event.target.value })} className="min-h-12 flex-1 text-lg" data-testid="tablet-pantry-edit-expiry" />
              <button type="button" className={cn(BIG, 'border')} onClick={() => setDraft({ ...draft, expiry: '' })}>No date</button>
            </div>
          </label>
          <div className="flex gap-2">
            <button type="submit" disabled={!valid || saving} className={cn(BIG, 'flex-1 bg-primary text-primary-foreground')} data-testid="tablet-pantry-edit-save">Save (PIN)</button>
            <button type="button" className={cn(BIG, 'flex-1 border')} onClick={() => setMode('actions')}>Back</button>
          </div>
        </form>
      );
    }
    if (!found) return <p className="text-lg text-muted-foreground" data-testid="tablet-pantry-sheet-gone">That was used up or removed meanwhile.</p>;
    const { product, batch } = found;
    if (mode === 'move') {
      return (
        <div className="space-y-3" data-testid="tablet-pantry-move">
          <p className="text-lg">Move every {product.name} on the {product.location.toLowerCase()} shelf to:</p>
          <div className="grid grid-cols-2 gap-2">
            {TABLET_SHELVES.filter((shelf) => shelf !== product.location).map((shelf) => (
              <button key={shelf} type="button" disabled={saving} className={cn(BIG, 'border bg-background')} data-testid={`tablet-pantry-move-${shelf.toLowerCase()}`}
                onClick={() => { setSaving(true); void actions.move(product, shelf).then((ok) => { setSaving(false); if (ok) close(); }); }}>
                {SHELF_LABEL[shelf]}
              </button>
            ))}
          </div>
          <button type="button" className={cn(BIG, 'w-full border')} onClick={() => setMode('actions')}>Back</button>
        </div>
      );
    }
    if (mode === 'delete') {
      return (
        <div className="space-y-3" data-testid="tablet-pantry-delete">
          <p className="text-lg">Delete {product.name} from the {product.location.toLowerCase()} for good? This can&apos;t be undone. To say it was used or thrown away, use Out of this or Tossed it instead.</p>
          <div className="flex gap-2">
            <button type="button" disabled={saving} className={cn(BIG, 'flex-1 bg-destructive text-destructive-foreground')} data-testid="tablet-pantry-delete-confirm"
              onClick={() => { setSaving(true); void actions.remove(product).then((ok) => { setSaving(false); if (ok) close(); }); }}>
              Delete (PIN)
            </button>
            <button type="button" className={cn(BIG, 'flex-1 border')} onClick={() => setMode('actions')}>Back</button>
          </div>
        </div>
      );
    }
    const expiry = productExpiry({ nextExpiry: batch.expiryDate }, today, timeZone);
    return (
      <div className="space-y-4">
        <p className="text-base text-muted-foreground" data-testid="tablet-pantry-sheet-batch">
          {batchAmountLabel(batch)}{expiry.days !== null ? ` · ${expiryLabelForDays(expiry.days)}` : ''}{product.batches.length > 1 ? ` · ${product.batches.length} batches, ${productSummary(product, today)}` : ''}
        </p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={batch.packages <= 0} className={cn(BIG, 'bg-primary text-primary-foreground')} onClick={() => faceThen(() => actions.usedOne(product, batch.packages > 0 ? batch : undefined))} data-testid="tablet-pantry-sheet-use">
            <Minus aria-hidden className="h-5 w-5" /> Used one
          </button>
          <button type="button" className={cn(BIG, 'border bg-background')} onClick={() => faceThen(() => actions.addOne(product, batch))} data-testid="tablet-pantry-sheet-restock">
            <Plus aria-hidden className="h-5 w-5" /> Restock one
          </button>
          <button type="button" className={cn(BIG, 'border bg-background')} onClick={() => faceThen(() => actions.outOf(product))} data-testid="tablet-pantry-sheet-out">
            Out of this
          </button>
          <button type="button" className={cn(BIG, 'border bg-background')} onClick={() => faceThen(() => actions.discard(product, batch))} data-testid="tablet-pantry-sheet-toss">
            <Trash2 aria-hidden className="h-5 w-5" /> Tossed it
          </button>
          <button type="button" disabled={!list} className={cn(BIG, 'col-span-2 border bg-background')} onClick={() => faceThen(() => actions.addToList(product.name))} data-testid="tablet-pantry-sheet-list">
            <ShoppingCart aria-hidden className="h-5 w-5" /> {list ? `Add to ${list.name}` : 'No shopping list yet'}
          </button>
          {onOpenInPantry && (
            <button type="button" className={cn(BIG, 'col-span-2 border bg-background')} onClick={() => { close(); onOpenInPantry(batch.id); }} data-testid="tablet-pantry-sheet-open">
              Open in pantry
            </button>
          )}
        </div>
        <div className="space-y-2 border-t pt-3">
          <p className="text-sm font-medium text-muted-foreground">Needs a PIN</p>
          <div className="grid grid-cols-3 gap-2">
            <button type="button" className={cn(BIG, 'border bg-background text-base')} onClick={startEdit} data-testid="tablet-pantry-sheet-edit"><Pencil aria-hidden className="h-5 w-5" /> Correct</button>
            <button type="button" className={cn(BIG, 'border bg-background text-base')} onClick={() => setMode('move')} data-testid="tablet-pantry-sheet-move"><ArrowRightLeft aria-hidden className="h-5 w-5" /> Move to</button>
            <button type="button" className={cn(BIG, 'border bg-background text-base text-destructive')} onClick={() => setMode('delete')} data-testid="tablet-pantry-sheet-delete"><Trash2 aria-hidden className="h-5 w-5" /> Delete</button>
          </div>
        </div>
      </div>
    );
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="max-h-[calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px))] max-w-xl overflow-y-auto" data-testid="tablet-pantry-sheet">
        <DialogHeader>
          <DialogTitle className="text-2xl">{found?.product.name ?? 'Pantry item'}</DialogTitle>
          <DialogDescription>{found ? `On the ${found.product.location.toLowerCase()} shelf.` : 'Pantry'}</DialogDescription>
        </DialogHeader>
        {content()}
      </DialogContent>
    </Dialog>
  );
}

export { usePantryActions, AskAddPrompt };

/** The Pantry view (SH3-1). `focusItemId`: a batch to bring into view (HP3-34, a chip's "Open in pantry"). */
export function TabletPantryView({ docs, failed, timeZone, today, list, focusItemId, onScan, onCook }: {
  docs: Docs | null;
  failed: boolean;
  timeZone: string;
  today: string;
  list: KitchenList | null;
  focusItemId?: string;
  /** Opens the kitchen scanner (needs a list for its Add to list), or undefined when there is none. */
  onScan?: () => void;
  /** "What can I cook?" (SH3-24, `ai.recipe`): offered once two usable lines are in stock. */
  onCook?: () => void;
}) {
  const actions = usePantryActions(list);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<PantryFilter>('all');
  const [chosenLayout, setChosenLayout] = useState<PantryLayout | null>(() => (typeof window === 'undefined' ? null : readPantryLayout(browserStorage())));
  const [sheet, setSheet] = useState<PantrySheetTarget | null>(null);
  const products = useMemo(() => (docs ? tabletPantryProducts(docs, timeZone) : []), [docs, timeZone]);
  const summary = useMemo(() => pantrySummary(products, today, timeZone), [products, today, timeZone]);
  const canCook = useMemo(() => usableRecipeItems(products, today).length >= 2, [products, today]);
  const shelves = useMemo(() => pantryShelves(products, { today, timeZone, query, filter }), [products, today, timeZone, query, filter]);
  const layout = chosenLayout ?? defaultPantryLayout(products.length);
  const focused = useMemo(() => pantryTargetOf(products, focusItemId)?.product.key ?? null, [products, focusItemId]);
  useUnsavedInput(query.trim().length > 0);
  // HP3-34 / SH3-9: the linked batch's product is brought into view once it has loaded.
  const scrolledFor = useRef<string | null>(null);
  useEffect(() => {
    if (!focused || scrolledFor.current === focused) return;
    scrolledFor.current = focused;
    requestAnimationFrame(() => document.querySelector(`[data-testid="tablet-pantry-product"][data-product="${CSS.escape(focused)}"]`)?.scrollIntoView({ block: 'center' }));
  }, [focused]);
  const chooseLayout = (next: PantryLayout) => {
    setChosenLayout(next);
    rememberPantryLayout(browserStorage(), next);
  };
  if (!docs) return <p className="text-lg text-muted-foreground">{failed ? "The pantry couldn't be loaded right now. It tries again on its own." : 'Loading…'}</p>;
  const Item = layout === 'cards' ? ProductCard : ProductRow;
  const summaryChip = (id: PantryFilter, label: string, count: number, tone: string) => (
    <button
      type="button"
      aria-pressed={filter === id}
      onClick={() => setFilter(filter === id ? 'all' : id)}
      className={cn('flex min-h-14 items-baseline gap-2 rounded-xl border px-4 py-2 text-left', filter === id ? 'border-primary bg-primary/10' : 'bg-card')}
      data-testid={`tablet-pantry-summary-${id}`}
    >
      <span className={cn('font-headline text-2xl font-bold tabular-nums', tone)}>{count}</span>
      <span className="text-base">{label}</span>
    </button>
  );
  const empty = products.length === 0;
  return (
    <div className="space-y-4" data-testid="tablet-pantry">
      <div className="sticky top-0 z-10 space-y-3 bg-background pb-2">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Pantry summary">
          {summaryChip('all', 'In stock', summary.inStock, 'text-foreground')}
          {summaryChip('soon', 'Use soon', summary.useSoon, summary.useSoon > 0 ? 'text-warning' : 'text-muted-foreground')}
          {summaryChip('low', 'Running low', summary.runningLow, 'text-muted-foreground')}
          <div className="ml-auto flex gap-2">
            {onCook && canCook && (
              <button type="button" onClick={onCook} className={cn(BIG, 'border bg-card')} data-testid="tablet-pantry-cook">
                <ChefHat aria-hidden className="h-6 w-6" /> What can I cook?
              </button>
            )}
            {onScan && (
              <button type="button" onClick={onScan} {...preloadScannerProps} className={cn(BIG, 'border bg-card')} data-testid="tablet-pantry-scan">
                <ScanLine aria-hidden className="h-6 w-6" /> Scan product
              </button>
            )}
            <div role="radiogroup" aria-label="Show as" className="flex rounded-xl border">
              <button type="button" role="radio" aria-checked={layout === 'cards'} aria-label="Cards" onClick={() => chooseLayout('cards')} className={cn('inline-flex min-h-14 min-w-14 items-center justify-center rounded-l-xl', layout === 'cards' && 'bg-primary text-primary-foreground')} data-testid="tablet-pantry-layout-cards">
                <LayoutGrid aria-hidden className="h-6 w-6" />
              </button>
              <button type="button" role="radio" aria-checked={layout === 'list'} aria-label="Compact list" onClick={() => chooseLayout('list')} className={cn('inline-flex min-h-14 min-w-14 items-center justify-center rounded-r-xl', layout === 'list' && 'bg-primary text-primary-foreground')} data-testid="tablet-pantry-layout-list">
                <ListIcon aria-hidden className="h-6 w-6" />
              </button>
            </div>
          </div>
        </div>
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search the pantry" aria-label="Search the pantry" className="min-h-14 pl-12 pr-14 text-xl" maxLength={120} data-testid="tablet-pantry-search" />
          {query && (
            <button type="button" onClick={() => setQuery('')} aria-label="Clear the search" className="absolute right-1 top-1/2 inline-flex min-h-12 min-w-12 -translate-y-1/2 items-center justify-center rounded-full">
              <X aria-hidden className="h-5 w-5" />
            </button>
          )}
        </div>
        <AskAddPrompt actions={actions} list={list} />
      </div>
      {empty ? (
        <p className="text-lg text-muted-foreground" data-testid="tablet-pantry-empty">Nothing in the pantry yet. Scan a product to put it in.</p>
      ) : (
        <div className="grid grid-cols-3 gap-4" data-testid="tablet-pantry-shelves">
          {TABLET_SHELVES.map((shelf) => (
            <section key={shelf} aria-labelledby={`tablet-pantry-shelf-${shelf}`} className="min-w-0 space-y-2" data-testid={`tablet-pantry-shelf-${shelf.toLowerCase()}`}>
              <h2 id={`tablet-pantry-shelf-${shelf}`} className="flex items-baseline justify-between px-1 text-sm font-semibold uppercase tracking-wide text-primary">
                {SHELF_LABEL[shelf]} <span className="font-normal text-muted-foreground">{shelves[shelf].length}</span>
              </h2>
              {shelves[shelf].length === 0 ? (
                <p className="px-1 text-base text-muted-foreground">{query || filter !== 'all' ? 'Nothing here matches.' : 'Empty.'}</p>
              ) : (
                <ul className={layout === 'cards' ? 'space-y-3' : 'space-y-1.5'}>
                  {shelves[shelf].map((product) => (
                    <Item key={product.key} product={product} today={today} timeZone={timeZone} actions={actions} focused={product.key === focused} onMore={() => setSheet({ productKey: product.key, batchId: null })} />
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      )}
      <PantryActionSheet target={sheet} docs={docs} list={list} today={today} timeZone={timeZone} onClose={() => setSheet(null)} actions={actions} />
    </div>
  );
}
