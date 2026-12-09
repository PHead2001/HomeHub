/**
 * The Shopping overview's Grocery section (S8a: SH-11a–c, SH-28c), pure: which
 * Grocery list the overview shows, its needed items grouped by aisle, who is
 * shopping it right now, and which pantry items are about to expire. Unit tested
 * in tests/unit/shopping-overview.test.ts.
 */

import type { ShoppingList, ShoppingListItem } from '@/lib/types';
import { groupItemsByAisle, type AisleGroup } from './items';
import { groupingOrder, type CategoryConfig } from './category-order';
import { toMillis } from './attribution';
import { daysUntilDay, groupPantryBatches, readPantryBatch } from './pantry-batches';
import { resolveGroceryDestination, type DestinationSource } from './destination';

/** The household's Grocery lists, in the order the lists are shown (by name). */
export const groceryListsOf = <T extends Pick<ShoppingList, 'type'>>(lists: readonly T[]): T[] =>
  lists.filter((list) => list.type === 'Grocery');

export type OverviewListChoice<T> = {
  /** The Grocery list the overview shows, or null (none, or still deciding). */
  list: T | null;
  /** Every Grocery list (more than one: the overview offers a switcher). */
  groceries: T[];
  /** The household default (or, without one, the lists' recent use) is not known yet: nothing is chosen, so no other list flashes first. */
  waiting: boolean;
  /** Which rule chose it (`resolveGroceryDestination`). */
  source: DestinationSource;
};

/**
 * Which Grocery list the overview shows, through the shared destination resolver
 * (`resolveGroceryDestination`, SH3-15): the one picked in the switcher on this
 * screen, else the household default (`shopping-settings/preferences`
 * `defaultGroceryListId`) while it is still a Grocery list, else the only Grocery
 * list, else the one anyone in the household added to or ticked on most recently
 * (`activity`, from each list's items), else the first by name. While the
 * default, or without one the activity, is still loading nothing is chosen
 * (unless the member picked).
 */
export function chooseOverviewList<T extends Pick<ShoppingList, 'id' | 'type' | 'name'>>({
  lists,
  defaultListId,
  defaultKnown,
  pickedId,
  activity,
  activityKnown = true,
}: {
  lists: readonly T[];
  defaultListId: string | null | undefined;
  /** The default is known (`preferencesKnown`). */
  defaultKnown: boolean;
  pickedId?: string | null;
  /** Each Grocery list's latest use (ms, null: none). */
  activity?: Readonly<Record<string, number | null | undefined>>;
  activityKnown?: boolean;
}): OverviewListChoice<T> {
  const { list, groceries, waiting, source } = resolveGroceryDestination({ lists, explicitId: pickedId, defaultListId, defaultKnown, activity, activityKnown });
  return { list, groceries, waiting, source };
}

/**
 * Each Grocery list's latest use for the overview's fallback (SH3-15), and whether
 * it is known enough to choose (and so latch) a list: a list with a live card
 * listener is known once that listener answered from the server, or from the
 * cache when offline. A cached answer while online may be yesterday's, so the
 * overview waits for the server, at most until `graceOver` (then a list not
 * confirmed counts with what it has, or as unused). Lists past the live listeners
 * have no activity and count as unused.
 */
export function overviewGroceryActivity({ lists, counts, liveIds, graceOver, offline }: {
  lists: ReadonlyArray<Pick<ShoppingList, 'id' | 'type'>>;
  counts: Readonly<Record<string, { lastActivity?: number | null; fromCache?: boolean } | undefined>>;
  liveIds: ReadonlySet<string>;
  graceOver: boolean;
  offline: boolean;
}): { activity: Record<string, number | null | undefined>; known: boolean } {
  const activity: Record<string, number | null | undefined> = {};
  let known = true;
  for (const list of lists) {
    if (list.type !== 'Grocery') continue;
    const entry = counts[list.id];
    const confirmed = Boolean(entry) && (!entry!.fromCache || offline);
    if (!confirmed && liveIds.has(list.id) && !graceOver) known = false;
    activity[list.id] = entry?.lastActivity;
  }
  return { activity, known };
}

/**
 * Whether the household default is known: the preferences listener failed (then
 * there is none), or answered from the server, or from the cache when offline
 * or when the cache already names a default. A cached "no document" alone is not
 * proof, so a default set elsewhere never loses to a fallback list for a moment.
 */
