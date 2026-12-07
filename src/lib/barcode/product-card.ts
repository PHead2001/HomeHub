/**
 * The scan card that fills itself in (SH3-22, BL3-3): what a product card shows before anyone
 * types, from the household's library product, an Open Food Facts answer, or nothing. Pure (no
 * Firebase, no network); the household's aisle names come in as a parameter. Unit tested in
 * tests/unit/barcode-product-card.test.ts.
 *
 * Rules (OD-3):
 * - The household's library product wins over Open Food Facts, field by field: a name (or any
 *   other field) the household saved or corrected is never replaced by a later lookup.
 * - The display name drops the package size, and the brand only when what is left still says what
 *   the product is ("Horizon Organic Whole Milk, 1 gal" shows "Whole Milk"; "Coca-Cola Zero Sugar"
 *   stays whole). The brand is also its own field and the name as the source gave it is `fullName`.
 * - The package (what one purchase holds) is kept apart from how many are bought: "1 gal" is one
 *   container of 128 fl oz; "6 x 330 ml" is one purchase of 6 containers of 330 ml; two of
 *   those are 12 containers (`pantryAmount`). A size is never read from a multipack's total.
 * - Nothing is invented: a field the sources do not give stays empty (null) and is listed in
 *   `unknown`; there is no expiry date at all.
 */
import type { PantryItemLocation, PantryItemUnit } from '@/lib/types';
import { matchListCategory } from '@/lib/shopping/local-categories';
import { pantryLocationForCategory } from '@/lib/shopping/pantry';
import { storedNutrition, type NutriScore } from './nutrition';

export type ProductCardSource = 'library' | 'openfoodfacts' | 'unknown';

export type CountUnit = 'items' | 'cans' | 'bottles' | 'pieces' | 'slices';

/** One container's size, in the units the existing amount dropdowns offer. */
export type PackageSize = { amount: number; unit: PantryItemUnit };

/** What one purchase holds. */
export type PackageInfo = {
  /** Containers in one purchase: 1 for "1 gal" or "500 g", 6 for "6 x 330 ml" or a six-pack. */
  count: number;
  /** One container's size, or null when the text names none ("6 cans"). */
  size: PackageSize | null;
  /** What a container is when the text says so ("6 cans" -> cans), else null. */
  containerUnit: CountUnit | null;
};

export type ProductCardField = 'name' | 'brand' | 'variant' | 'package' | 'aisle' | 'shelf' | 'photo' | 'allergens' | 'nutriScore';

export type ProductCardPrefill = {
  barcode: string;
  source: ProductCardSource;
  /** The name to show and save: brand and size stripped. Empty when unknown. */
  name: string;
  /** The name as the source gave it (variants and all), or null. */
  fullName: string | null;
  brand: string | null;
  /**
   * The product variant ("Zero Sugar", "2%") as the household saved it, or null. Never guessed from
   * Open Food Facts' name: there the variant stays in `name` and `fullName`.
   */
  variant: string | null;
  /** What one purchase holds, or null when unknown. */
  package: PackageInfo | null;
  /** The package text as given ("6 x 330 ml"), kept for the person to check, or null. */
  packageText: string | null;
  /** The shopping aisle in the household's own spelling, or null (unknown, or the household has no such aisle). */
  aisle: string | null;
  /** The pantry shelf, or null when nothing says where it goes. */
  shelf: PantryItemLocation | null;
  photo: string | null;
  /** Allergens as given; null when the sources say nothing (never "allergen free"). */
  allergens: string[] | null;
  nutriScore: NutriScore | null;
  /** Fields no source gave: the card leaves them empty and editable. */
  unknown: ProductCardField[];
};

/**
 * A saved library product: the name, photo, allergens and Nutri-Score, and the card fields the
 * scan card's "Remember" and corrections save (src/lib/server/library-operations.ts), so a
 * household correction of them wins too.
 */
