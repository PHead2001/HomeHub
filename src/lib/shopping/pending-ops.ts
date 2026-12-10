/**
 * The Shopping page's own writes still on their way to the server (audit 3 EH-23), laid over
 * the live list so a tap shows at once. A phone's ticks, Not bought, item edits, removes, typed
 * adds and their Undo go through the personal offline queue to the server operations a wall
 * tablet runs (src/lib/shopping/personal-item-ops.ts); Firestore's own latency compensation no
 * longer shows them early, so this overlay does, and marks each touched row `pendingSync`
 * (honest: "not on the server yet") until the live listener shows the server's write.
 *
 * - An op is shown until the listener shows its effect (`opShown`: a tick's `purchaseOpId`, an
 *   item gone after a remove, an edit's values, an add's created items), so a row never flickers
 *   back between the server's answer and the listener's update.
 * - An op leaves the overlay when it was refused (at once), when the listener shows it, or a
 *   short while (`ANSWERED_GRACE_MS`) after it left the queue without either (a refusal told
 *   by the outbox's notice, or an operation that did nothing).
 * - After a reload the ops are rebuilt from the queue (`opFromQueued`), so a change made offline
 *   still shows as pending.
 * Pure; unit tested in tests/unit/shopping-pending-ops.test.ts.
 */
import { findMergeTarget, itemNameKey, normalizeItemName } from './items';
import type { ShoppingListItem } from '@/lib/types';

export type PendingEdit = { name?: string; quantity?: number; category?: string };
export type PendingAddEntry = { name: string; quantity: number; category: string; mergeInto?: string; forceNew?: true; size?: number; sizeUnit?: string };

export type PendingItemOp =
  | { kind: 'tick'; key: string; listId: string; itemId: string; uid: string }
  | { kind: 'untick'; key: string; listId: string; itemId: string }
  /** `status`: the state the edit was made in (it applies only while the item is still in it). */
  | { kind: 'edit'; key: string; listId: string; itemId: string; status: 'needed' | 'purchased'; changes: PendingEdit }
  | { kind: 'remove'; key: string; listId: string; itemId: string }
  /** `opId`: the tick it reverses. */
  | { kind: 'undoTick'; key: string; listId: string; itemId: string; opId: string }
  /** `opId`: the removal it reverses; `item`: the item as it was removed, when this page still knows it. */
  | { kind: 'undoRemove'; key: string; listId: string; itemId: string; opId: string; item?: ShoppingListItem }
  /**
   * `created` / `raised`: the items the server answered it created and raised (once known);
   * `baseline`: the list's needed items (id and quantity) when it was made, so the listener can
   * show it before (or without) the answer: a queued add synced later, a snapshot first.
   */
  | { kind: 'add'; key: string; listId: string; uid: string; entries: PendingAddEntry[]; created?: string[]; raised?: Array<{ itemId: string; after: number }>; baseline?: AddBaseline };

export type AddBaseline = Array<{ id: string; quantity: number }>;

/**
 * `op` with a baseline taken from the live list now, if it is an add without one and the
 * listener has loaded that list (`ready`): an empty list still loading is never a baseline,
 * or an existing item of the same name would read as the add's own new item.
 */
export const withAddBaseline = (op: PendingItemOp, live: { listId: string | null; items: readonly ShoppingListItem[]; ready: boolean }): PendingItemOp =>
  (op.kind === 'add' && !op.baseline && live.ready && live.listId === op.listId ? { ...op, baseline: addBaselineOf(live.items) } : op);

/** The baseline of an add made now (`items`: the live items of its list). */
export const addBaselineOf = (items: readonly ShoppingListItem[]): AddBaseline =>
  items.filter((item) => item.status === 'needed' && !isPendingRow(item)).map((item) => ({ id: item.id, quantity: item.quantity }));

/**
 * `storing`: made on this page, not in the queue yet; `queued`: in the queue (sending or
 * waiting); `answered`: no longer in the queue (or answered here), kept until the listener shows it.
 */
