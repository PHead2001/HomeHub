/**
 * The one product-matching service (SH3-4): given what a member is adding and
 * the household's products (shopping items, pantry batches, the barcode
 * library) it returns ranked candidates, each with how it matched. Deterministic
 * and pure: no Firebase, no AI, no network, so quick add, the command palette,
 * voice, barcode scans and later the automation engine can call it on every
 * keystroke. Unit tested in tests/unit/product-matching.test.ts.
 *
 * The hierarchy, strongest first:
 * - `barcode`: the same barcode (UPC-A, EAN-13, UPC-E and EAN-8 forms of one
 *   code are one product, `sameBarcode`). `auto` when the sizes agree.
 * - `exact`: the same product name once case, spacing, punctuation, plurals,
 *   sizes, filler words and container words are folded (`productName`). `auto` only when the names are the same beyond doubt (the
 *   stored key, or the strict key: case, accents, punctuation and plurals
 *   only, `strictKey`) and the sizes agree. "Whole milk 1 gallon" and "Whole
 *   milk 128 fl oz" match but are asked about; "Eggs." and "egg" merge.
 * - `alias`: a household alias confirmed before ("milk" means "Whole milk"
 *   here, src/lib/products/aliases.ts), passed in as data. Never `auto`: it
 *   is suggested (ranked above `similar`), the member confirms with one tap.
 * - `similar`: one name is the other with qualifiers in front ("milk" and
 *   "Whole milk", "eggs" and "Large eggs (dozen)"). Never `auto`. Two names
 *   that both carry their own qualifiers ("whole milk" and "almond milk") are
 *   different variants and do not match at all, and a qualifier that makes a
 *   different product ("peanut butter" for "butter") is never offered.
 * Different sizes ("1 gallon" and "half gallon") keep `auto` false: the
 * caller keeps them separate until the member says otherwise.
 */
import { sameBarcode } from '@/lib/barcode/gtin';
import { itemNameKey, productName, readSize, singularWord, sizesCompatible, strictKey, type ProductName, type ProductSize } from './normalise';

export type ProductSource = 'shopping' | 'pantry' | 'library';
export type MatchKind = 'barcode' | 'exact' | 'alias' | 'similar';

/** A product the household already has, from any source. Callers may carry extra fields. */
export type ProductCandidate = {
  id: string;
  name: string;
  source: ProductSource;
  /** Shopping items: 'needed' or 'purchased'. */
  status?: 'needed' | 'purchased';
  /** Shopping items: how many are requested. Pantry batches: packages on hand. */
  quantity?: number;
  barcode?: string | null;
  /** Package size and its unit (a shopping item's `size`/`sizeUnit`, a pantry batch's `packageSize`/`unit`). */
  size?: number | null;
  unit?: string | null;
  /** The shopping list holding it (shopping items). */
  listId?: string;
};

/** What is being added: a typed name, optionally with a scanned barcode or a package size. */
export type ProductQuery = { name: string; barcode?: string | null; size?: number | null; unit?: string | null };

/**
 * A household alias: typing `alias` means the product called `name`. Learned from a confirmed
 * "Increase quantity" and stored by the server (src/lib/products/aliases.ts); callers pass them in.
 */
export type HouseholdAlias = { alias: string; name: string };

export type ProductMatch<C extends ProductCandidate = ProductCandidate> = {
  candidate: C;
  kind: MatchKind;
  /** Safe to merge without asking: a barcode or exact match whose sizes agree. */
  auto: boolean;
  /** The sizes agree (or one of them is unknown). */
  sizesAgree: boolean;
};

/**
 * Qualifiers that turn a product into a different one rather than a variant
 * of it: "peanut butter" is not a kind of butter, "coconut milk" not a kind of
 * milk. A generic name is never offered such a product as "similar".
 */
