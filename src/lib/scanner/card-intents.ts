/**
 * The scan card's server intents (SH3-22, SH3-23; docs/modules/barcode-library/README.md,
 * "Scan card operations"). Pure: the shapes a card tap sends and the immutable intent the
 * personal offline queue stores for it (src/lib/scanner/personal-queue.ts, kinds `card.pantry`
 * and `card.list`), one intent per tap, resent with the same opId. The server validates every
 * field again (src/lib/server/pantry-operations.ts `putInPantryAs`,
 * src/lib/server/shopping-item-operations.ts `addShoppingItemsAs`,
 * src/lib/server/library-operations.ts); these builders only keep the allow-listed fields and
 * drop what is not given. Unit tested in tests/unit/scanner-card-intents.test.ts.
 */

export type CardShelf = 'Pantry' | 'Fridge' | 'Freezer';

/**
 * "Remember this barcode" (on by default on the card): the product's fields besides its barcode
 * and name, which are the action's. Saved to the household library with the first action, so
 * the next scan of the code is instant; a product already saved is never overwritten.
 */
export type CardRemember = {
  imageUrl?: string;
  imagePath?: string;
  allergens?: string[];
  nutriScore?: string;
  brand?: string;
  variant?: string;
  packageText?: string;
  /** The shopping aisle. */
  category?: string;
  /** The pantry shelf. */
  location?: CardShelf;
  /**
   * SH3-23, wall tablet only: the tablet's own photo upload (`library.photo`) the product takes
   * in the action's transaction. Never a URL: the server binds it to the calling tablet and
   * refuses it from a personal client.
   */
  photoUpload?: string;
};

/** Put in pantry: the product, its shelf, an expiry (Fridge or Freezer only), how many packages and ONE package's size. */
export type CardPutInput = {
  barcode: string;
  name: string;
  location?: CardShelf;
  expiryDate?: string | null;
  /** How many packages go in (the count). */
  packages?: number;
  /** One package's size in a weight or volume unit (1 gallon: { amount: 128, unit: 'fl oz' }), never the total. */
  packageSize?: { amount: number; unit: string } | null;
  /** Without a size: what a package is (items, cans, bottles, pieces, slices). */
  unit?: string;
  /** The package as written when it was not understood ("100 cups"), kept on the batch; with `packageUnresolved`. */
  packageText?: string;
  packageUnresolved?: true;
  remember?: CardRemember | null;
};

/** Add to list: one product onto one list, with its aisle, quantity and barcode. */
export type CardListInput = {
  listId: string;
  name: string;
  /** How many to buy (a six-pack is 1; two six-packs are 2). */
  quantity: number;
  /** One container's size on the list item (`size` with `sizeUnit`), never the count. */
  size?: number;
  sizeUnit?: string;
  /** Containers in one package ("3 x 150 g": 3 of 150 g, up to 1,000), with a size only. */
  packCount?: number;
  /** Without a size: the package as written ("100 cups", "Pack of 5000"), never the quantity; with `packageUnresolved`. */
  packageText?: string;
  packageUnresolved?: true;
  /** No aisle on the card: the server saves a new item as pending for the caller's AI sort (phones only). */
  categorize?: 'later';
  barcode?: string;
  imageUrl?: string;
  aisle?: string;
  /** "Already on the list" choices, as a scan add (`mergeInto` an item, or `forceNew`). */
  mergeInto?: string;
  forceNew?: true;
  remember?: CardRemember | null;
};

/** A correction to a product saved in the library (`library.update`): only the fields given; null clears one. */
export type LibraryCorrection = {
  barcode: string;
  name?: string;
  brand?: string | null;
  variant?: string | null;
  packageText?: string | null;
  category?: string | null;
  location?: CardShelf | null;
  allergens?: string[];
  nutriScore?: string | null;
};

const REMEMBER_KEYS = ['imageUrl', 'imagePath', 'allergens', 'nutriScore', 'brand', 'variant', 'packageText', 'category', 'location', 'photoUpload'] as const;

/** The given (not undefined) fields of `value` among `keys`, copied. */
const pick = <T extends object>(value: T, keys: readonly (keyof T)[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const field = value[key];
    if (field !== undefined) out[key as string] = Array.isArray(field) ? [...field] : field && typeof field === 'object' ? { ...field } : field;
  }
  return out;
};

const rememberOf = (remember: CardRemember | null | undefined): Record<string, unknown> | undefined =>
  remember ? pick(remember, REMEMBER_KEYS) : undefined;

/** The queued intent of a card's Put in pantry (kind `card.pantry`, recorded by the server as `pantry.restock`). */
export function cardPantryIntent(card: CardPutInput): Record<string, unknown> {
  const remember = rememberOf(card.remember);
  return {
    ...pick(card, ['barcode', 'name', 'location', 'expiryDate', 'packages', 'packageSize', 'unit', 'packageText', 'packageUnresolved']),
    ...(remember ? { remember } : {}),
  };
}

/** The queued intent of a card's Add to list (kind `card.list`, recorded by the server as `shopping.add`): one entry. */
export function cardListIntent(card: CardListInput): Record<string, unknown> {
  const remember = rememberOf(card.remember);
  const entry = pick(card, ['name', 'quantity', 'size', 'sizeUnit', 'packCount', 'packageText', 'packageUnresolved', 'mergeInto', 'forceNew']);
  return {
    listId: card.listId,
    entries: [entry],
    ...(card.barcode !== undefined ? { barcode: card.barcode } : {}),
    ...(card.imageUrl !== undefined ? { imageUrl: card.imageUrl } : {}),
    ...(card.aisle !== undefined ? { selectedCategory: card.aisle } : {}),
    ...(card.categorize === 'later' ? { categorize: 'later' } : {}),
    ...(remember ? { remember } : {}),
  };
}

/** The queued intent of a library correction (kind `library.update`). */
export function libraryCorrectionIntent(correction: LibraryCorrection): Record<string, unknown> {
  return pick(correction, ['barcode', 'name', 'brand', 'variant', 'packageText', 'category', 'location', 'allergens', 'nutriScore']);
}
