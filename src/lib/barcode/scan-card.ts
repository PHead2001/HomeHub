/**
 * The scan card's view-model (SH3-22, SH3-23, BL3-3; docs/modules/barcode-library/README.md,
 * "The scan card"). Pure: what the card shows for one scanned product, how a person's edits
 * change it, and the one server intent each of its buttons sends (`CardPutInput` for Put in
 * pantry, `CardListInput` for Add to list, `LibraryCorrection` for an edited saved product).
 * The card component (src/components/barcode/scan-card.tsx) renders it on every scanner screen;
 * the phone sends through the personal offline queue (src/lib/scanner/scanner-client.ts), the
 * wall tablet through its device actions. Unit tested in tests/unit/barcode-scan-card.test.ts.
 *
 * Rules:
 * - Nothing is invented: a field no source gave stays empty and editable; there is no expiry
 *   unless a person picks one, and the expiry chips exist only for the Fridge and Freezer.
 * - The package (what one purchase holds, "6 x 330 ml") is kept apart from the quantity (how
 *   many purchases): two six-packs are quantity 2 of "6 x 330 ml", 12 packages of 330 ml in the
 *   pantry, and 2 on the list.
 * - "Remember this barcode" is on by default for a product the library does not hold yet, and
 *   goes with the action (one server operation, one opId, one Undo): there is no separate save.
 *   A product already in the library is never re-saved; an edit to it is a correction.
 * - Only a name is required. The shelf of a product nobody knows comes from the last shelf used
 *   on this device, else the Pantry.
 */
import type { CardListInput, CardPutInput, CardRemember, CardShelf, LibraryCorrection } from '@/lib/scanner/card-intents';
import { matchProducts, type HouseholdAlias, type ProductCandidate } from '@/lib/products/matching';
import { typingLine } from '@/lib/products/suggestion';
import { MAX_PACKAGE_SIZE, packCountOf } from '@/lib/shopping/scan';
import { photoUrlAcceptedOnCreate } from './library-writes';
import { pantryAmount, parsePackageText, type PackageInfo, type ProductCardPrefill, type ProductCardSource } from './product-card';

export const CARD_SHELVES: readonly CardShelf[] = ['Pantry', 'Fridge', 'Freezer'];

/** The card's three buttons. */
export type CardAction = 'pantry' | 'list' | 'skip';

/** What a scan mode means on the card: the button it highlights (Used up highlights none). */
export function highlightedAction(mode: 'used' | 'restock' | 'list'): CardAction | null {
  if (mode === 'restock') return 'pantry';
  if (mode === 'list') return 'list';
  return null;
}

/** The expiry chips (Fridge and Freezer only). `date`: a day the person picks. */
export type ExpiryChoice =
  | { kind: 'none' }
  | { kind: 'days'; days: 3 | 7 }
  | { kind: 'month' }
  | { kind: 'date'; date: string };

export type ExpiryChip = { id: 'd3' | 'w1' | 'm1' | 'date' | 'none'; label: string };

const CHIPS: readonly ExpiryChip[] = [
  { id: 'd3', label: '+3 days' },
  { id: 'w1', label: '+1 week' },
  { id: 'm1', label: '+1 month' },
  { id: 'date', label: 'Choose date' },
  { id: 'none', label: 'No date' },
];

/** The expiry chips for a shelf: the Fridge and Freezer only (none for the Pantry). */
export function expiryChips(shelf: CardShelf | null): readonly ExpiryChip[] {
  return shelf === 'Fridge' || shelf === 'Freezer' ? CHIPS : [];
}

/** The chip a choice shows as selected. */
export function chipOf(choice: ExpiryChoice): ExpiryChip['id'] {
  if (choice.kind === 'days') return choice.days === 3 ? 'd3' : 'w1';
  if (choice.kind === 'month') return 'm1';
  if (choice.kind === 'date') return 'date';
  return 'none';
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const dayParts = (day: string) => {
  const match = DAY.exec(day);
  return match ? { year: Number(match[1]), month: Number(match[2]), date: Number(match[3]) } : null;
};
const pad = (value: number) => String(value).padStart(2, '0');
const isoDay = (utc: Date) => `${utc.getUTCFullYear()}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())}`;

/** A real calendar day (`2026-02-30` is not). */
export const isRealDay = (day: string): boolean => {
  const parts = dayParts(day);
  if (!parts) return false;
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.date));
  return isoDay(utc) === day;
};