export type CardLibraryProduct = {
  name?: unknown;
  imageUrl?: unknown;
  allergens?: unknown;
  nutriScore?: unknown;
  brand?: unknown;
  variant?: unknown;
  packageText?: unknown;
  category?: unknown;
  location?: unknown;
};

/** An Open Food Facts answer, as the lookup returns it (`LookupBarcodeOutput` fields). */
export type CardOpenFoodFacts = {
  productName?: unknown;
  /** Open Food Facts' generic name ("Cola", "Whole milk"), a hint for the display name. */
  genericName?: unknown;
  brands?: unknown;
  rawQuantity?: unknown;
  /** The lookup's parsed size, used only when there is no package text at all. */
  quantity?: unknown;
  unit?: unknown;
  categories?: unknown;
  imageUrl?: unknown;
  allergens?: unknown;
  nutriScore?: unknown;
};

const MAX_NAME = 160;
const MAX_CONTAINERS = 1000;

const text = (value: unknown, max = MAX_NAME): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

// --- Package size ---------------------------------------------------------------------------

type MeasuredUnit = { unit: PantryItemUnit; factor: number };

/** Measured units to the dropdown units. US gallons, quarts and pints become fluid ounces (exact). */
const MEASURED: Record<string, MeasuredUnit> = {
  g: { unit: 'g', factor: 1 }, gr: { unit: 'g', factor: 1 }, gram: { unit: 'g', factor: 1 }, grams: { unit: 'g', factor: 1 },
  kg: { unit: 'kg', factor: 1 }, kilo: { unit: 'kg', factor: 1 }, kilos: { unit: 'kg', factor: 1 }, kilogram: { unit: 'kg', factor: 1 }, kilograms: { unit: 'kg', factor: 1 },
  oz: { unit: 'oz', factor: 1 }, ounce: { unit: 'oz', factor: 1 }, ounces: { unit: 'oz', factor: 1 },
  lb: { unit: 'lbs', factor: 1 }, lbs: { unit: 'lbs', factor: 1 }, pound: { unit: 'lbs', factor: 1 }, pounds: { unit: 'lbs', factor: 1 },
  ml: { unit: 'ml', factor: 1 }, milliliter: { unit: 'ml', factor: 1 }, milliliters: { unit: 'ml', factor: 1 }, millilitre: { unit: 'ml', factor: 1 }, millilitres: { unit: 'ml', factor: 1 },
  cl: { unit: 'ml', factor: 10 }, dl: { unit: 'ml', factor: 100 },
  l: { unit: 'L', factor: 1 }, lt: { unit: 'L', factor: 1 }, ltr: { unit: 'L', factor: 1 }, liter: { unit: 'L', factor: 1 }, liters: { unit: 'L', factor: 1 }, litre: { unit: 'L', factor: 1 }, litres: { unit: 'L', factor: 1 },
  'fl oz': { unit: 'fl oz', factor: 1 }, 'fluid ounce': { unit: 'fl oz', factor: 1 }, 'fluid ounces': { unit: 'fl oz', factor: 1 },
  gal: { unit: 'fl oz', factor: 128 }, gallon: { unit: 'fl oz', factor: 128 }, gallons: { unit: 'fl oz', factor: 128 },
  qt: { unit: 'fl oz', factor: 32 }, quart: { unit: 'fl oz', factor: 32 }, quarts: { unit: 'fl oz', factor: 32 },
  pt: { unit: 'fl oz', factor: 16 }, pint: { unit: 'fl oz', factor: 16 }, pints: { unit: 'fl oz', factor: 16 },
};

const COUNTED: Record<string, CountUnit> = {
  can: 'cans', cans: 'cans', tin: 'cans', tins: 'cans',
  bottle: 'bottles', bottles: 'bottles',
  piece: 'pieces', pieces: 'pieces', pc: 'pieces', pcs: 'pieces',
  slice: 'slices', slices: 'slices',
  item: 'items', items: 'items', egg: 'items', eggs: 'items', ct: 'items', count: 'items', unit: 'items', units: 'items',
};

