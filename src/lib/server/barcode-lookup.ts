import 'server-only';

import { parseOpenFoodFactsQuantity } from '@/ai/barcode-quantity';
import { adminDb } from '@/lib/server/firebase-admin';
import type { BarcodeLibraryItem, PantryItemUnit } from '@/lib/types';
import {
  classifyOpenFoodFactsError,
  classifyOpenFoodFactsReply,
  openFoodFactsProductUrl,
  type OpenFoodFactsOutcome,
  type UnavailableReason,
} from '@/lib/barcode/lookup-outcome';
import { lookupIds, normalizeGtin } from '@/lib/barcode/gtin';
import { cardProductFields } from '@/lib/barcode/library-writes';
import { parseAllergens, parseNutriScore, storedNutrition, type NutriScore } from '@/lib/barcode/nutrition';

// The barcode lookup itself (docs/modules/barcode-library/README.md, "Lookup"): the household
// library first, then Open Food Facts on its fixed host. No AI model. Shared by the personal
// `lookupBarcode` server action (src/ai/flows/lookup-barcode-flow.ts) and the wall tablet's
// `barcode.lookup` device action (src/lib/server/device-barcode.ts, SH3-22). Server-only and never
// a 'use server' module: these functions take an already-authorized household, so they must never
// be callable from a client.

export type BarcodeLookupOutput = {
  productName: string | null;
  libraryItem: BarcodeLibraryItem | null;
  /** `none`: the public database does not know the code; `unavailable`: it could not answer (BL-9). */
  source: 'household' | 'open_food_facts' | 'none' | 'unavailable';
  unavailableReason?: UnavailableReason;
  quantity?: number;
  unit?: PantryItemUnit;
  rawQuantity?: string;
  imageUrl?: string;
  /** BL-22: Open Food Facts allergens (English tag words) and Nutri-Score, when it knows them. */
  allergens?: string[];
  nutriScore?: NutriScore;
  /** SH3-22: Open Food Facts brands (as listed, comma separated), category tags and generic name, when it knows them. */
  brands?: string;
  categories?: string[];
  /** Open Food Facts' generic name ("Cola"), when it knows one. */
  genericName?: string;
};

export type OpenFoodFactsProduct = {
  product_name?: unknown;
  quantity?: unknown;
  product_quantity?: unknown;
  product_quantity_unit?: unknown;
  image_front_url?: unknown;
  allergens_tags?: unknown;
  nutriscore_grade?: unknown;
  brands?: unknown;
  categories_tags?: unknown;
  generic_name?: unknown;
};

/** One Open Food Facts request: the product, "not found", or why it could not answer. */
export type OpenFoodFactsFetcher = (barcode: string) => Promise<OpenFoodFactsOutcome<OpenFoodFactsProduct>>;

const deterministicFixtures: Record<string, OpenFoodFactsProduct | null | 'timeout' | 'rate-limit' | 'malformed'> = {
  '008500001280': { product_name: 'E2E Family Juice', quantity: '128 fl oz' },
  '009900045000': { product_name: 'E2E Yogurt Multipack', quantity: '3 x 150 g', product_quantity: 450, product_quantity_unit: 'g' },
  '007700000006': { product_name: 'E2E Odd Measure', quantity: '1 bushel' },
  '005500000551': { product_name: 'E2E Peanut Bar', quantity: '50 g', product_quantity: 50, product_quantity_unit: 'g', allergens_tags: ['en:peanuts', 'en:milk'], nutriscore_grade: 'd' },
  // The scan card (SH3-22): codes with valid check digits (the wall tablet sends only those), keyed by
  // the normalised 13-digit ID the lookup asks for.
  '0008500002012': { product_name: 'E2E Card Whole Milk, 1 gal', brands: 'E2E Dairy', quantity: '1 gal', categories_tags: ['en:dairies', 'en:milks'], allergens_tags: ['en:milk'] },
  '0008500002029': { product_name: 'E2E Card Crackers', quantity: '200 g', categories_tags: ['en:snacks', 'en:crackers'] },
  '0008500002050': { product_name: 'E2E Tablet Card Yogurt', quantity: '500 g', categories_tags: ['en:dairies', 'en:yogurts'] },
  '0008500002067': { product_name: 'E2E Tablet Card Rice', quantity: '1 kg', categories_tags: ['en:cereals-and-potatoes', 'en:rices'] },
  // A multipack with no category (the card's aisle stays empty): the list keeps "3 × 150 g".
  '0008500002111': { product_name: 'E2E Card Zork Cups', quantity: '3 x 150 g' },
  '000000000404': null,
  '000000000408': 'timeout',
  // A checked GTIN that times out: the tablet asks Open Food Facts only for checked codes.
  '0008500002098': 'timeout',
  '000000000429': 'rate-limit',
  '000000000422': 'malformed',
};