export const preferencesKnown = ({
  status,
  fromCache,
  offline,
  defaultListId,
}: {
  status: 'loading' | 'ready' | 'error';
  fromCache: boolean;
  offline: boolean;
  defaultListId: string | null;
}): boolean => status === 'error' || (status === 'ready' && (!fromCache || offline || defaultListId !== null));

/**
 * The needed items grouped by aisle exactly as the open list groups them (S6): a
 * list at a store follows the store's aisle order, a list whose order was edited
 * (`ordered`) its own order, any other list the supermarket walk.
 */
export function neededAisleGroups<T extends Pick<ShoppingListItem, 'name' | 'category' | 'status'>>(
  items: readonly T[],
  config: Pick<CategoryConfig, 'list' | 'ordered'>,
  store: { aisleOrder: readonly unknown[] } | null,
): AisleGroup<T>[] {
  const needed = items.filter((item) => item.status === 'needed');
  return groupItemsByAisle(needed, config.list, store || config.ordered ? { order: groupingOrder(config.list, store) } : {});
}

/** The empty "Needed" copy: one message, never "empty" and "in the cart" together (SH-10g). */
export function neededEmptyCopy({ total, canEdit }: { total: number; canEdit: boolean }): { title: string; description: string } {
  if (total === 0) {
    return {
      title: 'This list is empty',
      description: canEdit ? 'Type items into the field, like "milk, eggs, 2 bread".' : 'Items your household adds will show up here.',
    };
  }
  return {
    title: 'Nothing left to buy',
    description: canEdit ? 'Everything is in the cart. Type more items into the field, like "milk, eggs".' : 'Everything on this list is in the cart.',
  };
}

/** How long a tick counts as "shopping now" (SH-28c). */
export const SHOPPING_WINDOW_MS = 10 * 60_000;
/** Ticks one member needs in the window to count as shopping (one tick at home is not a trip). */
export const SHOPPING_MIN_TICKS = 2;

export type ShoppingActivity = {
  /** Who is shopping, most recent first (uids). */
  shopperUids: string[];
  /** Items still needed on the list. */
  left: number;
  /** "Alex is shopping · 7 left". */
  label: string;
};

/**
 * "Alex is shopping · 7 left" (SH-28c), from the list's live items alone: a
 * member is shopping when at least `minTicks` items carry their `purchasedByUid`
 * with a server `purchasedAt` inside the last `windowMs`. Ticks this device made
 * (their `purchaseOpId` is in `localOpIds`) never count, so the label names
 * someone else, or "You" on another device. A `purchasedAt` slightly in the
 * future (this device's clock is behind the server's) counts as now, up to one
 * window. A tick not yet acknowledged has no `purchasedAt` and does not count.
 */
export function shoppingActivity({
  items,
  now,
  uid,
  localOpIds,
  names,
  windowMs = SHOPPING_WINDOW_MS,
  minTicks = SHOPPING_MIN_TICKS,
  selfKnown = true,
}: {
  items: readonly Pick<ShoppingListItem, 'status' | 'purchasedByUid' | 'purchasedAt' | 'purchaseOpId'>[];
  now: number;
  uid: string | null | undefined;
  /** This device's recent ticks (`readLocalTicks`, kept across reloads). */
  localOpIds: ReadonlySet<string>;
  names: ReadonlyMap<string, string>;
  windowMs?: number;
  minTicks?: number;
  /**
   * Whether `localOpIds` is complete (`readLocalTicks` `reliable`). When it is
   * not (storage unavailable), the member's own ticks never count: no "You are
   * shopping on another device" that may be this device before a reload.
   */
  selfKnown?: boolean;
}): ShoppingActivity | null {
  const ticks = new Map<string, { count: number; latest: number }>();
  for (const item of items) {
    if (item.status !== 'purchased' || !item.purchasedByUid) continue;
    if (item.purchaseOpId && localOpIds.has(item.purchaseOpId)) continue;
    if (!selfKnown && item.purchasedByUid === uid) continue;
    const at = toMillis(item.purchasedAt);
    if (at === null) continue;
    const age = now - at;
    if (age > windowMs || age < -windowMs) continue;
    const entry = ticks.get(item.purchasedByUid) ?? { count: 0, latest: -Infinity };
    entry.count += 1;
    entry.latest = Math.max(entry.latest, at);
    ticks.set(item.purchasedByUid, entry);
  }
  const shopperUids = [...ticks.entries()]
    .filter(([, entry]) => entry.count >= minTicks)
    .sort((a, b) => b[1].latest - a[1].latest)
    .map(([shopper]) => shopper);
  if (shopperUids.length === 0) return null;
  const left = items.filter((item) => item.status === 'needed').length;
  const who = shopperUids.map((shopper) => (shopper === uid ? 'You' : names.get(shopper) ?? 'Someone'));
  const subject = who.length === 1
    ? (who[0] === 'You' ? 'You are shopping on another device' : `${who[0]} is shopping`)
    : `${who.slice(0, -1).join(', ')} and ${who[who.length - 1]} are shopping`;
  const tail = left === 0 ? 'all in the cart' : `${left} left`;
  return { shopperUids, left, label: `${subject} · ${tail}` };
}