// Longest first, so "fl oz" wins over "oz" and "liters" over "l".
const alternation = (keys: string[]) => keys.sort((a, b) => b.length - a.length).map((key) => key.replace(/ /g, '\\s+')).join('|');
const MEASURED_UNITS = alternation(Object.keys(MEASURED));
/** Containers that say nothing about the count or the dropdown unit ("2 lb bag" is one bag of 2 lbs). */
const CONTAINER_WORDS = 'bags?|box(?:es)?|jars?|cartons?|tubs?|pouch(?:es)?|packages?|packets?|sacks?|containers?|jugs?|loaf|loaves|block|tray';
const COUNTED_UNITS = alternation(Object.keys(COUNTED));
const NUM = '(\\d+(?:\\.\\d+)?)';
const INT = '(\\d{1,4})';
const MEASURE = `${NUM}\\s*(${MEASURED_UNITS})`;
const MEASURE_RE = new RegExp(`^${MEASURE}$`);

const round = (value: number) => Math.round(value * 1000) / 1000;

const measured = (amount: string, unitText: string): PackageSize | null => {
  const unit = MEASURED[unitText.replace(/\s+/g, ' ')];
  const value = Number(amount);
  if (!unit || !Number.isFinite(value) || value <= 0) return null;
  return { amount: round(value * unit.factor), unit: unit.unit };
};

const containers = (value: string | number): number | null => {
  const count = Number(value);
  return Number.isInteger(count) && count >= 1 && count <= MAX_CONTAINERS ? count : null;
};

const pack = (count: number | null, size: PackageSize | null, containerUnit: CountUnit | null = null): PackageInfo | null =>
  count === null || (!size && !containerUnit) ? null : { count, size, containerUnit };

/** Lower case, "×" and "*" as "x", decimal commas as points, "fl. oz" as "fl oz", the EU "e" mark and "approx." dropped. */
const normalisePackageText = (value: string): string => value
  .toLowerCase()
  .replace(/[×✕*]/g, ' x ')
  .replace(/(\d),(\d)/g, '$1.$2')
  .replace(/\bfl\.?\s*oz\.?/g, 'fl oz')
  .replace(/\b(approx\.?|approximately|about|ca\.|net\s*(wt|weight|vol)?\.?:?)\s*/g, ' ')
  .replace(/℮/g, ' ')
  .replace(/(\d)\s*e$|\s+e$/, (match, digit) => digit ?? '')
  .replace(/\s+/g, ' ')
  .trim();

const parseCore = (value: string): PackageInfo | null => {
  const s = value.replace(/[.,;]+$/, '').trim();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  // "500 g", "1 gal"
  if ((m = s.match(MEASURE_RE))) return pack(1, measured(m[1], m[2]));
  // "2 x 6 x 330 ml": two six-packs in one purchase, 12 containers
  if ((m = s.match(new RegExp(`^${INT}\\s*x\\s*${INT}\\s*x\\s*${MEASURE}$`)))) {
    const a = containers(m[1]);
    const b = containers(m[2]);
    return pack(a !== null && b !== null ? containers(a * b) : null, measured(m[3], m[4]));
  }
  // "6 x 330 ml", "6 cans x 330 ml", "12 bottles of 500 ml", "6 cans, 12 fl oz each"
  if ((m = s.match(new RegExp(`^${INT}\\s*(?:(${COUNTED_UNITS})\\s*)?(?:x|of|à|@|,)\\s*${MEASURE}(?:\\s*each)?$`)))) {
    return pack(containers(m[1]), measured(m[3], m[4]), m[2] ? COUNTED[m[2].replace(/\s+/g, ' ')] : null);
  }
  // "6 x 33cl" covered above; "330 ml x 6"
  if ((m = s.match(new RegExp(`^${MEASURE}\\s*x\\s*${INT}$`)))) return pack(containers(m[3]), measured(m[1], m[2]));
  // "12 eggs", "6 cans"
  if ((m = s.match(new RegExp(`^${INT}\\s*(${COUNTED_UNITS})$`)))) return pack(containers(m[1]), null, COUNTED[m[2].replace(/\s+/g, ' ')]);
  // "330 ml can", "12 fl oz cans", "2 l bottle"
  if ((m = s.match(new RegExp(`^${MEASURE}\\s*(${COUNTED_UNITS})$`)))) return pack(1, measured(m[1], m[2]), COUNTED[m[3].replace(/\s+/g, ' ')]);
  // "2 lb bag", "1 kg box": one container with its weight
  if ((m = s.match(new RegExp(`^${MEASURE}\\s*(?:${CONTAINER_WORDS})$`)))) return pack(1, measured(m[1], m[2]));
  return null;
};

