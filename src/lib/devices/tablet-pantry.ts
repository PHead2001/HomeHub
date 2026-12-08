// The pantry on a registered wall tablet (docs/modules/devices/README.md, "The pantry on the
// tablet"; audit 3 SH3-1, SH3-9, HP3-34; owner decision OD-1). Pure helpers for the Pantry view
// (src/components/devices/tablet-pantry.tsx): the products on each shelf, soonest expiry first,
// the summary counts, search and the per-tablet choice of cards or a compact list. The batches
// are read with the Pantry page's own reader and grouping (`readPantryBatch`,
// `groupPantryBatches`: one product is one name on one shelf, empty batches hidden), so the tablet
// and the phone agree on what is in stock.

import { daysUntilDay, groupPantryBatches, readPantryBatch, type PantryBatch, type PantryProduct } from '@/lib/shopping/pantry-batches';
import { PANTRY_LOCATIONS, expiryStateForDays, type ExpiryState } from '@/lib/shopping/pantry';
import type { PantryItemLocation } from '@/lib/types';

/** Shelves in the order the tablet shows them, left to right (the fridge first: it is what spoils). */
export const TABLET_SHELVES: readonly PantryItemLocation[] = ['Fridge', 'Freezer', 'Pantry'];

/** The products of the household's pantry documents (one name on one shelf), stock only. */
export function tabletPantryProducts(docs: ReadonlyArray<{ id: string } & Record<string, unknown>>, timeZone: string | null): PantryProduct[] {
  return groupPantryBatches(docs.map((doc) => readPantryBatch(doc.id, doc, timeZone)));
}

/** Days until a product's soonest expiry (null: no date) and its shelf state. */
export function productExpiry(product: Pick<PantryProduct, 'nextExpiry'>, today: string, timeZone: string | null): { days: number | null; state: ExpiryState } {
  const days = daysUntilDay(product.nextExpiry, today, timeZone);
  return { days, state: expiryStateForDays(days) };
}

/**
 * Running low: one package or less left of the product on that shelf (a batch that needs repair
 * adds no packages, so it is never "low" by itself). The tablet's own threshold (SH3-1 asks for
 * the count; nothing else in HomeHub defines one).
 */
export const isRunningLow = (product: Pick<PantryProduct, 'totalPackages' | 'batches'>): boolean =>
  product.totalPackages <= 1 && product.batches.some((batch) => !batch.needsRepair);

/** Use soon: expired, or expiring within three days (the shelves' amber glow, `expiryStateForDays`). */
export const isUseSoon = (product: Pick<PantryProduct, 'nextExpiry'>, today: string, timeZone: string | null): boolean => {
  const { state } = productExpiry(product, today, timeZone);
  return state === 'soon' || state === 'expired';
};

/** The summary counts at the top of the view: products in stock, to use soon, running low. */
export function pantrySummary(products: readonly PantryProduct[], today: string, timeZone: string | null): { inStock: number; useSoon: number; runningLow: number } {
  return {
    inStock: products.length,
    useSoon: products.filter((product) => isUseSoon(product, today, timeZone)).length,
    runningLow: products.filter(isRunningLow).length,
  };
}

export type PantryFilter = 'all' | 'soon' | 'low';

/** Soonest expiry first (undated last), then by name: what needs using is at the top of each shelf. */
export const compareForShelf = (a: PantryProduct, b: PantryProduct): number => {
  if (a.nextExpiry !== b.nextExpiry) {
    if (a.nextExpiry === null) return 1;
    if (b.nextExpiry === null) return -1;
    return a.nextExpiry < b.nextExpiry ? -1 : 1;
  }
  return a.name.localeCompare(b.name);
};

/** Search: every word typed appears in the product's name (case and accents ignored). */
export const matchesSearch = (name: string, query: string): boolean => {
  const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const words = fold(query).split(/\s+/).filter(Boolean);
  const target = fold(name);
  return words.every((word) => target.includes(word));
};

/** The products on each shelf after search and the summary filter, soonest expiry first. */
export function pantryShelves(
  products: readonly PantryProduct[],
  { today, timeZone, query = '', filter = 'all' }: { today: string; timeZone: string | null; query?: string; filter?: PantryFilter },
): Record<PantryItemLocation, PantryProduct[]> {
  const shelves = Object.fromEntries(PANTRY_LOCATIONS.map((location) => [location, [] as PantryProduct[]])) as Record<PantryItemLocation, PantryProduct[]>;
  for (const product of products) {
    if (query.trim() && !matchesSearch(product.name, query)) continue;
    if (filter === 'soon' && !isUseSoon(product, today, timeZone)) continue;
    if (filter === 'low' && !isRunningLow(product)) continue;
    shelves[product.location]?.push(product);
  }
  for (const location of PANTRY_LOCATIONS) shelves[location].sort(compareForShelf);
  return shelves;
}

/** The product a batch belongs to (an expiring chip, a link to one batch), with that batch, or null when it is gone or used up. */
export function pantryTargetOf(products: readonly PantryProduct[], batchId: string | null | undefined): { product: PantryProduct; batch: PantryBatch } | null {
  if (!batchId) return null;
  for (const product of products) {
    const batch = product.batches.find((entry) => entry.id === batchId);
    if (batch) return { product, batch };
  }
  return null;
}

/** The Correct form's text values (SH3-1). */
export type PantryEditDraft = { name: string; packages: string; expiry: string };

/** The form's starting values for one batch: the baseline every later comparison uses. */
export const pantryEditDraft = (name: string, batch: Pick<PantryBatch, 'packages' | 'expiryDate'>): PantryEditDraft => ({
  name,
  packages: String(batch.packages),
  expiry: batch.expiryDate ?? '',
});

/**
 * Only what the person changed in the form, compared with the values it opened with (never the
 * live batch): another member's change to a field left alone is kept, not overwritten with the
 * form's old value.
 */
export function pantryEditChanges(base: PantryEditDraft, draft: PantryEditDraft): { name?: string; packages?: number; expiryDate?: string | null } {
  const changes: { name?: string; packages?: number; expiryDate?: string | null } = {};
  if (draft.name.trim() !== base.name.trim()) changes.name = draft.name.trim();
  if (draft.packages.trim() !== base.packages.trim()) changes.packages = Number(draft.packages);
  if (draft.expiry !== base.expiry) changes.expiryDate = draft.expiry || null;
  return changes;
}

export const pantryEditChanged = (base: PantryEditDraft, draft: PantryEditDraft): boolean => Object.keys(pantryEditChanges(base, draft)).length > 0;

export type PantryLayout = 'cards' | 'list';

/** Large product cards for a small pantry, a compact list for a large one, until someone chooses on this tablet. */
export const CARDS_UP_TO = 30;
export const defaultPantryLayout = (count: number): PantryLayout => (count <= CARDS_UP_TO ? 'cards' : 'list');

export const PANTRY_LAYOUT_KEY = 'homehub.tablet.pantryLayout';

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** The layout chosen on this tablet, or null when nobody chose (then `defaultPantryLayout`). */
export const readPantryLayout = (storage: KeyValueStorage | null): PantryLayout | null => {
  try {
    const value = storage?.getItem(PANTRY_LAYOUT_KEY);
    return value === 'cards' || value === 'list' ? value : null;
  } catch {
    return null;
  }
};

export const rememberPantryLayout = (storage: KeyValueStorage | null, layout: PantryLayout): void => {
  try {
    storage?.setItem(PANTRY_LAYOUT_KEY, layout);
  } catch {
    // Storage blocked: the choice lasts for this visit.
  }
};