export type TrackedOp = { op: PendingItemOp; phase: 'storing' | 'queued' | 'answered'; answeredAt?: number };

/** How long an answered op is still shown while the listener has not caught up. */
export const ANSWERED_GRACE_MS = 5_000;

/** The id of a pending new row (never a Firestore id: such rows cannot be ticked or edited yet). */
/**
 * Whether a row still renders while AnimatePresence holds it after it left the list (`present`
 * false): an item's row does, for its exit animation; a pending new row never does, since the
 * server's row that replaces it (another key) is already there and two copies must never show
 * together, not even for the frame before the exit completes.
 */
export const rendersWhileLeaving = (item: Pick<ShoppingListItem, 'pendingRow'>, present: boolean): boolean =>
  present || !isPendingRow(item);

export const pendingRowId = (key: string, index: number): string => `pending-${key}-${index}`;
/**
 * A row this page made for an add not on the server yet (its own marker: a real item's id can
 * begin with `pending-` too, as "Pending order" slugs to it).
 */
export const isPendingRow = (item: Pick<ShoppingListItem, 'pendingRow'>): boolean => item.pendingRow === true;

type QueuedLike = { opId: string; serverOpId: string; kind: 'action' | 'undo'; uid: string; capability: string; intent: Readonly<Record<string, unknown>>; meta?: Readonly<Record<string, unknown>> };

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** The overlay op of a queued entry (another kind: null). */
export function opFromQueued(entry: QueuedLike, guessCategory: (name: string) => string = () => 'Other'): PendingItemOp | null {
  const listId = str(entry.intent.listId);
  const itemId = str(entry.intent.itemId);
  switch (entry.capability) {
    case 'shopping.tick':
      return listId && itemId ? { kind: 'tick', key: entry.opId, listId, itemId, uid: entry.uid } : null;
    case 'shopping.untick':
      return listId && itemId ? { kind: 'untick', key: entry.opId, listId, itemId } : null;
    case 'shopping.remove':
      return listId && itemId ? { kind: 'remove', key: entry.opId, listId, itemId } : null;
    case 'shopping.editItem': {
      if (!listId || !itemId) return null;
      const changes: PendingEdit = {};
      if (typeof entry.intent.name === 'string') changes.name = entry.intent.name;
      if (typeof entry.intent.quantity === 'number') changes.quantity = entry.intent.quantity;
      if (typeof entry.intent.category === 'string') changes.category = entry.intent.category;
      return { kind: 'edit', key: entry.opId, listId, itemId, status: entry.intent.status === 'purchased' ? 'purchased' : 'needed', changes };
    }
    case 'list.add': {
      if (!listId || !Array.isArray(entry.intent.entries)) return null;
      const entries = (entry.intent.entries as Array<Record<string, unknown>>).flatMap((added): PendingAddEntry[] => {
        if (typeof added?.name !== 'string' || typeof added.quantity !== 'number') return [];
        const category = typeof entry.intent.selectedCategory === 'string' && entry.intent.selectedCategory ? entry.intent.selectedCategory : guessCategory(added.name);
        return [{
          name: added.name, quantity: added.quantity, category,
          ...(typeof added.mergeInto === 'string' ? { mergeInto: added.mergeInto } : {}),
          ...(added.forceNew === true ? { forceNew: true as const } : {}),
        }];
      });
      return entries.length > 0 ? { kind: 'add', key: entry.opId, listId, uid: entry.uid, entries } : null;
    }
    default:
      return null;
  }
}

/**
 * The undo kinds' overlay op. The queue entry names only the operation's opId: the target comes
 * from that operation (still queued or tracked here) or, once it is gone (applied, then a
 * reload), from what the Undo kept on this device (`meta`: the item, and a removed item's copy).
 */