const PACK_PHRASE = /(?:\b(\d{1,4})\s*-?\s*(?:pack|pk|packs|count pack)\b|\bpack\s+of\s+(\d{1,4})\b)/;

/**
 * What one purchase holds, from Open Food Facts' package text, or null when the text is missing
 * or not understood (never guessed). See the module comment for the rules.
 */
export function parsePackageText(raw: unknown): PackageInfo | null {
  if (typeof raw !== 'string') return null;
  // "1,000 g" (US) and "1.000 ml" (EU) are a thousand; "1,5 l" is one and a half. A separator
  // before exactly three digits is ambiguous, so the text is not understood rather than read as 1.
  if (/\d[.,]\d{3}(?!\d)/.test(raw)) return null;
  const full = normalisePackageText(raw.slice(0, 120));
  if (!full) return null;
  // A bracketed alternative ("1 gal (3.78 l)", "4 x 125 g (500 g)", "450 g (3 x 150 g)"): each part is
  // read, and a multipack's individual size always wins over its total. When any part speaks of a
  // multipack but no part gives the size of one container, the package is unknown: a total is never
  // taken as one container's size ("3 pots of 150 grams each (450 g)").
  const outside = full.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const inside = [...full.matchAll(/\(([^)]*)\)/g)].map((match) => match[1].trim());
  const parsed = [outside, ...inside].map((candidate) => (candidate ? parseCandidate(candidate) : null));
  const multipack = parsed.find((info) => info && info.count > 1);
  if (multipack) return multipack;
  if ([outside, ...inside].some((candidate) => MULTIPACK_CONTEXT.test(candidate))) return null;
  return parsed.find((info) => info) ?? null;
}

/** Words that say a package holds several containers, even when the text is not understood. */
const MULTIPACK_CONTEXT = /\d\s*x\s*\d|\beach\b|\bper\b|multi-?pack|\bpacks?\b|\bpk\b|\b(?:[2-9]|\d{2,})\s+(?:pots?|cups?|cans?|tins?|bottles?|bars?|pieces?|pcs|sachets?|packets?|tubs?|pouch(?:es)?|units?|items?|rolls?|eggs?|slices?|portions?|servings?|bags?|boxes|jars?|cartons?|sticks?|biscuits?|cookies?)\b/;

/** One part of the package text (no brackets). */
function parseCandidate(candidate: string): PackageInfo | null {
  const direct = parseCore(candidate);
  if (direct) return direct;
  // "12 fl oz cans, 6 pack", "6-pack 330 ml", "pack of 4 x 125 g" (the pack count times what the rest holds).
  const phrase = candidate.match(PACK_PHRASE);
  if (phrase) {
    const packs = containers(phrase[1] ?? phrase[2]);
    const rest = candidate.replace(PACK_PHRASE, ' ').replace(/^[\s,x-]+|[\s,x-]+$/g, '').replace(/\s+/g, ' ').trim();
    const inner = rest ? parseCore(rest) : null;
    if (packs !== null && rest === '') return { count: packs, size: null, containerUnit: null };
    if (packs !== null && inner) {
      const count = containers(packs * inner.count);
      if (count !== null) return { count, size: inner.size, containerUnit: inner.containerUnit };
    }
  }
  return null;
}