const isSafeDeterministicMode = () => process.env.HOMEHUB_AI_TEST_MODE === 'deterministic'
  && process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === 'true'
  && process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === 'demo-homehub-e2e'
  && process.env.NODE_ENV !== 'production';

/** Five seconds, then the lookup is "unavailable" (timeout). */
export const OPEN_FOOD_FACTS_TIMEOUT_MS = 5_000;

/**
 * The real request: only the fixed world.openfoodfacts.org URL that `openFoodFactsProductUrl`
 * builds from a digits-only code (no caller-controlled host or path, SSRF-safe), redirects
 * refused, aborted after five seconds. `fetchImpl` is for tests only.
 */
export const requestOpenFoodFacts = async (barcode: string, fetchImpl: typeof fetch = fetch): Promise<OpenFoodFactsOutcome<OpenFoodFactsProduct>> => {
  const url = openFoodFactsProductUrl(barcode);
  if (!url) return { kind: 'not-found' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OPEN_FOOD_FACTS_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': 'HomeHub/1.0 (private household inventory application)' },
      // The API answers directly; a redirect is never followed (it fails as "unavailable").
      redirect: 'error',
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    return classifyOpenFoodFactsReply<OpenFoodFactsProduct>(response.status, payload);
  } catch (error) {
    return classifyOpenFoodFactsError(error);
  } finally {
    clearTimeout(timeout);
  }
};

/** The default fetcher: the e2e fixtures in the emulator-only deterministic mode, else the real request. */
export const fetchOpenFoodFacts: OpenFoodFactsFetcher = async (barcode) => {
  if (isSafeDeterministicMode()) {
    const fixture = deterministicFixtures[barcode] ?? null;
    if (fixture === 'timeout') return { kind: 'unavailable', reason: 'timeout' };
    if (fixture === 'rate-limit') return { kind: 'unavailable', reason: 'rate_limited' };
    if (fixture === 'malformed') return { kind: 'unavailable', reason: 'error' };
    return fixture ? { kind: 'found', product: fixture } : { kind: 'not-found' };
  }
  return requestOpenFoodFacts(barcode);
};

const sanitizeLibraryItem = (id: string, data: Record<string, unknown>): BarcodeLibraryItem => ({
  id,
  name: typeof data.name === 'string' ? data.name.slice(0, 160) : 'Saved product',
  imageUrl: typeof data.imageUrl === 'string' ? data.imageUrl : '',
  ...(typeof data.imagePath === 'string' ? { imagePath: data.imagePath } : {}),
  createdAt: typeof data.createdAt === 'string' ? data.createdAt : new Date(0).toISOString(),
  ...nutritionOf(data),
  // SH3-22: the household's own brand, variant, package text, aisle and shelf, so the scan card's
  // prefill reads a correction back on every later scan (stored values, read leniently).
  ...cardProductFields(data),
});

/** Stored allergens and Nutri-Score, only when present (BL-22). */
const nutritionOf = (data: Record<string, unknown>) => {
  const { allergens, nutriScore } = storedNutrition(data);
  return { ...(allergens.length > 0 ? { allergens } : {}), ...(nutriScore ? { nutriScore } : {}) };
};