export function undoOpFromQueued(entry: QueuedLike, reversed: PendingItemOp | undefined): PendingItemOp | null {
  if (entry.kind !== 'undo') return null;
  const kept = entry.meta ? { listId: str(entry.meta.listId), itemId: str(entry.meta.itemId) } : { listId: null, itemId: null };
  const keptItem = entry.meta && entry.meta.item && typeof entry.meta.item === 'object' ? entry.meta.item as ShoppingListItem : undefined;
  if (entry.capability === 'shopping.tick.undo') {
    if (reversed?.kind === 'tick') return { kind: 'undoTick', key: entry.opId, listId: reversed.listId, itemId: reversed.itemId, opId: entry.serverOpId };
    if (!reversed && kept.listId && kept.itemId) return { kind: 'undoTick', key: entry.opId, listId: kept.listId, itemId: kept.itemId, opId: entry.serverOpId };
  }
  if (entry.capability === 'shopping.remove.undo') {
    if (reversed?.kind === 'remove') {
      return { kind: 'undoRemove', key: entry.opId, listId: reversed.listId, itemId: reversed.itemId, opId: entry.serverOpId, ...(keptItem ? { item: { ...keptItem, id: reversed.itemId } } : {}) };
    }
    if (!reversed && kept.listId && kept.itemId) {
      return { kind: 'undoRemove', key: entry.opId, listId: kept.listId, itemId: kept.itemId, opId: entry.serverOpId, ...(keptItem ? { item: { ...keptItem, id: kept.itemId } } : {}) };
    }
  }
  return null;
}

/**
 * The overlay ops of the queue's entries, in the queue's own order (pure): the actions are
 * looked up first, since an Undo names only its operation (still queued, or `tracked` on this
 * page, else what the Undo kept on this device); a change made after an Undo (an edit of a
 * restored item) stays after it.
 */
export function queuedOpsOf(entries: readonly QueuedLike[], tracked: readonly PendingItemOp[], guessCategory?: (name: string) => string): PendingItemOp[] {
  const byOpId = new Map<string, PendingItemOp>();
  const actions = new Map<string, PendingItemOp>();
  for (const entry of entries) {
    const op = opFromQueued(entry, guessCategory);
    if (op) {
      actions.set(entry.opId, op);
      byOpId.set(entry.serverOpId, op);
    }
  }
  const queued: PendingItemOp[] = [];
  for (const entry of entries) {
    const action = actions.get(entry.opId);
    if (action) {
      queued.push(action);
      continue;
    }
    const op = undoOpFromQueued(entry, byOpId.get(entry.serverOpId) ?? tracked.find((t) => t.key === entry.serverOpId));
    if (op) queued.push(op);
  }
  return queued;
}

const sameCategory = (a: string | undefined, b: string | undefined) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

/**
 * Whether the live list already shows `op`'s effect (or can never show it: the item is gone),
 * so the overlay no longer applies it. `items`: the live listener's items of the op's list.
 */
/**
 * What earlier adds of the same list were already found shown by (oldest first): the quantity
 * they account for on each item, and the new items they created. Two adds made against the same
 * baseline must not both be satisfied by one raise (Codex #358).
 */
export type AddsSeen = { raised: Map<string, number>; created: Set<string> };
export const noAddsSeen = (): AddsSeen => ({ raised: new Map(), created: new Set() });

