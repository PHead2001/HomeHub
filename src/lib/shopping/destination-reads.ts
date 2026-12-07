'use client';

/**
 * The reads and the one write behind the shared destination resolver
 * (`./destination.ts`, SH3-15): the household default Grocery list, each Grocery
 * list's latest use (from its items, no extra stored field) and "Make this the
 * default". Surfaces without a live items listener (the recipe, the pantry, the
 * scan station, the command palette) read these once when they need a destination.
 */
import { collection, doc, limit, orderBy, query, serverTimestamp, setDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { getDocOfflineAware, getDocsOfflineAware } from '@/lib/firestore-offline';
import type { ShoppingList } from '@/lib/types';
import { groceryListChoice, type GroceryListChoice } from './pantry-batches';
import { eligibleGroceryLists, ITEM_ACTIVITY_FIELDS, itemActivityMillis, resolveGroceryDestination, resolveListDestinationWith, type DestinationChoice, type DestinationList } from './destination';

const preferencesDoc = (householdId: string) => doc(db, 'households', householdId, 'shopping-settings', 'preferences');

/** The household default Grocery list id (`defaultGroceryListId`), or null (none, or unreadable). */
export async function readDefaultGroceryListId(householdId: string): Promise<string | null> {
  try {
    const snapshot = await getDocOfflineAware(preferencesDoc(householdId));
    const value = snapshot.get('defaultGroceryListId');
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}

/**
 * Each list's latest use (ms; null: none known): the newest of each of
 * `ITEM_ACTIVITY_FIELDS` (added, ticked, edited, restored) among its items, one
 * single-field query of one document each, the same fields the live listeners use. A query that fails counts as nothing known for that field.
 */
export async function readListActivity(householdId: string, listIds: readonly string[]): Promise<Record<string, number | null>> {
  const entries = await Promise.all(listIds.map(async (listId) => {
    const items = collection(db, 'households', householdId, 'shopping-lists', listId, 'items');
    const latest = await Promise.all(ITEM_ACTIVITY_FIELDS.map(async (field) => {
      try {
        const snapshot = await getDocsOfflineAware(query(items, orderBy(field, 'desc'), limit(1)));
        const first = snapshot.docs[0];
        return first ? itemActivityMillis(first.data()) : null;
      } catch {
        return null;
      }
    }));
    const known = latest.filter((value): value is number => value !== null);
    return [listId, known.length > 0 ? Math.max(...known) : null] as const;
  }));
  return Object.fromEntries(entries);
}

/**
 * Where an addition from a surface without live list data goes: the household
 * default, then the Grocery list used most recently by anyone (`stationId`: the
 * scan station's own remembered choice comes first). Reads the activity only
 * when several Grocery lists and no default leave it to decide.
 */
export async function readGroceryDestination<T extends DestinationList>(
  householdId: string,
  lists: readonly T[],
  options: { explicitId?: string | null; stationId?: string | null } = {},
): Promise<DestinationChoice<T>> {
  const first = resolveGroceryDestination({ lists, ...options, activityKnown: false, defaultKnown: false });
  if (!first.waiting) return first;
  const defaultListId = await readDefaultGroceryListId(householdId);
  const withDefault = resolveGroceryDestination({ lists, ...options, defaultListId, activityKnown: false });
  if (!withDefault.waiting) return withDefault;
  const activity = await readListActivity(householdId, eligibleGroceryLists(lists).map((list) => list.id));
  return resolveGroceryDestination({ lists, ...options, defaultListId, activity });
}

/**
 * Where an addition that may go to a list of any kind goes (the command palette,
 * QA3-3): `resolveListDestination` with the reads it needs, including each list's
 * use when the household has no Grocery list.
 */
export function readListDestination<T extends DestinationList>(householdId: string, lists: readonly T[], options: { explicitId?: string | null } = {}): Promise<DestinationChoice<T>> {
  return resolveListDestinationWith(lists, options, {
    defaultListId: () => readDefaultGroceryListId(householdId),
    activity: (listIds) => readListActivity(householdId, listIds),
  });
}

/**
 * "Put on a shopping list" (pantry, recipe, product sheet): one Grocery list
 * directly, none creates "Groceries", several open the picker on the shared
 * destination (`readGroceryDestination`).
 */
export async function readGroceryListChoice<T extends ShoppingList>(householdId: string, lists: readonly T[]): Promise<GroceryListChoice<T>> {
  const destination = await readGroceryDestination(householdId, lists);
  return groceryListChoice(lists, destination.list?.id ?? null);
}

/**
 * Makes `listId` the household default Grocery list (`shopping.edit`; only this
 * field and the server time are written, the rules' allowlist). Queues offline.
 */
export function makeDefaultGroceryList(householdId: string, listId: string): Promise<void> {
  return setDoc(preferencesDoc(householdId), { defaultGroceryListId: listId, updatedAt: serverTimestamp() }, { merge: true });
}