/**
 * The pantry amount for `purchased` purchases (the shopping quantity): packages = containers per
 * purchase times purchases, with one container's size. One gallon of milk: 1 package of 128 fl oz;
 * two six-packs of 330 ml: 12 packages of 330 ml; a 6-can pack without a size: 6 cans.
 */
export function pantryAmount(info: PackageInfo, purchased = 1): { packages: number; packageSize: number | null; unit: PantryItemUnit } | null {
  const bought = containers(purchased);
  if (bought === null) return null;
  const packages = info.count * bought;
  if (info.size) return { packages, packageSize: info.size.amount, unit: info.size.unit };
  return { packages, packageSize: null, unit: info.containerUnit ?? 'items' };
}

// --- Name -------------------------------------------------------------------------------------

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SEPARATORS = '[\\s,\\-–—|:/·]';
const SIZE_IN_NAME = new RegExp(
  `\\(?\\b(?:\\d{1,4}\\s*[x×*]\\s*){0,2}\\d+(?:[.,]\\d+)?\\s*(?:${MEASURED_UNITS}|fl\\.?\\s*oz)\\b\\.?\\)?|\\b\\d{1,4}\\s*-?\\s*(?:pack|pk|ct|count)\\b|\\bpack\\s+of\\s+\\d{1,4}\\b`,
  'gi',
);

const tidy = (value: string) => value
  .replace(/\(\s*\)/g, ' ')
  .replace(/\s+/g, ' ')
  .replace(new RegExp(`^${SEPARATORS}+|${SEPARATORS}+$`, 'g'), '')
  .trim();

/** The first listed brand ("Horizon Organic, Danone" -> "Horizon Organic"), or null. */
export function primaryBrand(brands: unknown): string | null {
  const first = text(brands).split(',').map((part) => part.trim()).find(Boolean);
  return first ? first.slice(0, 80) : null;
}

/** Hints that say what a product is: Open Food Facts' category tags and generic name. */
export type NameHints = { categories?: unknown; genericName?: unknown };

const singularWord = (word: string) => {
  if (word.length <= 3) return word;
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.endsWith('oes')) return word.slice(0, -2);
  if (/(ch|sh|ss|x)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
};
const wordsOf = (value: string): string[] =>
  value.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).map(singularWord);

/**
 * Words that never say what a product is on their own: variants, claims and flavour notes
 * ("Zero Sugar", "Original", "Light", "Organic"). A name left with only these keeps its brand.
 */
const DESCRIPTORS = new Set([
  'zero', 'sugar', 'free', 'no', 'diet', 'light', 'lite', 'original', 'classic', 'regular', 'organic', 'natural',
  'whole', 'reduced', 'low', 'fat', 'skim', 'semi', 'full', 'extra', 'max', 'plus', 'mini', 'big', 'family', 'size',
  'fresh', 'plain', 'unsweetened', 'sweetened', 'salted', 'unsalted', 'new', 'edition', 'flavour', 'flavor', 'flavored',
  'flavoured', 'taste', 'style', 'cherry', 'vanilla', 'lemon', 'lime', 'orange', 'strawberry', 'chocolate', 'caffeine',
  'decaf', 'premium', 'gold', 'red', 'blue', 'green', 'black', 'white', 'the', 'and', 'with', 'of', 'a', 'n',
]);

/** Category-tag words that are too broad to name a product ("en:plant-based-foods-and-beverages"). */
const BROAD_TAG_WORDS = new Set(['food', 'product', 'based', 'and', 'plant', 'preparation', 'meal', 'non', 'other', 'their', 'of', 'en']);

