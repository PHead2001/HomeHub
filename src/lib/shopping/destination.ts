/**
 * Where an addition goes when the person did not name a list (SH3-15, QA3-3,
 * BL3-1): one resolver for the Shopping overview, the recipe and pantry
 * "Put on a shopping list", the command palette's Quick Add and the kitchen scan
 * station. Pure; unit tested in tests/unit/shopping-destination.test.ts.
 *
 * Order, first match wins, among the household's Grocery lists only:
 *   1. the list explicitly chosen on this surface (a picker, the overview switcher);
 *   2. the scan station's remembered destination (only the station passes it);
 *   3. the household default (`shopping-settings/preferences` `defaultGroceryListId`);
 *   4. the only Grocery list;
 *   5. the Grocery list anyone in the household added to or ticked on most recently
 *      (from its items' `createdAt`, `purchasedAt`, `editedAt`, `restoredAt` and
 *      `mergedAt`, `ITEM_ACTIVITY_FIELDS`);
 *   6. the first Grocery list by name (nothing known about any of them).
 * An addition on one surface never changes another surface's explicit or
 * remembered choice; only the household-wide fallback (5) follows use.
 */
import { toMillis } from './attribution';

/** What the resolver needs of a list (a `ShoppingList`, a command-palette or kitchen list). */
export type DestinationList = { id: string; name: string; type?: string };

export type DestinationSource = 'explicit' | 'station' | 'default' | 'only' | 'recent' | 'first' | 'none';

const byName = (a: DestinationList, b: DestinationList) =>
  String(a.name ?? '').localeCompare(String(b.name ?? '')) || a.id.localeCompare(b.id);

export type DestinationChoice<T> = {
  /** Where an addition goes, or null (no Grocery list, or still deciding). */
  list: T | null;
  /** Which rule chose it ('none': no Grocery list). */
  source: DestinationSource;
  /** Every Grocery list, by name. */
  groceries: T[];
  /** The household default or the recent use is not known yet: nothing is chosen, so no other list flashes first. */
  waiting: boolean;
};

/** The household's Grocery lists, by name (then id, so equal names keep one order). */
export const eligibleGroceryLists = <T extends DestinationList>(lists: readonly T[]): T[] =>
  lists.filter((list) => list.type === 'Grocery').sort(byName);

/** The list (of those given, already by name) used most recently, or null when none has known use. */
function mostRecent<T extends DestinationList>(lists: readonly T[], activity: Readonly<Record<string, number | null | undefined>> | undefined): T | null {
  let recent: T | null = null;
  let recentAt = -Infinity;
  for (const list of lists) {
    const at = activity?.[list.id];
    if (typeof at === 'number' && Number.isFinite(at) && at > recentAt) {
      recent = list;
      recentAt = at;
    }
  }
  return recent;
}

/**
 * The item fields whose latest value says when a list was last used: added,
 * ticked, edited, restored by Undo, or an addition merged into it (a raised quantity). The live listeners read them from every item;
 * `readListActivity` queries the newest item by each, so both see the same use.
 */
export const ITEM_ACTIVITY_FIELDS = ['createdAt', 'purchasedAt', 'editedAt', 'restoredAt', 'mergedAt'] as const;

type ActivityFields = Partial<Record<(typeof ITEM_ACTIVITY_FIELDS)[number], unknown>>;

