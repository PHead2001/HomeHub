/**
 * Product names as one comparable form (SH3-4). Pure: no Firebase, no React and
 * no imports from the Shopping module, so the shopping save path, the server,
 * the command palette and the pantry can all share it. Unit tested in
 * tests/unit/product-matching.test.ts.
 *
 * Two keys exist on purpose:
 * - `itemNameKey` is the stored `nameKey` (case and whitespace only). It is
 *   persisted on shopping items and pantry batches and compared by the late
 *   category check, so its output must never change.
 * - `productName(...).key` is the wider matching form: accents, punctuation,
 *   plurals, sizes ("1 gallon", "(dozen)") and packaging words ("pack", "bag")
 *   are folded away, but every qualifier that names a variant ("whole",
 *   "skim", "almond", "lactose free") stays, so "Whole milk" never equals "milk".
 */

/** Case- and whitespace-insensitive key used to merge duplicates ("milk" == " Milk "). Stored as `nameKey`. */
export function itemNameKey(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

export type SizeDimension = 'weight' | 'volume' | 'count';

/** A package size read from a name or stored with a product: `amount` in the dimension's base unit (g, ml, items). */
export type ProductSize = { amount: number; dimension: SizeDimension; unit: string; label: string };

/** Units and how many base units (g, ml or items) one of them holds. */
const UNITS: ReadonlyArray<{ names: readonly string[]; unit: string; dimension: SizeDimension; factor: number }> = [
  { names: ['g', 'gr', 'gram', 'grams'], unit: 'g', dimension: 'weight', factor: 1 },
  { names: ['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms'], unit: 'kg', dimension: 'weight', factor: 1000 },
  { names: ['oz', 'ounce', 'ounces'], unit: 'oz', dimension: 'weight', factor: 28.349523125 },
  { names: ['lb', 'lbs', 'pound', 'pounds'], unit: 'lb', dimension: 'weight', factor: 453.59237 },
  { names: ['ml', 'millilitre', 'millilitres', 'milliliter', 'milliliters'], unit: 'ml', dimension: 'volume', factor: 1 },
  { names: ['l', 'litre', 'litres', 'liter', 'liters', 'ltr'], unit: 'L', dimension: 'volume', factor: 1000 },
  { names: ['fl oz', 'floz', 'fluid ounce', 'fluid ounces'], unit: 'fl oz', dimension: 'volume', factor: 29.5735295625 },
  { names: ['gal', 'gallon', 'gallons'], unit: 'gallon', dimension: 'volume', factor: 3785.411784 },
  { names: ['half gallon', 'half gallons'], unit: 'half gallon', dimension: 'volume', factor: 1892.705892 },
  { names: ['qt', 'quart', 'quarts'], unit: 'quart', dimension: 'volume', factor: 946.352946 },
  { names: ['pt', 'pint', 'pints'], unit: 'pint', dimension: 'volume', factor: 473.176473 },
  { names: ['item', 'items', 'piece', 'pieces', 'pc', 'pcs', 'ct', 'count', 'each', 'ea'], unit: 'items', dimension: 'count', factor: 1 },
  { names: ['dozen', 'doz'], unit: 'items', dimension: 'count', factor: 12 },
];

const UNIT_BY_NAME = new Map(UNITS.flatMap((entry) => entry.names.map((name) => [name, entry] as const)));

/**
 * Count units that are a kind of package (cans, bottles, packs): two amounts in
 * them only compare when the kind is the same ("6 cans" is not "6 bottles").
 */
const PACKAGE_KINDS: Readonly<Record<string, string>> = {
  can: 'cans', cans: 'cans', bottle: 'bottles', bottles: 'bottles', pack: 'packs', packs: 'packs', pk: 'packs',
  package: 'packages', packages: 'packages', bag: 'bags', bags: 'bags', box: 'boxes', boxes: 'boxes',
  jar: 'jars', jars: 'jars', slice: 'slices', slices: 'slices', roll: 'rolls', rolls: 'rolls',
};

const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * A stored size ("450" + "g", a pantry batch's `packageSize` + `unit`) as a
 * comparable size, or null when either part is missing or unknown.
 */
export function readSize(amount: unknown, unit: unknown): ProductSize | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
  if (typeof unit !== 'string' || !unit.trim()) return null;
  const written = unit.trim().replace(/\s+/g, ' ');
  const name = written.toLowerCase().replace(/\./g, '');
  const known = UNIT_BY_NAME.get(name);
  if (known) return { amount: round(amount * known.factor), dimension: known.dimension, unit: known.unit, label: `${round(amount)} ${written}` };
  const kind = PACKAGE_KINDS[name];
  if (kind) return { amount: round(amount), dimension: 'count', unit: kind, label: `${round(amount)} ${written}` };
  return null;
}

/**
 * Whether two sizes can be one product: unknown on either side never conflicts
 * (a typed "milk" has no size); otherwise the dimension, the package kind and
 * the amount (within 1%) must agree, so "1 gallon" and "128 fl oz" agree and
 * "1 gallon" and "half gallon" do not.
 */
export function sizesCompatible(a: ProductSize | null | undefined, b: ProductSize | null | undefined): boolean {
  if (!a || !b) return true;
  if (a.dimension !== b.dimension) return false;
  if (a.dimension === 'count' && a.unit !== b.unit) return false;
  const larger = Math.max(a.amount, b.amount);
  return Math.abs(a.amount - b.amount) <= larger * 0.01;
}

/** Words that only fill the sentence; never part of what the product is. */
const FILLER = new Set(['a', 'an', 'the', 'of', 'some', 'for']);

/** Words for the container a product comes in ("a bag of rice", "a pack of eggs"). */
const PACKAGING = new Set([
  'pack', 'packs', 'pk', 'package', 'packages', 'pkg', 'bag', 'bags', 'box', 'boxes', 'bottle', 'bottles',
  'carton', 'cartons', 'jar', 'jars', 'tin', 'tins', 'can', 'cans', 'container', 'containers', 'tub', 'tubs',
]);

/** Two-word qualifiers read as one ("lactose free", "low fat", "semi skimmed"), so they stay one variant. */
const JOINED_SECOND = new Set(['free']);
const JOINED_FIRST = new Set(['low', 'reduced', 'semi', 'non', 'extra', 'no', 'full', 'part']);

/** Words whose final "s" is not a plural ending. */
const KEEP_S = /(?:ss|us|is|ics)$/;
const IRREGULAR: Readonly<Record<string, string>> = {
  loaves: 'loaf', leaves: 'leaf', knives: 'knife', halves: 'half', children: 'child', mice: 'mouse', geese: 'goose', teeth: 'tooth',
};

/** A plural word without its ending ("eggs" → "egg", "tomatoes" → "tomato", "cookies" → "cookie"). */
function withoutPlural(word: string): string {
  if (IRREGULAR[word]) return IRREGULAR[word];
  if (word.length <= 3 || KEEP_S.test(word)) return word;
  if (word.endsWith('ies')) return word.slice(0, -1);
  if (word.endsWith('oes')) return word.slice(0, -2);
  if (/(?:ches|shes|sses|xes|zes)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s')) return word.slice(0, -1);
  return word;
}

/**
 * One form for the singular and the plural of a word, so both compare equal:
 * the plural ending goes, and the two spellings a singular can take before it
 * meet ("berry" / "berries" → "berrie", "cookie" / "cookies" → "cookie",
 * "shoe" / "shoes" and "tomato" / "tomatoes" → "sho", "tomato"). An internal
 * key, never shown.
 */
export function singularWord(word: string): string {
  const single = withoutPlural(word);
  if (/[^aeiou]y$/.test(single) && single.length > 2) return `${single.slice(0, -1)}ie`;
  if (single.endsWith('oe') && single.length > 3) return single.slice(0, -1);
  return single;
}

const escapeUnit = (name: string) => name.replace(/[.]/g, '[.]').replace(/ /g, '\\s*');
const SIZE_UNIT_PATTERN = [...UNIT_BY_NAME.keys(), ...Object.keys(PACKAGE_KINDS)]
  .sort((a, b) => b.length - a.length)
  .map(escapeUnit)
  .join('|');
/** "1 gallon", "1.5l", "450 g", "12-ct", "6 x 330 ml" (a multipack's count goes with it; the last size wins). */
const SIZE_WITH_AMOUNT = new RegExp(`(?:^|\\s)(?:\\d+\\s*[x×]\\s*)?(\\d+(?:[.,]\\d+)?)\\s*-?\\s*(${SIZE_UNIT_PATTERN})(?=\\s|$)`, 'g');
/** A unit written without an amount that still says the size ("a dozen", "half gallon", "gallon of milk"). */
const SIZE_WITHOUT_AMOUNT = /(?:^|\s)(half\s+gallons?|dozen|gallons?)(?=\s|$)/g;

export type ProductName = {
  /** The matching key: the product's words, singular, in order ("whole milk", "large egg"). '' when nothing is left. */
  key: string;
  /** The key's words. */
  tokens: string[];
  /** A size the name itself carries ("Whole milk, 1 gallon"), or null. */
  size: ProductSize | null;
};

/**
 * The wider matching form of a product name: lower case, accents and
 * punctuation removed, "&" read as "and", sizes taken out into `size`,
 * packaging words dropped, two-word qualifiers joined ("lactose-free",
 * "low-fat") and each word made singular. Qualifiers are kept: they decide
 * whether two names are the same product or only similar.
 */
/** Lower case, accents and trademark signs removed, "&" as "and", punctuation as spaces ("2%" and "1.5" kept). */
function cleanText(value: string): string {
  return value
    // Trademark signs go first: NFKD would spell "™" as "TM".
    .replace(/[™®©]/g, ' ')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLocaleLowerCase()
    .replace(/&/g, ' and ')
    // A point or comma inside a number ("1.5") stays; any other one is a separator.
    .replace(/[.,](?!\d)|(?<!\d)[.,]/g, ' ')
    // Brackets and other punctuation become spaces; "2%" keeps its percent sign.
    .replace(/[^\p{L}\p{N}%.,\s-]+/gu, ' ')
    .replace(/(\p{L})-(?=\p{L})/gu, '$1 ')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Two-word qualifiers joined ("lactose-free", "half-and-half") and every word singular. */
function wordsOf(words: readonly string[]): string[] {
  const joined: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const next = words[index + 1];
    if (word === 'half' && next === 'and' && words[index + 2] === 'half') {
      joined.push('half-and-half');
      index += 2;
    } else if (next && (JOINED_SECOND.has(next) || JOINED_FIRST.has(word))) {
      joined.push(`${word}-${next}`);
      index += 1;
    } else {
      joined.push(word);
    }
  }
  return joined.map((word) => word.split('-').map(singularWord).join('-'));
}

/**
 * The strict form of a name: only case, accents, punctuation, joined
 * qualifiers and plurals are folded; every number, size and packaging word
 * stays. Two names with the same strict key are the same product beyond doubt
 * ("Eggs." and "egg", "whole-milk" and "Whole milk"), which is what an
 * automatic merge needs. "Size 4 diapers" and "Size 5 diapers" stay apart.
 */
export function strictKey(value: string): string {
  return wordsOf(cleanText(value).split(' ').filter(Boolean)).join(' ');
}

/**
 * The wider matching form of a product name: `cleanText`, sizes taken out
 * into `size` ("1 gallon", "6 x 330 ml", "dozen"), filler words dropped,
 * packaging words dropped only where they describe a container of what
 * follows ("bag of rice", not "Trash can" or "Bread box"), two-word qualifiers
 * joined and each word made singular. Other numbers stay ("SPF 30"). Qualifiers
 * are kept: they decide whether two names are the same product or only similar.
 * Names equal only in this form are a match to confirm, never an automatic merge.
 */
export function productName(value: string): ProductName {
  let size: ProductSize | null = null;
  let text = ` ${cleanText(value)} `.replace(SIZE_WITH_AMOUNT, (_match, amount: string, unit: string) => {
    size = readSize(Number(amount.replace(',', '.')), unit) ?? size;
    return ' ';
  });
  text = text.replace(SIZE_WITHOUT_AMOUNT, (_match, unit: string) => {
    const read = readSize(1, unit);
    // "dozen" reads as "dozen", not "1 dozen".
    size ??= read && { ...read, label: unit.replace(/\s+/g, ' ') };
    return ' ';
  });

  const words = text.split(/\s+/).filter((word) => word && !FILLER.has(word));
  // A packaging word is the container only when a product word follows it.
  const kept = words.filter((word, index) => !PACKAGING.has(word) || !words.slice(index + 1).some((later) => !PACKAGING.has(later)));
  const tokens = wordsOf(kept);
  return { key: tokens.join(' '), tokens, size };
}