/** Common product nouns, used with the hints (a name with none of these and no hint keeps its brand). */
const PRODUCT_NOUNS = new Set([
  'milk', 'cheese', 'yogurt', 'yoghurt', 'butter', 'cream', 'egg', 'kefir', 'juice', 'water', 'soda', 'cola', 'tea', 'coffee',
  'beer', 'wine', 'lemonade', 'drink', 'bread', 'bagel', 'tortilla', 'bun', 'roll', 'cereal', 'oat', 'oatmeal', 'granola',
  'pasta', 'spaghetti', 'penne', 'noodle', 'rice', 'flour', 'oil', 'vinegar', 'sauce', 'ketchup', 'mustard', 'mayonnaise',
  'mayo', 'soup', 'broth', 'stock', 'bean', 'lentil', 'tuna', 'salmon', 'chicken', 'beef', 'pork', 'bacon', 'ham', 'sausage',
  'turkey', 'pizza', 'chip', 'crisp', 'cracker', 'cookie', 'biscuit', 'bar', 'candy', 'popcorn', 'pretzel', 'nut', 'peanut',
  'almond', 'spread', 'jam', 'honey', 'syrup', 'ice', 'dessert', 'pudding', 'cake', 'muffin', 'waffle', 'pancake', 'mix',
  'snack', 'seasoning', 'spice', 'salt', 'pepper', 'dressing', 'salsa', 'hummus', 'tofu', 'fruit', 'vegetable', 'apple',
  'banana', 'tomato', 'potato', 'peach', 'pear', 'corn', 'pea', 'soap', 'detergent', 'shampoo', 'toothpaste', 'tissue',
  'towel', 'paper', 'mac', 'macaroni', 'lasagna', 'burrito', 'dumpling', 'sandwich', 'wrap', 'creamer',
]);

/** Whether the words left after stripping the brand still say what the product is. */
const identifiesProduct = (remainder: string, hints: NameHints): boolean => {
  const known = new Set(PRODUCT_NOUNS);
  const tags = Array.isArray(hints.categories) ? hints.categories : [];
  for (const tag of tags) {
    if (typeof tag !== 'string' || !/^en:/i.test(tag.trim())) continue;
    for (const word of wordsOf(tag.trim().slice(3).replace(/-/g, ' '))) if (!BROAD_TAG_WORDS.has(word)) known.add(word);
  }
  for (const word of wordsOf(text(hints.genericName))) known.add(word);
  return wordsOf(remainder).some((word) => known.has(word) && !DESCRIPTORS.has(word));
};

/**
 * The display name: the product name without its package size ("1 gal", "6 x 330 ml", "12-pack")
 * and, only when what is left still says what the product is, without its brand ("Horizon Organic
 * Whole Milk" shows "Whole Milk"). A remainder of only variant or claim words ("Zero Sugar",
 * "Original") keeps the brand ("Coca-Cola Zero Sugar"); so does a name that is only its brand.
 * "Says what it is" means a word of the product's Open Food Facts categories or generic name, or a
 * common product noun, that is not a variant word. When unsure, the full name (without its size) stays.
 */
export function displayName(name: unknown, brands?: unknown, packageText?: unknown, hints: NameHints = {}): string {
  const original = text(name);
  if (!original) return '';
  let withoutSize = original;
  const pkg = text(packageText, 120);
  if (pkg) withoutSize = withoutSize.replace(new RegExp(escapeRe(pkg), 'gi'), ' ');
  withoutSize = tidy(withoutSize.replace(SIZE_IN_NAME, ' '));
  if (!/\p{L}/u.test(withoutSize)) withoutSize = original;
  let withoutBrand = withoutSize;
  for (const brand of text(brands).split(',').map((part) => part.trim()).filter((part) => part.length > 1)) {
    const b = escapeRe(brand);
    withoutBrand = tidy(withoutBrand
      .replace(new RegExp(`^${b}(?:'s)?(?=${SEPARATORS}|$)`, 'i'), ' ')
      .replace(new RegExp(`(?<=${SEPARATORS}|^)(?:by\\s+)?${b}$`, 'i'), ' '));
  }
  if (withoutBrand === withoutSize) return withoutSize;
  return /\p{L}/u.test(withoutBrand) && identifiesProduct(withoutBrand, hints) ? withoutBrand : withoutSize;
}

// --- Aisle and shelf ----------------------------------------------------------------------------