/**
 * The expiry day of a choice, counted from `today` (the household's day, `YYYY-MM-DD`), or null
 * for none (or a picked day that is not real). "+1 month" is the same day next month, or that
 * month's last day ("Jan 31" is "Feb 28").
 */
export function expiryDay(choice: ExpiryChoice, today: string): string | null {
  const parts = dayParts(today);
  if (!parts) return null;
  if (choice.kind === 'none') return null;
  if (choice.kind === 'date') return isRealDay(choice.date) ? choice.date : null;
  if (choice.kind === 'days') return isoDay(new Date(Date.UTC(parts.year, parts.month - 1, parts.date + choice.days)));
  const lastOfNext = new Date(Date.UTC(parts.year, parts.month + 1, 0)).getUTCDate();
  return isoDay(new Date(Date.UTC(parts.year, parts.month, Math.min(parts.date, lastOfNext))));
}

/** The card as a person sees and edits it. */
export type ScanCardDraft = {
  barcode: string;
  source: ProductCardSource;
  /**
   * A library product's values as the card opened (the shelf as shown, so a product saved without
   * one is not "corrected" by an unedited tap), to tell a person's edit from no change (null: not saved).
   */
  saved: { name: string; shelf: CardShelf | null; aisle: string | null; packageText: string | null } | null;
  name: string;
  shelf: CardShelf;
  /** How many purchases (1 to 99). */
  quantity: number;
  /** What one purchase holds, as text ("1 gal", "6 x 330 ml"); empty when unknown. */
  packageText: string;
  aisle: string | null;
  expiry: ExpiryChoice;
  /** "Remember this barcode" (only offered for a product the library does not hold). */
  remember: boolean;
  brand: string | null;
  photo: string | null;
  allergens: string[] | null;
  nutriScore: ProductCardPrefill['nutriScore'];
  /** Fields the sources did not give (shown empty and editable). */
  unknown: ProductCardPrefill['unknown'];
};

export const MAX_CARD_QUANTITY = 99;
const MAX_NAME = 120;

/**
 * The package as editable text: the source's own words, else (a parsed size with no words, such as
 * Open Food Facts' `quantity: 2, unit: 'lbs'`) one container of that size, "2 lbs", which reads back
 * as the same package. Empty when nothing is known.
 */
export function packageTextOf(prefill: Pick<ProductCardPrefill, 'package' | 'packageText'>): string {
  if (prefill.packageText) return prefill.packageText;
  const pkg = prefill.package;
  return pkg && pkg.count === 1 && pkg.size ? `${pkg.size.amount} ${pkg.size.unit}` : '';
}

const asShelf = (value: unknown): CardShelf | null => (CARD_SHELVES as readonly unknown[]).includes(value) ? value as CardShelf : null;

/**
 * The card for a prefill. `lastShelf`: the shelf last used on this device (a product nobody
 * knows goes there, else the Pantry).
 */
export function cardDraft(prefill: ProductCardPrefill, options: { lastShelf?: CardShelf | null } = {}): ScanCardDraft {
  const shelf = prefill.shelf ?? asShelf(options.lastShelf) ?? 'Pantry';
  return {
    barcode: prefill.barcode,
    source: prefill.source,
    saved: prefill.source === 'library'
      ? { name: prefill.name, shelf, aisle: prefill.aisle, packageText: prefill.packageText }
      : null,
    name: prefill.name,
    shelf,
    quantity: 1,
    packageText: packageTextOf(prefill),
    aisle: prefill.aisle,
    expiry: { kind: 'none' },
    remember: prefill.source !== 'library',
    brand: prefill.brand,
    photo: prefill.photo,
    allergens: prefill.allergens,
    nutriScore: prefill.nutriScore,
    unknown: prefill.unknown,
  };
}

/** The shelf changed: the expiry goes with the Fridge and Freezer (the Pantry has none). */
export function withShelf(draft: ScanCardDraft, shelf: CardShelf): ScanCardDraft {
  return { ...draft, shelf, expiry: shelf === 'Pantry' ? { kind: 'none' } : draft.expiry };
}

/** The quantity, kept to 1..99. */
export function withQuantity(draft: ScanCardDraft, quantity: number): ScanCardDraft {
  const next = Number.isFinite(quantity) ? Math.round(quantity) : 1;
  return { ...draft, quantity: Math.min(MAX_CARD_QUANTITY, Math.max(1, next)) };
}

