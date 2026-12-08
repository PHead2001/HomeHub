// The wall tablet's cart and item sheet (docs/modules/devices/README.md, "Shopping on the
// tablet"; audit 3 SH3-7, SH3-8). Pure, so what the cart shows and what an edit sends are
// unit-tested.

import { MAX_ITEM_QUANTITY, normalizeItemName } from '@/lib/shopping/items';
import { isAlreadyCredited } from '@/lib/shopping/trip-plan';
import type { KitchenItem } from './tablet-shopping';

/**
 * The three states of a purchase (owner, SH3-7): needed (on the list), purchased (in the cart,
 * waiting to be put away) and put away (recorded in the pantry). The cart shows the purchased
 * items; one already in the pantry (a Put away that kept it on the list, or an earlier trip
 * that credited this purchase) says so, and a put-away only clears it.
 */
export type CartState = 'waiting' | 'in_pantry';

export type CartRow = { item: KitchenItem; state: CartState };

/** The purchased items, by name, each with its state; `credited`: purchases an earlier trip put away. */
export function cartRows(items: readonly KitchenItem[], credited: ReadonlySet<string> = new Set()): CartRow[] {
  return items
    .filter((item) => item.status === 'purchased')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((item) => ({
      item,
      state: isAlreadyCredited(item) || (item.purchaseOpId !== undefined && credited.has(item.purchaseOpId)) ? 'in_pantry' : 'waiting',
    }));
}

export const CART_STATE_LABEL: Record<CartState, string> = {
  waiting: 'Not put away yet',
  in_pantry: 'In the pantry',
};

/** The item sheet's fields as it opened them (or as typed). */
export type ItemDraft = { name: string; quantity: number; category: string };

export const itemDraft = (item: Pick<KitchenItem, 'name' | 'quantity' | 'category'>): ItemDraft => ({
  name: item.name,
  quantity: Math.min(MAX_ITEM_QUANTITY, Math.max(1, Math.round(item.quantity))),
  category: item.category,
});

/** A quantity the stepper may show (1 to 999). */
export const stepQuantity = (quantity: number, by: number): number => Math.min(MAX_ITEM_QUANTITY, Math.max(1, quantity + by));

/**
 * What the item sheet sends (SH3-8): only the fields changed from the values it opened with,
 * so another person's change meanwhile to a field left alone is kept. A name is compared as it
 * is stored (`normalizeItemName`); an empty name is not a change. Empty: nothing to save.
 */
export function itemEditChanges(base: ItemDraft, draft: ItemDraft): Partial<ItemDraft> {
  const changes: Partial<ItemDraft> = {};
  const name = normalizeItemName(draft.name);
  if (name && name !== base.name) changes.name = name;
  if (draft.quantity !== base.quantity) changes.quantity = draft.quantity;
  if (draft.category.toLowerCase() !== base.category.toLowerCase()) changes.category = draft.category;
  return changes;
}