const DIFFERENT_PRODUCT_WORDS = [
  'peanut', 'almond', 'cashew', 'hazelnut', 'coconut', 'oat', 'soy', 'soya', 'rice', 'hemp', 'chocolate', 'cocoa',
  'ice', 'sour', 'cream', 'cottage', 'goat', 'condensed', 'evaporated', 'powdered', 'powder', 'sweet', 'baby',
  'apple', 'orange', 'lemon', 'lime', 'tomato', 'garlic', 'onion', 'chicken', 'beef', 'pork', 'turkey', 'fish',
  'vegetable', 'veggie', 'hot', 'bbq', 'dish', 'hand', 'body', 'laundry', 'dog', 'cat', 'pet', 'butter', 'milk',
  'corn', 'maple', 'cake', 'pie', 'bread', 'egg', 'peanut-butter', 'shea', 'cocoa-butter',
];
/** In the key's own word form ("baby" is "babie" there). */
const DIFFERENT_PRODUCT = new Set(DIFFERENT_PRODUCT_WORDS.map((word) => word.split('-').map(singularWord).join('-')));

const KIND_RANK: Readonly<Record<MatchKind, number>> = { barcode: 0, exact: 1, alias: 2, similar: 3 };
const sourceRank = (candidate: ProductCandidate) =>
  candidate.source === 'shopping' ? (candidate.status === 'purchased' ? 1 : 0) : candidate.source === 'pantry' ? 2 : 3;

/** "milk" inside "whole milk": the shorter name is the end of the longer one, and the words in front are only variant qualifiers. */
function similarNames(a: ProductName, b: ProductName): boolean {
  if (!a.key || !b.key || a.key === b.key) return false;
  const [short, long] = a.tokens.length <= b.tokens.length ? [a.tokens, b.tokens] : [b.tokens, a.tokens];
  if (short.length === long.length) return false;
  const tail = long.slice(long.length - short.length);
  if (tail.join(' ') !== short.join(' ')) return false;
  const extra = long.slice(0, long.length - short.length);
  return !extra.some((word) => DIFFERENT_PRODUCT.has(word));
}

const sizeOf = (named: ProductName, amount: unknown, unit: unknown): ProductSize | null => readSize(amount, unit) ?? named.size;

const knownBarcode = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/**
 * Every candidate that matches `query`, strongest first: by kind (barcode,
 * exact, alias, similar), then still-needed shopping items, bought ones,
 * pantry batches and library products, then the order given. Candidates that
 * do not match are left out. An empty name with no barcode matches nothing.
 */
export function matchProducts<C extends ProductCandidate>(
  query: ProductQuery,
  candidates: readonly C[],
  { aliases = [] }: { aliases?: readonly HouseholdAlias[] } = {},
): ProductMatch<C>[] {
  const typed = productName(query.name ?? '');
  const typedSize = sizeOf(typed, query.size, query.unit);
  const typedKey = itemNameKey(query.name ?? '');
  const typedStrict = strictKey(query.name ?? '');
  const aliasTargets = new Set(
    aliases.filter((alias) => productName(alias.alias).key === typed.key && typed.key).map((alias) => productName(alias.name).key).filter(Boolean),
  );
  const matches: Array<ProductMatch<C> & { at: number }> = [];
  candidates.forEach((candidate, at) => {
    const named = productName(candidate.name ?? '');
    const sizesAgree = sizesCompatible(typedSize, sizeOf(named, candidate.size, candidate.unit));
    const bothBarcodes = knownBarcode(query.barcode) && knownBarcode(candidate.barcode);
    if (bothBarcodes && sameBarcode(query.barcode, candidate.barcode)) {
      matches.push({ candidate, kind: 'barcode', auto: sizesAgree, sizesAgree, at });
      return;
    }
    // Two different barcodes are two different products, whatever the names say.
    const barcodeConflict = bothBarcodes;
    const sameStoredKey = Boolean(typedKey) && itemNameKey(candidate.name ?? '') === typedKey;
    const sameStrictKey = Boolean(typedStrict) && strictKey(candidate.name ?? '') === typedStrict;
    if (sameStoredKey || sameStrictKey || (typed.key && named.key === typed.key)) {
      matches.push({ candidate, kind: 'exact', auto: (sameStoredKey || sameStrictKey) && sizesAgree && !barcodeConflict, sizesAgree, at });
      return;
    }
    if (barcodeConflict) return;
    if (named.key && aliasTargets.has(named.key)) {
      matches.push({ candidate, kind: 'alias', auto: false, sizesAgree, at });
      return;
    }
    if (similarNames(typed, named)) matches.push({ candidate, kind: 'similar', auto: false, sizesAgree, at });
  });
  return matches
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || sourceRank(a.candidate) - sourceRank(b.candidate) || a.at - b.at)
    .map(({ candidate, kind, auto, sizesAgree }) => ({ candidate, kind, auto, sizesAgree }));
}

