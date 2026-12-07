/**
 * Barcode Library writes (BL-3, BL-4, BL-10). Pure builders, unit tested in
 * tests/unit/barcode-library.test.ts; the Firestore calls live in
 * src/components/barcode-library-client.tsx.
 *
 * - Add is create-only: it never replaces an existing product (the client checks
 *   in a transaction, and the rules refuse an update that writes `createdAt`).
 *   A new product records `createdByUid` (the writer).
 * - Edit is an update of only what changed (name, photo); it never writes
 *   `createdAt` or `createdByUid`.
 * - The photo is optional: a product can be just a barcode and a name.
 */
import { storedNutrition, type NutriScore } from './nutrition';
import { escapeRegExp } from '../regexp';
import type { PantryItemLocation } from '../types';

export type ProductPhoto = { imageUrl: string; imagePath?: string };

export type NewProductData = CardProductFields & {
  name: string;
  imageUrl: string;
  imagePath?: string;
  createdAt: string;
  createdByUid: string;
  /** BL-22, kept by an Undo restore. */
  allergens?: string[];
  nutriScore?: NutriScore;
  /** BL-23, kept by an Undo restore (the stored timestamp, as read). */
  scanCount?: number;
  lastScannedAt?: unknown;
};

/**
 * What the scan card adds to a product (SH3-22): the household's own brand, variant, package
 * text ("1 gal", "6 x 330 ml"), shopping aisle (`category`) and pantry shelf (`location`). The
 * card reads them back first (`buildProductCard`, src/lib/barcode/product-card.ts, through the
 * household lookup), so a
 * household's correction survives later lookups. Each is optional; the rules bound them
 * (`validBarcodeItemFields`).
 */
export type CardProductFields = { brand?: string; variant?: string; packageText?: string; category?: string; location?: PantryItemLocation };

export const CARD_TEXT_LIMITS = { brand: 80, variant: 80, packageText: 80, category: 100 } as const;
export const PRODUCT_LOCATIONS: readonly PantryItemLocation[] = ['Pantry', 'Fridge', 'Freezer'];
const CARD_TEXT_KEYS = Object.keys(CARD_TEXT_LIMITS) as Array<keyof typeof CARD_TEXT_LIMITS>;

const cardText = (value: string) => value.replace(/\s+/g, ' ').trim();

/**
 * The card fields of an input, strictly (the server's allow-list): absent, null or empty is
 * "not given"; a string is collapsed and trimmed and must fit its limit; a shelf must be
 * Pantry, Fridge or Freezer. Null when any field is out of shape.
 */
export function parseCardProductFields(input: Record<string, unknown> | null | undefined): CardProductFields | null {
  const fields: CardProductFields = {};
  for (const key of CARD_TEXT_KEYS) {
    const value = input?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return null;
    const text = cardText(value);
    if (text.length > CARD_TEXT_LIMITS[key]) return null;
    if (text) fields[key] = text;
  }
  const location = input?.location;
  if (location !== undefined && location !== null && location !== '') {
    if (!(PRODUCT_LOCATIONS as readonly unknown[]).includes(location)) return null;
    fields.location = location as PantryItemLocation;
  }
  return fields;
}

/** The card fields as stored, only those present and in shape (kept by an Undo restore). */
export function cardProductFields(data: Record<string, unknown> | null | undefined): CardProductFields {
  const fields: CardProductFields = {};
  for (const key of CARD_TEXT_KEYS) {
    const value = data?.[key];
    if (typeof value === 'string' && value && value.length <= CARD_TEXT_LIMITS[key]) fields[key] = value;
  }
  if ((PRODUCT_LOCATIONS as readonly unknown[]).includes(data?.location)) fields.location = data!.location as PantryItemLocation;
  return fields;
}

/** Library name limit (the rules allow 200; the form keeps 120). */
export const MAX_PRODUCT_NAME_LENGTH = 120;

export function productName(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_PRODUCT_NAME_LENGTH).trim();
}

/** The document a new product is created with. */
export function newProductData({ name, photo, uid, now }: { name: string; photo: ProductPhoto | null; uid: string; now: Date }): NewProductData {
  return {
    name: productName(name),
    imageUrl: photo?.imageUrl ?? '',
    ...(photo?.imagePath ? { imagePath: photo.imagePath } : {}),
    createdAt: now.toISOString(),
    createdByUid: uid,
  };
}