export function opShown(op: PendingItemOp, items: readonly ShoppingListItem[], seen: AddsSeen = noAddsSeen()): boolean {
  const item = 'itemId' in op ? items.find((entry) => entry.id === op.itemId) : undefined;
  switch (op.kind) {
    case 'tick':
      // Ticked by this op, or bought by someone first (the server answers `already`), or gone.
      return !item || item.status === 'purchased';
    case 'untick':
      return !item || item.status === 'needed';
    case 'edit':
      return !item || item.status !== op.status || (
        (op.changes.name === undefined || item.name === normalizeItemName(op.changes.name))
        && (op.changes.quantity === undefined || item.quantity === op.changes.quantity)
        && (op.changes.category === undefined || sameCategory(item.category, op.changes.category))
      );
    case 'remove':
      return !item;
    case 'undoTick':
      // Undone (the server's `undoOpId`), or someone else's purchase since.
      return !item || item.undoOpId === op.opId || (item.status === 'purchased' && item.purchaseOpId !== op.opId);
    case 'undoRemove':
      return Boolean(item);
    case 'add': {
      if (!op.created) return op.baseline ? addShownSince(op, op.baseline, items, seen) : false;
      const shown = op.created.every((id) => items.some((entry) => entry.id === id))
        && (op.raised ?? []).every(({ itemId, after }) => {
          const raised = items.find((entry) => entry.id === itemId);
          return !raised || raised.status !== 'needed' || raised.quantity >= after;
        });
      if (shown) {
        // What it accounts for, so a later add made against the same baseline is judged past it.
        op.created.forEach((id) => seen.created.add(id));
        for (const { itemId, after } of op.raised ?? []) {
          const was = op.baseline?.find((entry) => entry.id === itemId)?.quantity;
          if (was !== undefined && after > was) seen.raised.set(itemId, (seen.raised.get(itemId) ?? 0) + after - was);
        }
      }
      return shown;
    }
  }
}

const keyOf = (name: string) => itemNameKey(normalizeItemName(name) || name);

/**
 * Whether the live items show the add `op` against its baseline, without the server's answer:
 * each entry is a new needed item of its name, or its merge target's quantity has risen by what
 * the entries merged into it (or that target is no longer needed: the server made a new item).
 */
function addShownSince(op: Extract<PendingItemOp, { kind: 'add' }>, baseline: AddBaseline, items: readonly ShoppingListItem[], seen: AddsSeen): boolean {
  const before = new Map(baseline.map((entry) => [entry.id, entry.quantity]));
  const needed = items.filter((item) => item.status === 'needed');
  const known = needed.filter((item) => before.has(item.id));
  // A new item an earlier add already accounts for is not this add's.
  const fresh = needed.filter((item) => !before.has(item.id) && !seen.created.has(item.id));
  const used = new Set<string>();
  const owed = new Map<string, number>();
  for (const entry of op.entries) {
    const key = keyOf(entry.name);
    const created = fresh.find((item) => !used.has(item.id) && keyOf(item.name) === key);
    if (created) {
      used.add(created.id);
      continue;
    }
    const target = entry.forceNew ? undefined
      : entry.mergeInto !== undefined ? entry.mergeInto
        : findMergeTarget(known, entry.name)?.id;
    if (!target) return false;
    owed.set(target, (owed.get(target) ?? 0) + entry.quantity);
  }
  const shown = [...owed].every(([id, extra]) => {
    const item = needed.find((entry) => entry.id === id);
    const was = before.get(id);
    return !item || was === undefined || item.quantity >= was + (seen.raised.get(id) ?? 0) + extra;
  });
  if (shown) {
    used.forEach((id) => seen.created.add(id));
    owed.forEach((extra, id) => seen.raised.set(id, (seen.raised.get(id) ?? 0) + extra));
  }
  return shown;
}

const mark = (item: ShoppingListItem, patch: Partial<ShoppingListItem>): ShoppingListItem => ({ ...item, ...patch, pendingSync: true });