export type ExpiringChip = { id: string; name: string; days: number; when: string };

/** "expired", "today", "tomorrow", "in 3 days". */
export function expiryWhen(days: number): string {
  if (days < 0) return 'expired';
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

/** Days ahead that count as "expiring soon" (the pantry's own "soon" state). */
export const EXPIRING_HORIZON_DAYS = 3;

/**
 * The pantry chips on the overview (SH-11c), on Pantry v2: one chip per product
 * (a name on one shelf, `groupPantryBatches`) whose soonest-expiring batch with
 * packages left expired or expires within `horizonDays` of the household's today
 * (`today`, YYYY-MM-DD). Batches are read with `readPantryBatch` (legacy documents
 * included) and their day counted with `daysUntilDay` in the household zone (what
 * `daysUntilExpiry` uses with a zone). A used-up batch (0 packages) never makes a
 * chip. The chip's id is that batch's id, the batch the Pantry tab opens, as a
 * tile tap opens its soonest batch. Soonest first, at most `limit`; the rest are
 * counted in `more`.
 */
export function expiringChips(
  items: readonly ({ id: string } & Record<string, unknown>)[],
  today: string,
  { timeZone = null, horizonDays = EXPIRING_HORIZON_DAYS, limit = 8 }: { timeZone?: string | null; horizonDays?: number; limit?: number } = {},
): { chips: ExpiringChip[]; more: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return { chips: [], more: 0 };
  const products = groupPantryBatches(items.map((item) => readPantryBatch(item.id, item, timeZone)));
  const soon: ExpiringChip[] = [];
  for (const product of products) {
    let best: { id: string; days: number } | null = null;
    for (const batch of product.batches) {
      if (batch.packages <= 0) continue;
      const days = daysUntilDay(batch.expiryDate, today, timeZone);
      if (days === null || days > horizonDays) continue;
      if (!best || days < best.days) best = { id: batch.id, days };
    }
    if (!best) continue;
    const name = product.name.trim() || 'Pantry item';
    soon.push({ id: best.id, name, days: best.days, when: expiryWhen(best.days) });
  }
  soon.sort((a, b) => a.days - b.days || a.name.localeCompare(b.name));
  return { chips: soon.slice(0, limit), more: Math.max(0, soon.length - limit) };
}

/**
 * Where older builds remembered the Grocery list this device used last, per
 * household. Nothing reads or writes it any more (the overview follows the shared
 * destination order, SH3-15); it is only cleared with the household.
 */
export const RECENT_GROCERY_KEY = 'homehub.shopping.recentGrocery.v1';

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** `localStorage`, or null where it cannot be reached (private mode, blocked site data). */
export function browserStorage(): KeyValueStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

type WriteGateInput = {
  targetListId: string | null | undefined;
  itemsListId: string | null | undefined;
  itemsStatus: 'loading' | 'ready' | 'error';
  categoriesStatus: 'loading' | 'ready' | 'error';
};

/**
 * Why a write (a quick-add, an Add Item save, an overview tick) must wait, or null
 * when it may run against `targetListId`: the page's items and categories listener
 * must follow that list, its items must have arrived in a snapshot (`ready`; a
 * listener that failed after one stays `ready` with its last items) and the
 * categories must have answered. Before that the known items are empty or another
 * list's, so a duplicate name would not merge into the needed item (it would be
 * added twice) and a category guess would use the wrong list. `retrying`: the
 * items listener failed before its first snapshot (the items are unknown; it
 * keeps retrying); `loading`: otherwise.
 */
export function writeWait({ targetListId, itemsListId, itemsStatus, categoriesStatus }: WriteGateInput): 'loading' | 'retrying' | null {
  if (!targetListId || targetListId !== itemsListId) return 'loading';
  if (itemsStatus === 'error') return 'retrying';
  if (itemsStatus !== 'ready' || categoriesStatus === 'loading') return 'loading';
  return null;
}

/** Whether a write may run now (`writeWait` is null). */
export const overviewWriteReady = (input: WriteGateInput): boolean => writeWait(input) === null;

/** The status line of a waiting quick-add field. */
export const writeWaitText = (wait: 'loading' | 'retrying', listName: string): string =>
  wait === 'retrying' ? `Could not load ${listName} yet. Retrying…` : `Loading ${listName}…`;

/** Where this device keeps the purchase ids of its own recent ticks (SH-28c), per household and list. */
export const LOCAL_TICKS_KEY = 'homehub.shopping.localTicks.v1';
/**
 * An acknowledged own tick is kept this long after its acknowledgement: a little
 * longer than the activity window (server and device clocks may differ).
 */
export const LOCAL_TICKS_KEEP_MS = 2 * SHOPPING_WINDOW_MS;
/** A tick this young is never dropped for missing from a snapshot (the snapshot may predate it). */
export const LOCAL_TICK_SYNC_GRACE_MS = 60_000;
/** At most this many own ticks are kept per list (the oldest acknowledged go first). */
export const LOCAL_TICKS_CAP = 200;

/**
 * One of this device's ticks. `ackAt` is null while the write is still pending
 * (offline, or not answered yet): its `purchasedAt` is a server timestamp set
 * only when the write reaches the server, so the purchase enters the activity
 * window then, and a pending tick is never aged out. Once acknowledged (`ackAt`,
 * this device's time) it is kept for `LOCAL_TICKS_KEEP_MS`.
 */
type LocalTick = { opId: string; at: number; ackAt: number | null; itemId?: string };

const readTick = (value: unknown): LocalTick | null => {
  if (!value || typeof value !== 'object') return null;
  const tick = value as Record<string, unknown>;
  if (typeof tick.opId !== 'string' || !tick.opId || typeof tick.at !== 'number') return null;
  // An entry without `ackAt` (written before pending ticks were kept) counts as acknowledged when made.
  const ackAt = tick.ackAt === null ? null : typeof tick.ackAt === 'number' ? tick.ackAt : tick.at;
  return { opId: tick.opId, at: tick.at, ackAt, ...(typeof tick.itemId === 'string' ? { itemId: tick.itemId } : {}) };
};

/** Pending ticks always stay; acknowledged ones while within the keep window of their acknowledgement. */
const keepTick = (tick: LocalTick, now: number) =>
  tick.ackAt === null || (now - tick.ackAt <= LOCAL_TICKS_KEEP_MS && tick.ackAt - now <= LOCAL_TICKS_KEEP_MS);

/** Bounded per list: past the cap, acknowledged ticks go oldest first, then pending ones. */
const capTicks = (ticks: LocalTick[]): LocalTick[] => {
  if (ticks.length <= LOCAL_TICKS_CAP) return ticks;
  const drop = new Set(
    [...ticks]
      .sort((a, b) => Number(a.ackAt === null) - Number(b.ackAt === null) || (a.ackAt ?? a.at) - (b.ackAt ?? b.at))
      .slice(0, ticks.length - LOCAL_TICKS_CAP),
  );
  return ticks.filter((tick) => !drop.has(tick));
};

function writeLocalTickMap(storage: KeyValueStorage, map: Record<string, LocalTick[]>): boolean {
  try {
    storage.setItem(LOCAL_TICKS_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

/** The stored map ("household/list" -> ticks), pruned; null when storage cannot be read. */
function readLocalTickMap(storage: KeyValueStorage, now: number): Record<string, LocalTick[]> | null {
  let raw: string | null;
  try {
    raw = storage.getItem(LOCAL_TICKS_KEY);
  } catch {
    return null;
  }
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(raw ?? '{}');
  } catch {
    parsed = {};
  }
  const map: Record<string, LocalTick[]> = {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const kept = value.map(readTick).filter((tick): tick is LocalTick => tick !== null && keepTick(tick, now));
    if (kept.length > 0) map[key] = kept;
  }
  return map;
}

const localTicksKey = (householdId: string, listId: string) => `${householdId}/${listId}`;

/**
 * This device's own recent ticks on one list (their purchase ids), restored from
 * storage and pruned to `LOCAL_TICKS_KEEP_MS`. `reliable` is false when storage
 * cannot be read or written: then the device cannot tell its own earlier ticks
 * (from before a reload) from another device's, and the overview shows no "You
 * are shopping on another device" (other members still show).
 */
export function readLocalTicks(
  storage: KeyValueStorage | null,
  householdId: string | null | undefined,
  listId: string | null | undefined,
  now: number,
): { opIds: Set<string>; reliable: boolean } {
  if (!householdId || !listId) return { opIds: new Set(), reliable: true };
  if (!storage) return { opIds: new Set(), reliable: false };
  const map = readLocalTickMap(storage, now);
  if (!map) return { opIds: new Set(), reliable: false };
  return { opIds: new Set((map[localTicksKey(householdId, listId)] ?? []).map((tick) => tick.opId)), reliable: true };
}

/**
 * Records one of this device's ticks as pending (not yet acknowledged); false
 * when it could not be stored (storage blocked or full).
 */
export function recordLocalTick(
  storage: KeyValueStorage | null,
  householdId: string | null | undefined,
  listId: string | null | undefined,
  opId: string,
  now: number,
  itemId?: string,
): boolean {
  if (!storage || !householdId || !listId || !opId) return false;
  const map = readLocalTickMap(storage, now);
  if (!map) return false;
  const key = localTicksKey(householdId, listId);
  const tick: LocalTick = { opId, at: now, ackAt: null, ...(itemId ? { itemId } : {}) };
  map[key] = capTicks([...(map[key] ?? []).filter((entry) => entry.opId !== opId), tick]);
  return writeLocalTickMap(storage, map);
}

/**
 * Marks a tick acknowledged by the server at `now` (its keep window starts then),
 * or forgets it (`refused`: the write was rejected, so no purchase carries its
 * id). False when storage failed; true when there was nothing to change.
 */
export function settleLocalTick(
  storage: KeyValueStorage | null,
  householdId: string | null | undefined,
  listId: string | null | undefined,
  opId: string,
  now: number,
  outcome: 'acknowledged' | 'refused',
): boolean {
  if (!storage || !householdId || !listId || !opId) return false;
  const map = readLocalTickMap(storage, now);
  if (!map) return false;
  const key = localTicksKey(householdId, listId);
  const ticks = map[key] ?? [];
  const index = ticks.findIndex((tick) => tick.opId === opId);
  if (index < 0) return true;
  if (outcome === 'refused') ticks.splice(index, 1);
  else if (ticks[index].ackAt === null) ticks[index] = { ...ticks[index], ackAt: now };
  else return true;
  if (ticks.length > 0) map[key] = ticks;
  else delete map[key];
  return writeLocalTickMap(storage, map);
}

/**
 * Brings the list's own ticks up to date with its items as the live listener
 * shows them (`items` must be a loaded snapshot of that list): a pending tick
 * whose item carries a server `purchasedAt` has reached the server (its keep
 * window starts now; this also covers a write acknowledged in an earlier session
 * or after a reload, when no write promise is left to report it); a tick whose
 * purchase is no longer on the list (the item is gone, un-ticked, or bought again
 * under another id) is dropped. Returns whether anything changed and was stored. `keep`: ticks
 * still waiting in the personal queue (EH-23), which no snapshot shows yet: never dropped.
 */
export function syncLocalTicks(
  storage: KeyValueStorage | null,
  householdId: string | null | undefined,
  listId: string | null | undefined,
  items: readonly Pick<ShoppingListItem, 'status' | 'purchaseOpId' | 'purchasedAt'>[],
  now: number,
  keep: ReadonlySet<string> = new Set(),
): boolean {
  if (!storage || !householdId || !listId) return false;
  const map = readLocalTickMap(storage, now);
  if (!map) return false;
  const key = localTicksKey(householdId, listId);
  const ticks = map[key];
  if (!ticks || ticks.length === 0) return false;
  const byOp = new Map<string, Pick<ShoppingListItem, 'purchasedAt'>>();
  for (const item of items) {
    if (item.status === 'purchased' && item.purchaseOpId) byOp.set(item.purchaseOpId, item);
  }
  let changed = false;
  const next: LocalTick[] = [];
  for (const tick of ticks) {
    const item = byOp.get(tick.opId);
    if (!item) {
      // A tick younger than the grace may not be in the snapshot yet, and a queued one is not
      // sent yet: kept for now.
      if (keep.has(tick.opId) || now - tick.at <= LOCAL_TICK_SYNC_GRACE_MS) next.push(tick);
      else changed = true;
      continue;
    }
    if (tick.ackAt === null && toMillis(item.purchasedAt) !== null) {
      next.push({ ...tick, ackAt: now });
      changed = true;
    } else {
      next.push(tick);
    }
  }
  if (!changed) return false;
  if (next.length > 0) map[key] = next;
  else delete map[key];
  return writeLocalTickMap(storage, map);
}