/**
 * The still-needed shopping item an addition merges into without asking: the
 * first needed item whose stored key (`itemNameKey`) is the same, exactly as
 * before SH3-4, else the first needed item that is an `auto` match: the same
 * name once only case, accents, punctuation and plurals are folded
 * (`strictKey`). Names equal only after sizes, numbers or packaging words are
 * set aside are never merged here.
 * Purchased items are never merge targets: they belong to the trip in progress.
 */
export function autoMergeTarget<T extends { name: string; status: string }>(items: readonly T[], name: string): T | undefined {
  const key = itemNameKey(name);
  if (!key) return undefined;
  const needed = items.filter((item) => item.status === 'needed');
  const same = needed.find((item) => itemNameKey(item.name) === key);
  if (same) return same;
  const candidates = needed.map((item, index) => ({ id: String(index), name: item.name, source: 'shopping' as const, status: 'needed' as const }));
  const match = matchProducts({ name }, candidates).find((entry) => entry.auto && (entry.kind === 'exact' || entry.kind === 'barcode'));
  return match ? needed[Number(match.candidate.id)] : undefined;
}

/** Shopping-list items as candidates (any status; the ranking puts needed ones first). */
export function shoppingCandidates(
  items: ReadonlyArray<{ id: string; name: string; status?: string; quantity?: number; barcode?: string; size?: number; sizeUnit?: string; packCount?: number }>,
  listId?: string,
): ProductCandidate[] {
  return items.filter((item) => typeof item.name === 'string' && item.name.trim()).map((item) => ({
    id: item.id,
    name: item.name,
    source: 'shopping',
    status: item.status === 'purchased' ? 'purchased' : 'needed',
    ...(typeof item.quantity === 'number' ? { quantity: item.quantity } : {}),
    ...(item.barcode ? { barcode: item.barcode } : {}),
    // A multipack is compared by what one purchase holds in total (3 x 150 g as 450 g).
    ...(typeof item.size === 'number' ? { size: Math.round(item.size * (typeof item.packCount === 'number' && item.packCount > 1 ? item.packCount : 1) * 1000) / 1000, unit: item.sizeUnit ?? null } : {}),
    ...(listId ? { listId } : {}),
  }));
}

/** Pantry batches as candidates: packages on hand (`packages`, else the legacy `quantity`) and the package size. */
export function pantryCandidates(
  items: ReadonlyArray<{ id: string; name: string; packages?: number; quantity?: number; packageSize?: number | null; unit?: string; barcode?: string | null }>,
): ProductCandidate[] {
  return items.filter((item) => typeof item.name === 'string' && item.name.trim()).map((item) => {
    const onHand = typeof item.packages === 'number' ? item.packages : item.quantity;
    return {
      id: item.id,
      name: item.name,
      source: 'pantry',
      ...(typeof onHand === 'number' ? { quantity: onHand } : {}),
      ...(item.barcode ? { barcode: item.barcode } : {}),
      ...(typeof item.packageSize === 'number' ? { size: item.packageSize, unit: item.unit ?? null } : {}),
    };
  });
}

/** Barcode-library products as candidates (the document ID is the barcode). */
export function libraryCandidates(items: ReadonlyArray<{ id: string; name: string }>): ProductCandidate[] {
  return items.filter((item) => typeof item.name === 'string' && item.name.trim()).map((item) => ({
    id: item.id, name: item.name, source: 'library', barcode: item.id,
  }));
}