/** The latest moment an item was added, ticked, edited or restored (ms), or null when none is known. */
export function itemActivityMillis(item: ActivityFields): number | null {
  let latest: number | null = null;
  for (const field of ITEM_ACTIVITY_FIELDS) {
    const value = item[field];
    const at = toMillis(value);
    if (at !== null && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/** The latest activity over a list's items (ms), or null for a list with none known. */
export function listActivityMillis(items: readonly ActivityFields[]): number | null {
  let latest: number | null = null;
  for (const item of items) {
    const at = itemActivityMillis(item);
    if (at !== null && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/**
 * The destination for an addition (see the order above). `activity` maps a list id
 * to its latest use (ms, null: never used); a list missing from it counts as
 * unknown, and while `activityKnown` is false the fallback waits rather than guess.
 */
export function resolveGroceryDestination<T extends DestinationList>({
  lists,
  explicitId,
  stationId,
  defaultListId,
  defaultKnown = true,
  activity,
  activityKnown = true,
}: {
  lists: readonly T[];
  explicitId?: string | null;
  stationId?: string | null;
  defaultListId?: string | null;
  /** The household default is known (`preferencesKnown`). */
  defaultKnown?: boolean;
  activity?: Readonly<Record<string, number | null | undefined>>;
  /** Every Grocery list's activity is known. */
  activityKnown?: boolean;
}): DestinationChoice<T> {
  const groceries = eligibleGroceryLists(lists);
  const find = (id: string | null | undefined) => (id ? groceries.find((list) => list.id === id) ?? null : null);
  const explicit = find(explicitId);
  if (explicit) return { list: explicit, source: 'explicit', groceries, waiting: false };
  const station = find(stationId);
  if (station) return { list: station, source: 'station', groceries, waiting: false };
  if (groceries.length === 0) return { list: null, source: 'none', groceries, waiting: false };
  // The only Grocery list is the answer whatever the default says.
  if (groceries.length === 1) {
    const only = groceries[0];
    return { list: only, source: only.id === defaultListId ? 'default' : 'only', groceries, waiting: false };
  }
  if (!defaultKnown) return { list: null, source: 'none', groceries, waiting: true };
  const fallbackDefault = find(defaultListId);
  if (fallbackDefault) return { list: fallbackDefault, source: 'default', groceries, waiting: false };
  if (!activityKnown) return { list: null, source: 'none', groceries, waiting: true };
  const recent = mostRecent(groceries, activity);
  if (recent) return { list: recent, source: 'recent', groceries, waiting: false };
  return { list: groceries[0], source: 'first', groceries, waiting: false };
}

/**
 * The same order for a surface that may add to a list of any kind (the command
 * palette, the wall tablet's kitchen view): the Grocery destination above; with no
 * Grocery list at all, the list of any kind used most recently, else the first by
 * name. A list chosen explicitly wins whatever its kind. `groceries` stays the Grocery lists.
 */
export function resolveListDestination<T extends DestinationList>(options: Parameters<typeof resolveGroceryDestination<T>>[0]): DestinationChoice<T> {
  // A list named explicitly wins whatever its kind.
  const named = options.explicitId ? options.lists.find((list) => list.id === options.explicitId) : undefined;
  if (named) return { list: named, source: 'explicit', groceries: eligibleGroceryLists(options.lists), waiting: false };
  const grocery = resolveGroceryDestination(options);
  if (grocery.source !== 'none' || grocery.waiting) return grocery;
  const all = [...options.lists].sort(byName);
  if (all.length === 0) return grocery;
  if (all.length === 1) return { list: all[0], source: 'only', groceries: [], waiting: false };
  if (options.activityKnown === false) return { list: null, source: 'none', groceries: [], waiting: true };
  const recent = mostRecent(all, options.activity);
  if (recent) return { list: recent, source: 'recent', groceries: [], waiting: false };
  return { list: all[0], source: 'first', groceries: [], waiting: false };
}

/**
 * `resolveListDestination` for a surface without live list data (the command
 * palette): reads only what the order needs, in order: nothing when an explicit
 * list, the only list or the only Grocery list decides; then the household default;
 * then each candidate's latest use (the Grocery lists, or every list when there is
 * no Grocery list), so the palette and the wall tablet agree for the same household.
 */
export async function resolveListDestinationWith<T extends DestinationList>(
  lists: readonly T[],
  options: { explicitId?: string | null },
  read: {
    defaultListId: () => Promise<string | null>;
    activity: (listIds: string[]) => Promise<Record<string, number | null>>;
  },
): Promise<DestinationChoice<T>> {
  const first = resolveListDestination({ lists, ...options, defaultKnown: false, activityKnown: false });
  if (!first.waiting) return first;
  const groceries = eligibleGroceryLists(lists);
  const defaultListId = groceries.length > 1 ? await read.defaultListId() : null;
  const withDefault = resolveListDestination({ lists, ...options, defaultListId, activityKnown: false });
  if (!withDefault.waiting) return withDefault;
  const activity = await read.activity((groceries.length > 0 ? groceries : lists).map((list) => list.id));
  return resolveListDestination({ lists, ...options, defaultListId, activity });
}