/**
 * Whether a create would accept this photo URL: the client's copy of
 * `validBarcodeImageUrl` in firestore.rules (a download URL of this household's
 * barcode-library folder in this project's Storage or the Storage emulator of a
 * demo- project, or an Open Food Facts image; empty means no photo). An update
 * that leaves an older URL unchanged is accepted; a create checks every field.
 */
export function photoUrlAcceptedOnCreate(householdId: string, url: string): boolean {
  if (url === '') return true;
  if (url.length > 2048) return false;
  const folder = `/o/households%2F${escapeRegExp(householdId)}%2Fbarcode-library%2F[^/?#]+([?].*)?$`;
  return new RegExp(`^https://firebasestorage[.]googleapis[.]com/v0/b/homehub-j91jb[.](appspot[.]com|firebasestorage[.]app)${folder}`).test(url)
    || new RegExp(`^http://(127[.]0[.]0[.]1|localhost):9199/v0/b/demo-[a-z0-9-]+[.]appspot[.]com${folder}`).test(url)
    || /^https:\/\/(images|static)[.]openfoodfacts[.](org|net)\/[^?#]*([?].*)?$/.test(url);
}

/** Whether a create would accept this `imagePath` (the household's barcode-library folder). */
export function photoPathAcceptedOnCreate(householdId: string, path: string): boolean {
  return path.length <= 512 && new RegExp(`^households/${escapeRegExp(householdId)}/barcode-library/[^/]+$`).test(path);
}

/** What happened to the photo of a restored product. */
export type RestoredPhoto = 'restored' | 'none' | 'gone' | 'not-accepted';

/** Product names on create: non-empty, at most 200 characters (firestore.rules). */
const MAX_STORED_NAME_LENGTH = 200;

/**
 * The document an Undo of a delete re-creates (only while the code is still
 * free), checked against the create contract because the restore is a create.
 * It keeps the name, photo and date; `createdByUid` is the restorer, because a
 * create must name its writer. The product always comes back; its photo does
 * not when the photo's delayed delete already ran (`photoGone`, `'gone'`) or when
 * a create would refuse it (`'not-accepted'`: an older URL that is only kept
 * on edits), so the caller can say the photo was not restored.
 */
export function restoredProductData(
  item: { name: string; imageUrl?: string; imagePath?: string; createdAt?: string; allergens?: string[]; nutriScore?: NutriScore; scanCount?: number; lastScannedAt?: unknown } & CardProductFields,
  { householdId, uid, now, photoGone = false }: { householdId: string; uid: string; now: Date; photoGone?: boolean },
): { data: NewProductData; photo: RestoredPhoto } {
  const createdAt = typeof item.createdAt === 'string' && item.createdAt && item.createdAt.length <= 40 ? item.createdAt : now.toISOString();
  const name = Array.from(item.name).slice(0, MAX_STORED_NAME_LENGTH).join('');
  const imageUrl = item.imageUrl ?? '';
  const photo: RestoredPhoto = !imageUrl ? 'none'
    : !photoUrlAcceptedOnCreate(householdId, imageUrl) ? 'not-accepted'
      : photoGone ? 'gone' : 'restored';
  const keepPath = photo === 'restored' && Boolean(item.imagePath) && photoPathAcceptedOnCreate(householdId, item.imagePath!);
  return {
    data: {
      name,
      imageUrl: photo === 'restored' ? imageUrl : '',
      ...(keepPath ? { imagePath: item.imagePath } : {}),
      createdAt,
      createdByUid: uid,
      ...nutritionFields(item),
      ...scanFields(item),
      ...cardProductFields(item),
    },
    photo,
  };
}

/**
 * The product a delete removed, read in the same transaction as the delete (not
 * the page's possibly older copy), so the Undo restores and the delayed photo
 * cleanup targets what was actually deleted. Null when the product was already
 * gone (nothing to undo).
 */
/** Allergens and Nutri-Score as stored, only when present (BL-22). */
function nutritionFields(data: { allergens?: unknown; nutriScore?: unknown }): { allergens?: string[]; nutriScore?: NutriScore } {
  const { allergens, nutriScore } = storedNutrition(data);
  return { ...(allergens.length > 0 ? { allergens } : {}), ...(nutriScore ? { nutriScore } : {}) };
}

/**
 * Scan counts as stored (BL-23): a whole count 0 to 1,000,000 and the last scan's
 * timestamp (anything with `toDate`, a Firestore Timestamp), only when present.
 */
function scanFields(data: { scanCount?: unknown; lastScannedAt?: unknown }): { scanCount?: number; lastScannedAt?: unknown } {
  const count = data.scanCount;
  const okCount = typeof count === 'number' && Number.isInteger(count) && count >= 0 && count <= 1_000_000;
  const at = data.lastScannedAt;
  const okAt = Boolean(at && typeof at === 'object' && typeof (at as { toDate?: unknown }).toDate === 'function');
  return { ...(okCount ? { scanCount: count } : {}), ...(okAt ? { lastScannedAt: at } : {}) };
}

export function capturedProduct(id: string, data: Record<string, unknown> | null | undefined): {
  id: string; name: string; imageUrl: string; imagePath?: string; createdAt?: string; allergens?: string[]; nutriScore?: NutriScore;
  scanCount?: number; lastScannedAt?: unknown;
} & CardProductFields | null {
  if (!data) return null;
  return {
    ...nutritionFields(data),
    ...scanFields(data),
    ...cardProductFields(data),
    id,
    name: typeof data.name === 'string' && data.name ? data.name : 'Saved product',
    imageUrl: typeof data.imageUrl === 'string' ? data.imageUrl : '',
    ...(typeof data.imagePath === 'string' && data.imagePath ? { imagePath: data.imagePath } : {}),
    ...(typeof data.createdAt === 'string' ? { createdAt: data.createdAt } : {}),
  };
}

export type PhotoChange = { kind: 'keep' } | { kind: 'remove' } | { kind: 'replace'; photo: ProductPhoto };

export type ProductEdit = {
  /** Fields to update (only changed ones). */
  set: { name?: string; imageUrl?: string; imagePath?: string };
  /** Whether `imagePath` must be removed (the photo was removed or replaced by one without a path). */
  removeImagePath: boolean;
  /** Whether anything changes at all. */
  changed: boolean;
};

/** The update for an edit: never `createdAt` or `createdByUid`. */
export function productEdit(
  existing: { name: string; imageUrl?: string; imagePath?: string },
  next: { name: string; photo: PhotoChange },
): ProductEdit {
  const set: ProductEdit['set'] = {};
  const name = productName(next.name);
  if (name && name !== existing.name) set.name = name;
  let removeImagePath = false;
  if (next.photo.kind === 'remove') {
    if (existing.imageUrl) set.imageUrl = '';
    removeImagePath = Boolean(existing.imagePath);
  } else if (next.photo.kind === 'replace') {
    set.imageUrl = next.photo.photo.imageUrl;
    if (next.photo.photo.imagePath) set.imagePath = next.photo.photo.imagePath;
    else removeImagePath = Boolean(existing.imagePath);
  }
  return { set, removeImagePath, changed: Object.keys(set).length > 0 || removeImagePath };
}

/**
 * The managed photo an edit leaves unused (to delete after the edit is saved),
 * or null. `managed` maps a stored image to its household Storage path.
 */
export function staleProductPhoto(
  existing: { imageUrl?: string; imagePath?: string },
  photo: PhotoChange,
  managed: (image: { imageUrl?: string; imagePath?: string }) => string | null,
): string | null {
  if (photo.kind === 'keep') return null;
  const previous = managed(existing);
  if (!previous) return null;
  if (photo.kind === 'replace' && managed(photo.photo) === previous) return null;
  return previous;
}

/**
 * Whether Save may run. A photo still being shrunk waits; a rejected photo (too
 * large, unreadable) blocks until the member removes it or picks a valid one, so
 * a product is never saved without, or with the old instead of, the photo shown.
 */
export function productSubmitBlock({ photoBusy, photoError }: { photoBusy: boolean; photoError: string | null }): 'busy' | 'photo-rejected' | null {
  if (photoBusy) return 'busy';
  if (photoError) return 'photo-rejected';
  return null;
}

/** Inline copy when Add finds the code already saved (BL-3). */
export function alreadySavedCopy(name: string): string {
  return `This barcode is already saved as ${name}. Edit it instead?`;
}

/** Reads `?add=<barcode>` (the "Save to library" link from a scan): 6 to 32 digits or null. */
export function barcodeToAdd(search: string): string | null {
  const value = new URLSearchParams(search).get('add')?.trim() ?? '';
  return /^\d{6,32}$/.test(value) ? value : null;
}

/** The library link a scan of an unknown code offers. */
export function saveToLibraryHref(barcode: string): string {
  return `/library?add=${encodeURIComponent(barcode)}`;
}