/**
 * The card as its action sends it: `repeats` deliberate scans of the product that came while the
 * action was still getting ready (a photo shrinking or uploading, the list being resolved) are
 * part of it, never lost when the card closes.
 */
export const withLaterRepeats = (draft: ScanCardDraft, repeats: number): ScanCardDraft =>
  (repeats > 0 ? withQuantity(draft, draft.quantity + repeats) : draft);

/** A deliberate second scan of the same product while its card is open: one more. */
export const oneMore = (draft: ScanCardDraft): ScanCardDraft => withQuantity(draft, draft.quantity + 1);

const cleanName = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
const cleanText = (value: string, max = 80) => value.replace(/\s+/g, ' ').trim().slice(0, max).trim();

/** The card's one problem, or null: only a name is required. */
/** The most packages one Put in pantry may send (the server's bound for a batch). */
export const MAX_PUT_PACKAGES = 10_000;

/**
 * Why the card cannot be sent yet, or null. Checked before the tap is taken, so a value the server
 * would refuse never closes the card and loses the person's edits:
 * - a name is required (both actions);
 * - a package one container of which is above the size a row or batch keeps (`MAX_PACKAGE_SIZE`);
 * - Put in pantry only: a picked use-by day that is not a real day (Fridge and Freezer; the Pantry
 *   keeps no expiry), and more than `MAX_PUT_PACKAGES` packages (containers per purchase × How many).
 */
export function cardProblem(draft: ScanCardDraft, action: CardAction = 'list'): string | null {
  if (!cleanName(draft.name)) return 'Give it a name first.';
  const info = cardPackage(draft);
  if (info?.size && !(info.size.amount > 0 && info.size.amount <= MAX_PACKAGE_SIZE)) return 'That package size is too big to keep: check the package.';
  if (action !== 'pantry') return null;
  if (draft.shelf !== 'Pantry' && draft.expiry.kind === 'date' && !isRealDay(draft.expiry.date)) return 'Pick a real use-by date, or No date.';
  const packages = info ? info.count * draft.quantity : draft.quantity;
  if (packages > MAX_PUT_PACKAGES) return `That is more than ${MAX_PUT_PACKAGES.toLocaleString('en-US')} packages at once: check How many and the package.`;
  return null;
}

/** The package the text describes, or null when it is empty or not understood. */
export const cardPackage = (draft: ScanCardDraft): PackageInfo | null => parsePackageText(draft.packageText);

/** How the package reads under its field ("6 containers of 330 ml"), or why it is left out. */
export function packageHint(draft: ScanCardDraft): string | null {
  if (!draft.packageText.trim()) return null;
  const info = cardPackage(draft);
  // Never dropped (SH3-22, owner decision): the text goes with the item or batch, marked unresolved.
  if (!info) return 'Kept as written (not understood): the pantry counts items.';
  const size = info.size ? ` of ${info.size.amount} ${info.size.unit}` : '';
  const plural = info.containerUnit ?? 'containers';
  const one = plural === 'containers' ? 'container' : plural.replace(/s$/, '');
  return info.count === 1 ? `One ${one}${size}` : `${info.count} ${plural}${size}`;
}

/** The library product a "Remember" saves, or null (off, or the library already holds it). */
export function rememberOf(draft: ScanCardDraft, photo?: { imageUrl: string; imagePath?: string } | null): CardRemember | null {
  if (!draft.remember || draft.source === 'library') return null;
  const remember: CardRemember = { location: draft.shelf };
  const imageUrl = photo?.imageUrl ?? draft.photo;
  if (imageUrl) remember.imageUrl = imageUrl;
  if (photo?.imagePath) remember.imagePath = photo.imagePath;
  if (draft.allergens?.length) remember.allergens = [...draft.allergens];
  if (draft.nutriScore) remember.nutriScore = draft.nutriScore;
  if (draft.brand) remember.brand = cleanText(draft.brand);
  const packageText = cleanText(draft.packageText);
  if (packageText) remember.packageText = packageText;
  if (draft.aisle) remember.category = cleanText(draft.aisle, 100);
  return remember;
}