/** `items` with `op` applied (no check whether it is shown). */
function applyOp(items: ShoppingListItem[], op: PendingItemOp, now: Date): ShoppingListItem[] {
  switch (op.kind) {
    case 'tick':
      return items.map((item) => (item.id === op.itemId && item.status === 'needed'
        ? mark(item, { status: 'purchased', purchasedByUid: op.uid, purchasedAt: now, purchaseOpId: op.key })
        : item));
    case 'untick':
      return items.map((item) => (item.id === op.itemId && item.status === 'purchased'
        ? mark(item, { status: 'needed', purchasedByUid: null, purchasedAt: null })
        : item));
    case 'undoTick':
      return items.map((item) => (item.id === op.itemId && item.purchaseOpId === op.opId
        ? mark(item, { status: 'needed', purchasedByUid: null, purchasedAt: null, undoOpId: op.opId })
        : item));
    case 'edit':
      return items.map((item) => {
        if (item.id !== op.itemId || item.status !== op.status) return item;
        const name = op.changes.name !== undefined ? normalizeItemName(op.changes.name) : undefined;
        return mark(item, {
          ...(name ? { name, nameKey: itemNameKey(name) } : {}),
          ...(op.changes.quantity !== undefined ? { quantity: op.changes.quantity } : {}),
          ...(op.changes.category !== undefined ? { category: op.changes.category, categorySource: 'manual' as const } : {}),
        });
      });
    case 'remove':
      return items.filter((item) => item.id !== op.itemId);
    case 'undoRemove':
      return op.item && !items.some((item) => item.id === op.itemId) ? [...items, mark(op.item, {})] : items;
    case 'add': {
      let next = items;
      op.entries.forEach((entry, index) => {
        const needed = next.filter((item) => item.status === 'needed');
        const target = entry.forceNew ? undefined
          : entry.mergeInto !== undefined ? needed.find((item) => item.id === entry.mergeInto)
            : findMergeTarget(needed, entry.name);
        if (target) {
          next = next.map((item) => (item.id === target.id ? mark(item, { quantity: item.quantity + entry.quantity }) : item));
          return;
        }
        const name = normalizeItemName(entry.name) || entry.name;
        next = [...next, {
          id: pendingRowId(op.key, index), name, nameKey: itemNameKey(name), quantity: entry.quantity, category: entry.category,
          createdAt: now, status: 'needed', addedByUid: op.uid, pendingSync: true, pendingRow: true,
          ...(entry.size !== undefined ? { size: entry.size } : {}), ...(entry.sizeUnit ? { sizeUnit: entry.sizeUnit } : {}),
        }];
      });
      return next;
    }
  }
}

/**
 * The live items of `listId` with this page's pending ops laid over them, oldest op first.
 * An op the listener already shows is skipped (never applied twice). An operation and its
 * Undo both still pending cancel out (the item shows as the listener has it).
 */
export function overlayItems(items: readonly ShoppingListItem[], ops: readonly TrackedOp[], listId: string | null, now: Date = new Date()): ShoppingListItem[] {
  if (!listId) return [...items];
  const ofList = ops.map(({ op }) => op).filter((op) => op.listId === listId);
  // The operations an Undo here reverses (pending or done): never laid over again.
  const reversed = new Set(ofList.flatMap((op) => (op.kind === 'undoTick' || op.kind === 'undoRemove' ? [op.opId] : [])));
  // Oldest first, per item: once an op on an item is still pending, every later op on it is too,
  // even one whose values the listener happens to show already (an edit back to the old
  // quantity, a tick after Not bought): the listener's copy is from before both.
  const waiting = new Set<string>();
  const adds = noAddsSeen();
  const pending = ofList.filter((op) => {
    const itemId = 'itemId' in op ? op.itemId : null;
    if (opShown(op, items, adds) && !(itemId !== null && waiting.has(itemId))) return false;
    if (itemId !== null) waiting.add(itemId);
    return true;
  });
  const unapplied = new Set(pending.map((op) => op.key));
  let next = [...items];
  for (const op of pending) {
    if (reversed.has(op.key)) continue;
    // The Undo of an operation the server has not applied yet: nothing to take back on screen.
    if ((op.kind === 'undoTick' || op.kind === 'undoRemove') && unapplied.has(op.opId)) continue;
    next = applyOp(next, op, now);
  }
  return next;
}