/**
 * Open Food Facts category tags to the default shopping aisles, strongest signal first: frozen
 * beats everything (frozen pizza), tinned food is Pantry (tinned tuna is not Meat), then Dairy,
 * Meat, Bakery, Produce, Drinks, Snacks and Pantry. Exact tags only: broad tags such as
 * "en:plant-based-foods-and-beverages" say nothing about the aisle.
 */
const AISLE_TAGS: Array<[string, readonly string[]]> = [
  ['Frozen', ['en:frozen-foods', 'en:frozen-desserts', 'en:ice-creams', 'en:ice-creams-and-sorbets', 'en:frozen-vegetables', 'en:frozen-fruits', 'en:frozen-pizzas', 'en:frozen-meals']],
  ['Pantry', ['en:canned-foods', 'en:canned-fishes', 'en:canned-vegetables', 'en:canned-fruits', 'en:canned-meats', 'en:canned-meals']],
  ['Dairy', ['en:dairies', 'en:milks', 'en:cheeses', 'en:yogurts', 'en:butters', 'en:creams', 'en:fermented-milk-products', 'en:eggs', 'en:dairy-desserts']],
  ['Meat', ['en:meats', 'en:meats-and-their-products', 'en:poultries', 'en:fishes', 'en:seafood', 'en:fish-and-seafood', 'en:prepared-meats', 'en:sausages', 'en:hams']],
  ['Bakery', ['en:breads', 'en:sliced-breads', 'en:pastries', 'en:viennoiseries', 'en:bakery-products', 'en:tortillas']],
  ['Produce', ['en:fruits', 'en:vegetables', 'en:fresh-fruits', 'en:fresh-vegetables', 'en:salads', 'en:fresh-herbs']],
  ['Drinks', ['en:beverages', 'en:waters', 'en:sodas', 'en:juices', 'en:fruit-juices', 'en:alcoholic-beverages', 'en:beers', 'en:wines', 'en:coffees', 'en:teas', 'en:carbonated-drinks']],
  ['Snacks', ['en:snacks', 'en:salty-snacks', 'en:sweet-snacks', 'en:chips-and-fries', 'en:crisps', 'en:biscuits', 'en:chocolates', 'en:candies', 'en:confectioneries', 'en:nuts', 'en:popcorn']],
  ['Pantry', ['en:cereals-and-potatoes', 'en:pastas', 'en:rices', 'en:breakfast-cereals', 'en:condiments', 'en:sauces', 'en:spreads', 'en:legumes', 'en:flours', 'en:sugars', 'en:oils', 'en:vinegars', 'en:spices', 'en:soups', 'en:honeys', 'en:jams', 'en:groceries']],
];

/** Tags that put a product in the fridge whatever its aisle. */
const FRIDGE_TAGS = new Set(['en:fresh-foods', 'en:chilled-foods', 'en:refrigerated-foods', 'en:fresh-meats', 'en:fresh-fishes']);

const tagsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.trim().toLowerCase()).filter(Boolean) : [];

/** The default aisle ("Dairy") for Open Food Facts category tags, or null when none says. */
export function defaultAisleForTags(tags: unknown): string | null {
  const present = new Set(tagsOf(tags));
  for (const [aisle, wanted] of AISLE_TAGS) if (wanted.some((tag) => present.has(tag))) return aisle;
  return null;
}

/**
 * The pantry shelf: Freezer for frozen food, Fridge for dairy, meat and fresh food (the pantry's
 * own rule, `pantryLocationForCategory`), else Pantry. Null when there are no category tags at all.
 */
export function shelfForTags(tags: unknown, name?: string | null): PantryItemLocation | null {
  const list = tagsOf(tags);
  if (list.length === 0) return null;
  const aisle = defaultAisleForTags(list);
  if (aisle === 'Frozen') return 'Freezer';
  if (aisle !== 'Pantry' && list.some((tag) => FRIDGE_TAGS.has(tag))) return 'Fridge';
  return pantryLocationForCategory(aisle, name);
}

const LOCATIONS: readonly PantryItemLocation[] = ['Pantry', 'Fridge', 'Freezer'];

// --- The card -------------------------------------------------------------------------------