/**
 * Put in pantry: the batch the card describes. Packages = containers per purchase times the
 * quantity, with ONE container's size (never the total); without a size, what a container is.
 * The expiry only on the Fridge or Freezer, counted from `today` (the household's day). A package
 * not understood goes in as `quantity` items with its text kept, marked unresolved.
 */
export function putInput(draft: ScanCardDraft, today: string, photo?: { imageUrl: string; imagePath?: string } | null): CardPutInput {
  const info = cardPackage(draft);
  const amount = info ? pantryAmount(info, draft.quantity) : null;
  const expiryDate = draft.shelf === 'Pantry' ? null : expiryDay(draft.expiry, today);
  const input: CardPutInput = {
    barcode: draft.barcode,
    name: cleanName(draft.name),
    location: draft.shelf,
    packages: amount ? amount.packages : draft.quantity,
  };
  if (expiryDate) input.expiryDate = expiryDate;
  if (amount && amount.packageSize !== null) input.packageSize = { amount: amount.packageSize, unit: amount.unit };
  else if (amount) input.unit = amount.unit;
  else keepUnresolved(input, draft);
  const remember = rememberOf(draft, photo);
  if (remember) input.remember = remember;
  return input;
}

/**
 * A package the destination's structured fields cannot hold (not understood, beyond the parser,
 * or a count without a size on the list) is never dropped (SH3-22, owner decision): its text goes
 * as written (cut to 80 characters) with `packageUnresolved: true`. Never the quantity.
 */
function keepUnresolved(input: { packageText?: string; packageUnresolved?: true }, draft: ScanCardDraft): void {
  const packageText = cleanText(draft.packageText);
  if (!packageText) return;
  input.packageText = packageText;
  input.packageUnresolved = true;
}

/** What the list already holds of the product, and what the card does about it. */
export type ListMatch =
  /** Nothing like it on the list: a new item. */
  | { kind: 'none' }
  /** The same product (barcode, or the same name and size): one more of it, said on the card. */
  | { kind: 'same'; itemId: string; line: string }
  /** A similar name ("Milk" for "Whole milk"): the card asks, never merges by itself. */
  | { kind: 'ask'; itemId: string; line: string; name: string };

/**
 * The SH3-4 matcher over the destination list's items (barcode first, then the name): the
 * strongest still-needed match. A sure match (`auto`) is one more of it; any other is asked.
 * `aliases`: the household's product aliases (SH3-4), suggested like a similar name (asked).
 */
export function listMatch(draft: ScanCardDraft, items: readonly ProductCandidate[], aliases: readonly HouseholdAlias[] = []): ListMatch {
  const name = cleanName(draft.name);
  if (!name && !draft.barcode) return { kind: 'none' };
  // Compared by what one purchase holds in total (a multipack's "3 x 150 g" as 450 g), as the
  // list's candidates are (`shoppingCandidates`).
  const info = cardPackage(draft);
  const size = info && info.size ? { amount: Math.round(info.size.amount * info.count * 1000) / 1000, unit: info.size.unit } : null;
  const needed = items.filter((item) => item.source === 'shopping' && item.status !== 'purchased');
  const match = matchProducts({ name, barcode: draft.barcode, size: size?.amount ?? null, unit: size?.unit ?? null }, needed, { aliases })[0];
  if (!match) return { kind: 'none' };
  const line = typingLine(match, draft.quantity);
  return match.auto
    ? { kind: 'same', itemId: match.candidate.id, line }
    : { kind: 'ask', itemId: match.candidate.id, line, name: match.candidate.name };
}

/**
 * Add to list: one item, `quantity` purchases, and the package as the card has it: one
 * container's size with `packCount` containers for a multipack ("3 x 150 g" is 3 of 150 g, shown
 * "3 × 150 g"; never collapsed to a total, never the quantity), or, when no size can hold it, the
 * package text marked unresolved (`keepUnresolved`). `choice`: the answer to
 * the matcher (`merge` one more of the matched item, `new` a separate item); a sure match
 * merges into its item by its id.
 */
