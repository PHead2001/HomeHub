/**
 * Scan into quick add (QA-24): a scanned product becomes the same shopping
 * suggestion a typed name would, shown in the preview before anything is saved.
 * Pure.
 */
import { defaultList, type QuickAddList, type ShoppingIntent } from './quick-add';
import { normalizeItemName } from '../shopping/items';
import { lookupErrorMiss, lookupMiss, lookupMissCopy, type LookupSummary } from '../barcode/lookup-outcome';

/**
 * The preview for a scanned product's name, on the shared destination (`destinationId`,
 * QA3-3) while it exists, else the first Grocery list, else the first list; null
 * without a name or a list.
 */
export function scannedShoppingIntent(productName: string | null | undefined, lists: readonly QuickAddList[], destinationId?: string | null): ShoppingIntent | null {
  const name = normalizeItemName(productName ?? '');
  const list = defaultList(lists, destinationId);
  if (!name || !list) return null;
  return { kind: 'shopping', items: [{ name, quantity: 1 }], list, explicit: true };
}

const FALLBACK = 'type its name instead';

/**
 * What a palette scan leads to: the shopping preview, or the line the palette shows
 * instead. A lookup that could not answer (outage, timeout, rate limit) says so and
 * never claims the product is unknown, as Shopping and Pantry scans do.
 */
export function scanLookupOutcome(result: LookupSummary, lists: readonly QuickAddList[], destinationId?: string | null): { intent: ShoppingIntent } | { message: string } {
  const miss = lookupMiss(result);
  if (miss) return { message: lookupMissCopy(miss, FALLBACK, false).description };
  const intent = scannedShoppingIntent(result.productName, lists, destinationId);
  return intent ? { intent } : { message: 'There is no shopping list to add it to yet.' };
}

/** The line for a lookup that threw: capacity and connection problems read as "unavailable"; null keeps the error's own copy. */
export function scanLookupErrorMessage(error: unknown, offline: boolean): string | null {
  const miss = lookupErrorMiss(error, offline);
  return miss ? lookupMissCopy(miss, FALLBACK, false).description : null;
}