const firstText = (...values: unknown[]): string => values.map((value) => text(value)).find(Boolean) ?? '';

/** The first non-empty URL, whole: a Storage download URL with its path and token is longer than a name. */
const MAX_URL = 2048;
const firstUrl = (...values: unknown[]): string | null =>
  values.map((value) => (typeof value === 'string' ? value.trim() : '')).find((value) => value && value.length <= MAX_URL) ?? null;

/**
 * The card's prefill for one barcode. `library`: the household's saved product (its fields win);
 * `openFoodFacts`: a lookup that found the product (`source: 'open_food_facts'`); either may be
 * absent. `householdAisles`: the shopping list's own category names (an aisle the household does
 * not have is left empty, never added).
 */
export function buildProductCard(input: {
  barcode: string;
  library?: CardLibraryProduct | null;
  openFoodFacts?: CardOpenFoodFacts | null;
  householdAisles?: readonly string[];
}): ProductCardPrefill {
  const library = input.library && text(input.library.name) ? input.library : null;
  const off = input.openFoodFacts && text(input.openFoodFacts.productName) ? input.openFoodFacts : null;
  const aisles = input.householdAisles ?? [];

  const offPackageText = text(off?.rawQuantity, 80);
  const libraryPackageText = text(library?.packageText, 80);
  const brand = primaryBrand(library?.brand) ?? primaryBrand(off?.brands);
  const fullName = firstText(library?.name, off?.productName) || null;
  // The household's name is shown as saved; Open Food Facts' name is simplified.
  const name = library ? text(library.name) : displayName(off?.productName, off?.brands, offPackageText, { categories: off?.categories, genericName: off?.genericName });

  let pkg: PackageInfo | null = null;
  let packageText: string | null = null;
  if (libraryPackageText) {
    pkg = parsePackageText(libraryPackageText);
    packageText = libraryPackageText;
  } else if (offPackageText) {
    // Text present but not understood stays unknown: the normalised total of a multipack is never its size.
    pkg = parsePackageText(offPackageText);
    packageText = offPackageText;
  } else if (off && typeof off.quantity === 'number' && typeof off.unit === 'string') {
    const size = parsePackageText(`${off.quantity} ${off.unit}`);
    pkg = size && size.count === 1 ? size : null;
  }

  const savedAisle = matchListCategory(text(library?.category), aisles) ?? null;
  const defaultAisle = defaultAisleForTags(off?.categories);
  const aisle = savedAisle ?? (defaultAisle ? matchListCategory(defaultAisle, aisles) ?? null : null);

  const savedShelf = LOCATIONS.find((location) => location === library?.location) ?? null;
  const shelf = savedShelf ?? shelfForTags(off?.categories, name || fullName);

  const photo = firstUrl(library?.imageUrl, off?.imageUrl);
  const saved = storedNutrition(library ?? {});
  const found = storedNutrition(off ?? {});
  const allergens = saved.allergens.length > 0 ? saved.allergens : found.allergens.length > 0 ? found.allergens : null;
  const nutriScore = saved.nutriScore ?? found.nutriScore ?? null;

  const card: Omit<ProductCardPrefill, 'unknown'> = {
    barcode: input.barcode,
    source: library ? 'library' : off ? 'openfoodfacts' : 'unknown',
    name,
    fullName,
    brand,
    variant: text(library?.variant, 80) || null,
    package: pkg,
    packageText,
    aisle,
    shelf,
    photo,
    allergens,
    nutriScore,
  };
  const unknown: ProductCardField[] = [];
  if (!card.name) unknown.push('name');
  if (!card.brand) unknown.push('brand');
  if (!card.variant) unknown.push('variant');
  if (!card.package) unknown.push('package');
  if (!card.aisle) unknown.push('aisle');
  if (!card.shelf) unknown.push('shelf');
  if (!card.photo) unknown.push('photo');
  if (!card.allergens) unknown.push('allergens');
  if (!card.nutriScore) unknown.push('nutriScore');
  return { ...card, unknown };
}