export function listInput(
  draft: ScanCardDraft,
  listId: string,
  match: ListMatch,
  choice?: 'merge' | 'new',
  photo?: { imageUrl: string; imagePath?: string } | null,
): CardListInput {
  const input: CardListInput = { listId, name: cleanName(draft.name), quantity: draft.quantity, barcode: draft.barcode };
  const info = cardPackage(draft);
  if (info && info.size && (info.count === 1 || packCountOf(info.count))) {
    input.size = info.size.amount;
    input.sizeUnit = info.size.unit;
    if (info.count > 1) input.packCount = info.count;
  } else {
    // "100 cups", "Pack of 500", "6 cans", "Pack of 5000": no size the item can hold, kept as written.
    keepUnresolved(input, draft);
  }
  const imageUrl = photo?.imageUrl ?? draft.photo;
  if (imageUrl) input.imageUrl = imageUrl;
  if (draft.aisle) input.aisle = draft.aisle;
  if (match.kind === 'same' && choice !== 'new') input.mergeInto = match.itemId;
  else if (match.kind === 'ask' && choice === 'merge') input.mergeInto = match.itemId;
  else if (match.kind === 'ask' || choice === 'new') input.forceNew = true;
  const remember = rememberOf(draft, photo);
  if (remember) input.remember = remember;
  return input;
}

/**
 * A card's Add to list with no aisle, sent while online, asks the server to save a new item as
 * pending for this phone's AI sort (`categorize: 'later'`, as the scan add always did); offline it
 * keeps the list's fallback aisle. The wall tablet's scan card never asks (AI aisles on a tablet are the
 * kitchen quick add's, SH3-24).
 */
export function withLateSort(input: CardListInput, online: boolean): CardListInput {
  return !input.aisle && online ? { ...input, categorize: 'later' } : input;
}

/** The new items an add answer saved as pending for the caller's AI sort. */
export function pendingSortItems(data: unknown): Array<{ itemId: string; name: string }> {
  const items = (data as { status?: unknown; items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  return (items as Array<{ itemId?: unknown; name?: unknown; created?: unknown; pendingCategory?: unknown }>)
    .filter((item) => item.created === true && item.pendingCategory === true && typeof item.itemId === 'string' && typeof item.name === 'string')
    .map((item) => ({ itemId: item.itemId as string, name: item.name as string }));
}

/**
 * The list addition without a photo the server would refuse (a saved product's photo from an
 * older source, EH-23): the item is added without it rather than not at all.
 */
export function withAcceptedPhoto(input: CardListInput, householdId: string): CardListInput {
  if (!input.imageUrl || photoUrlAcceptedOnCreate(householdId, input.imageUrl)) return input;
  const { imageUrl: _dropped, ...rest } = input;
  void _dropped;
  return rest;
}

/**
 * An edit to a product the library already holds (its name, shelf, aisle or package text), as a
 * correction (`library.update`), or null when nothing changed. The scan card sends it beside
 * the action; on a wall tablet a correction is PIN level, and the action goes through without it.
 */
export function cardCorrection(draft: ScanCardDraft): LibraryCorrection | null {
  if (draft.source !== 'library' || !draft.saved) return null;
  const correction: LibraryCorrection = { barcode: draft.barcode };
  // Only a name the person changed: a saved name longer than the card sends (a legacy one, up to
  // the library's own limit) is not corrected by a tap that left it alone.
  const name = cleanName(draft.name);
  const edited = draft.name.replace(/\s+/g, ' ').trim() !== draft.saved.name.replace(/\s+/g, ' ').trim();
  if (edited && name && name !== draft.saved.name) correction.name = name;
  if (draft.shelf !== draft.saved.shelf) correction.location = draft.shelf;
  if ((draft.aisle ?? null) !== (draft.saved.aisle ?? null)) correction.category = draft.aisle ?? null;
  const packageText = cleanText(draft.packageText);
  if ((packageText || null) !== (draft.saved.packageText ?? null)) correction.packageText = packageText || null;
  return Object.keys(correction).length > 1 ? correction : null;
}

// --- What this device remembers --------------------------------------------------------------

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** The shelf last used on this device's scan card (not household data). */
export const LAST_SHELF_KEY = 'homehub.scanCard.lastShelf';

export function readLastShelf(storage: KeyValueStorage | null): CardShelf | null {
  try {
    return asShelf(storage?.getItem(LAST_SHELF_KEY) ?? null);
  } catch {
    return null;
  }
}

export function rememberLastShelf(storage: KeyValueStorage | null, shelf: CardShelf): void {
  try {
    storage?.setItem(LAST_SHELF_KEY, shelf);
  } catch {
    // Storage blocked: the Pantry next time.
  }
}