/**
 * The ops still to show after a queue read: an op in the queue is `queued`; one that left it
 * (or never reached it after it was stored) is `answered` from now; an answered op leaves once
 * the listener shows it (when its list is the one read) or after `ANSWERED_GRACE_MS`. Ops of
 * the queue this page has not seen yet are added (a reload, another tab).
 */
export function reconcileOps(
  ops: readonly TrackedOp[],
  queued: readonly PendingItemOp[],
  nowMs: number,
  live?: { listId: string; items: readonly ShoppingListItem[] },
): TrackedOp[] {
  const inQueue = new Map(queued.map((op) => [op.key, op]));
  const next: TrackedOp[] = [];
  const seen = new Set<string>();
  // Items with an earlier op still kept: a later op on them is not judged by the listener alone.
  const held = new Set<string>();
  const hold = (op: PendingItemOp) => { if ('itemId' in op) held.add(op.itemId); };
  const adds = noAddsSeen();
  // Adds that leave as shown: a later add made against the same baseline is moved past what they
  // added, or the listener's raise would read as that later add too once the first is gone.
  const shownAdds: Array<{ baseline: AddBaseline; raised: Map<string, number>; created: string[] }> = [];
  const rebase = (op: PendingItemOp): PendingItemOp => {
    if (op.kind !== 'add' || !op.baseline || shownAdds.length === 0) return op;
    let baseline = op.baseline;
    for (const shown of shownAdds) {
      baseline = baseline.map((entry) => {
        const extra = shown.raised.get(entry.id);
        const sameEra = shown.baseline.find((was) => was.id === entry.id)?.quantity === entry.quantity;
        return extra && sameEra ? { id: entry.id, quantity: entry.quantity + extra } : entry;
      });
      const live = new Set(baseline.map((entry) => entry.id));
      baseline = [...baseline, ...shown.created.filter((id) => !live.has(id)).map((id) => ({ id, quantity: 0 }))];
    }
    return { ...op, baseline };
  };
  for (const tracked of ops) {
    seen.add(tracked.op.key);
    const fromQueue = inQueue.get(tracked.op.key);
    if (fromQueue) {
      // The page's own copy is kept (an add's answer, an undone remove's item), with a baseline
      // a later read took for it (the list had not loaded when it was first rebuilt).
      const op = tracked.op.kind === 'add' && !tracked.op.baseline && fromQueue.kind === 'add' && fromQueue.baseline
        ? { ...tracked.op, baseline: fromQueue.baseline }
        : tracked.op;
      next.push({ op: rebase(op), phase: 'queued' });
      hold(op);
      continue;
    }
    if (tracked.phase === 'storing') {
      next.push({ ...tracked, op: rebase(tracked.op) });
      hold(tracked.op);
      continue;
    }
    const answeredAt = tracked.phase === 'answered' && tracked.answeredAt !== undefined ? tracked.answeredAt : nowMs;
    if (nowMs - answeredAt >= ANSWERED_GRACE_MS) continue;
    const earlierHeld = 'itemId' in tracked.op && held.has(tracked.op.itemId);
    if (live && tracked.op.listId === live.listId && !earlierHeld) {
      const raisedBefore = new Map(adds.raised);
      const createdBefore = new Set(adds.created);
      if (opShown(tracked.op, live.items, adds)) {
        if (tracked.op.kind === 'add' && tracked.op.baseline) {
          const raised = new Map([...adds.raised].flatMap(([id, n]): Array<[string, number]> => (n > (raisedBefore.get(id) ?? 0) ? [[id, n - (raisedBefore.get(id) ?? 0)]] : [])));
          shownAdds.push({ baseline: tracked.op.baseline, raised, created: [...adds.created].filter((id) => !createdBefore.has(id)) });
        }
        continue;
      }
    }
    next.push({ op: rebase(tracked.op), phase: 'answered', answeredAt });
    hold(tracked.op);
  }
  for (const op of queued) if (!seen.has(op.key)) next.push({ op: rebase(op), phase: 'queued' });
  return next;
}