const MAX_CATEGORY_TAGS = 40;

/** Open Food Facts category tags as given (`en:dairies`), strings only, at most 40. */
const categoryTags = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0 && tag.length <= 120).slice(0, MAX_CATEGORY_TAGS)
    : [];

export type HouseholdLookupOptions = {
  /** The Open Food Facts request (tests inject a stub). */
  fetchProduct?: OpenFoodFactsFetcher;
  /**
   * Only a code with a valid GS1 check digit goes to Open Food Facts (the tablet, SH3-22); any
   * other code is answered from the household library alone (`none` when it is not saved).
   */
  requireCheckedGtin?: boolean;
  /** Runs right before the outbound request, never on a library answer (the tablet's rate budgets); throwing stops it. */
  beforeOutbound?: () => Promise<void>;
};

/**
 * One lookup for a household the caller has already authorized: the household library (BL-12:
 * the normalised ID first, then the code as given and its other retail forms), then Open Food
 * Facts. Reads only; writes nothing to the household.
 */
export async function lookupBarcodeForHousehold(householdId: string, raw: string, options: HouseholdLookupOptions = {}): Promise<BarcodeLookupOutput> {
  const ids = lookupIds(raw);
  const barcode = ids[0] ?? raw;
  const library = adminDb.collection('households').doc(householdId).collection('barcode-library');
  for (const id of ids) {
    const snapshot = await library.doc(id).get();
    if (snapshot.exists) {
      const libraryItem = sanitizeLibraryItem(snapshot.id, snapshot.data() || {});
      return { productName: libraryItem.name, libraryItem, source: 'household' };
    }
  }

  if (options.requireCheckedGtin) {
    const gtin = normalizeGtin(raw);
    if (!gtin.ok || !gtin.checked) return { productName: null, libraryItem: null, source: 'none' };
  }
  if (options.beforeOutbound) await options.beforeOutbound();
  const outcome = await (options.fetchProduct ?? fetchOpenFoodFacts)(barcode);
  if (outcome.kind === 'unavailable') {
    return { productName: null, libraryItem: null, source: 'unavailable', unavailableReason: outcome.reason };
  }
  const product = outcome.kind === 'found' ? outcome.product : null;
  const productName = typeof product?.product_name === 'string' ? product.product_name.trim().slice(0, 160) : null;
  if (!productName) return { productName: null, libraryItem: null, source: 'none' };
  const productData = product as OpenFoodFactsProduct;

  const rawQuantity = typeof productData.quantity === 'string' ? productData.quantity.trim().slice(0, 80) : undefined;
  const parsed = parseOpenFoodFactsQuantity({
    quantityText: rawQuantity,
    normalizedQuantity: typeof productData.product_quantity === 'number' || typeof productData.product_quantity === 'string'
      ? productData.product_quantity : undefined,
    normalizedUnit: typeof productData.product_quantity_unit === 'string' ? productData.product_quantity_unit : undefined,
  });
  const brands = typeof productData.brands === 'string' ? productData.brands.trim().slice(0, 160) : '';
  const categories = categoryTags(productData.categories_tags);
  const genericName = typeof productData.generic_name === 'string' ? productData.generic_name.trim().slice(0, 160) : '';
  return {
    productName,
    libraryItem: null,
    source: 'open_food_facts',
    ...(parsed || {}),
    ...(rawQuantity ? { rawQuantity } : {}),
    ...(typeof productData.image_front_url === 'string' ? { imageUrl: productData.image_front_url } : {}),
    ...nutritionOf({ allergens: parseAllergens(productData.allergens_tags), nutriScore: parseNutriScore(productData.nutriscore_grade) }),
    ...(brands ? { brands } : {}),
    ...(categories.length > 0 ? { categories } : {}),
    ...(genericName ? { genericName } : {}),
  };
}
