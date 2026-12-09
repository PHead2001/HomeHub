/**
 * Pantry v2 (audit 17.3, SH-23a, SH-22, SH-29, SH-10a/b): pure helpers for the
 * one-document-per-batch pantry. No Firebase imports, so they are unit tested
 * directly (tests/unit/pantry-batches.test.ts).
 *
 * A batch is one document: `packages` (how many), `packageSize` (the size of one
 * package in `unit`, or null), `unit`, `location` and a date-only `expiryDate` in
 * the household's zone. Two batches with a different merge key (nameKey +
 * location + packageSize + unit + expiryDate) never merge, so quantities never
 * mix across units, sizes or expiry dates. The tile groups a product's batches
 * (same name on one shelf) and "used up" removes ONE package from the
 * soonest-expiring batch; it never subtracts 1 from a measured amount.
 *
 * Documents written before v2 (`quantity` + an ISO `expiryDate`) are read through
 * `readPantryBatch`, and new writes dual-write `quantity` (`legacyQuantity`) so an
 * older page still open somewhere shows something sensible.
 */

import { formatQuantity, unitForCount } from '@/lib/quantity';
import { addDays, diffDays, isDayString, localDay, localMinutes, safeTimeZone, toDay } from '../../../functions/src/shared/calendar';
import type { PantryItemLocation, PantryItemUnit } from '@/lib/types';
import { pantryItemUnitCategories } from '../types';
import { itemNameKey } from './items';
import { storedPackageText } from './scan';
import { KEEP_PAGE_OPEN } from '../scanner/copy';
import { eligibleGroceryLists, resolveGroceryDestination } from './destination';
import type { SaveState } from './save-status';

export const PANTRY_SCHEMA_VERSION = 2;
export const MAX_PACKAGES = 10_000;
export const MAX_PACKAGE_SIZE = 100_000;
/** An empty batch is deleted only once nobody has touched it for this long (an Undo or a +1 may still come). */
export const EMPTY_BATCH_GRACE_MS = 60_000;
/** How long the Undo of a used-up tap is offered (SH-29c). */
export const USED_UP_UNDO_MS = 10_000;

const LOCATIONS: readonly PantryItemLocation[] = ['Pantry', 'Fridge', 'Freezer'];
const COUNT_UNITS = new Set<string>(pantryItemUnitCategories.Count);
const ALL_UNITS = new Set<string>([
  ...pantryItemUnitCategories.Weight, ...pantryItemUnitCategories.Volume, ...pantryItemUnitCategories.Count,
]);

/** Counted units (items, cans, ...) hold whole packages; weights and volumes are measured. */
export const isCountUnit = (unit: string): boolean => COUNT_UNITS.has(unit);

export type PantryBatch = {
  id: string;
  name: string;
  nameKey: string;
  location: PantryItemLocation;
  unit: PantryItemUnit;
  /** Number of packages; 0 means used up (hidden, then deleted). */
  packages: number;
  /** Size of one package in `unit`, or null when unknown / not meaningful (count units). */
  packageSize: number | null;
  /** Date-only `yyyy-MM-dd` in the household zone, or null. */
  expiryDate: string | null;
  barcode: string | null;
  /**
   * The scanned package as written when it was not understood ("100 cups"; stored with
   * `packageUnresolved: true`, SH3-22), or null. Shown beside the amount; part of the merge key.
   */
  packageText: string | null;
  /** True when the stored document is still the pre-v2 shape (no `packages`). */
  legacy: boolean;
  /**
   * True for a legacy measured document whose `quantity` is above
   * `MAX_PACKAGE_SIZE`, so it cannot be one package of that size. It is not empty
   * stock: `packages` reads 0 (nothing to use) but the batch is shown with
   * `repairAmount`, never deleted by the idle cleanup, never chosen by "used
   * one" or "One more", and changed only by editing it.
   */
  needsRepair: boolean;
  /** The stored amount of a `needsRepair` batch (its legacy `quantity`), else null. */
  repairAmount: number | null;
  /**
   * Shown by this page's pending overlay (EH-23, pantry-pending-ops.ts): this person's change is
   * laid over the batch and not on the server yet. `pendingRow`: a batch an add made that the
   * server has not created yet (its id is not a Firestore id; it cannot be changed yet).
   */
  pendingSync?: true;
  pendingRow?: true;
  /** Last write time in ms, or null when unknown (pending server timestamp, legacy document). */
  updatedAtMs: number | null;
};

const finiteNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const timestampMs = (value: unknown): number | null => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'object' && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
};

const clampPackages = (value: number) => Math.min(MAX_PACKAGES, Math.max(0, value));
const validSize = (value: number | null) => (value !== null && value > 0 && value <= MAX_PACKAGE_SIZE ? value : null);

/**
 * Reads any stored pantry document as a v2 batch. Legacy documents derive their
 * values: a counted unit's `quantity` is the package count (`packageSize` null);
 * a measured unit's `quantity` is the size of one package (`packages` 1, or 0
 * when the quantity was 0). A legacy ISO expiry becomes its day in the household
 * zone (it was saved as the instant of local midnight).
 */
export function readPantryBatch(id: string, data: Record<string, unknown> | null | undefined, timeZone?: string | null): PantryBatch {
  const zone = safeTimeZone(timeZone);
  const record = data ?? {};
  const name = typeof record.name === 'string' ? record.name : '';
  const unit = (typeof record.unit === 'string' && ALL_UNITS.has(record.unit) ? record.unit : 'items') as PantryItemUnit;
  const location = (LOCATIONS as readonly unknown[]).includes(record.location) ? record.location as PantryItemLocation : 'Pantry';
  const storedPackages = finiteNumber(record.packages);
  const legacy = storedPackages === null;
  let packages: number;
  let packageSize: number | null;
  let repairAmount: number | null = null;
  if (!legacy) {
    packages = clampPackages(storedPackages);
    packageSize = validSize(finiteNumber(record.packageSize));
  } else {
    const quantity = Math.max(0, finiteNumber(record.quantity) ?? 0);
    if (isCountUnit(unit)) {
      // Not clamped: a legacy count above 10,000 is read in full, and its first
      // change splits it across batches (`planLegacyUpgrade`), so nothing is lost.
      packages = quantity;
      packageSize = null;
    } else {
      packageSize = validSize(quantity);
      packages = packageSize === null ? 0 : 1;
      if (quantity > MAX_PACKAGE_SIZE) repairAmount = quantity;
    }
  }
  return {
    id,
    name,
    nameKey: itemNameKey(name),
    location,
    unit,
    packages,
    packageSize,
    expiryDate: toDay(record.expiryDate, zone),
    barcode: typeof record.barcode === 'string' && record.barcode ? record.barcode : null,
    packageText: storedPackageText(record.packageText),
    legacy,
    needsRepair: repairAmount !== null,
    repairAmount,
    updatedAtMs: timestampMs(record.updatedAt),
  };
}

/**
 * True for a used-up v2 batch (stored `packages` of 0 or less): hidden on the
 * Inventory tab and kept stored until an online member's idle-delete removes it
 * (regular members have no `shopping.delete`). Summaries that count stock (the
 * dashboard's `computePantryFacts`, the AI overview facts) skip it. A legacy
 * document (no numeric `packages`, the same test as `readPantryBatch`) is never
 * used up here: it keeps counting as before.
 */
export function isUsedUpPantryDoc(data: Record<string, unknown> | null | undefined): boolean {
  const packages = finiteNumber(data?.packages);
  return packages !== null && packages <= 0;
}

/**
 * Splits a package count into batches of at most `MAX_PACKAGES` each (the rules'
 * limit per batch), so a large purchase (shopping allows up to 100,000, and a
 * handoff combines same-name purchases) is stored in full instead of being
 * clamped to 10,000. `splitPackages(25_000)` is `[10_000, 10_000, 5_000]`.
 */
export function splitPackages(total: number): number[] {
  const whole = Math.max(0, Math.round(total));
  const parts: number[] = [];
  for (let left = whole; left > 0; left -= MAX_PACKAGES) parts.push(Math.min(MAX_PACKAGES, left));
  return parts;
}

/**
 * How `add` packages land when they merge into a batch that already holds
 * `currentPackages`: as many as fit under `MAX_PACKAGES` go to that batch
 * (`toTarget`, possibly 0), the rest become new batches (`newBatches`, each at
 * most `MAX_PACKAGES`). Nothing is dropped.
 */
export function fillBatch(add: number, currentPackages: number): { toTarget: number; newBatches: number[] } {
  const whole = Math.max(0, Math.round(add));
  const headroom = Math.max(0, MAX_PACKAGES - Math.max(0, currentPackages));
  const toTarget = Math.min(whole, headroom);
  return { toTarget, newBatches: splitPackages(whole - toTarget) };
}

/** The `quantity` a v2 write also stores, for older pages: packages for counted units, the package size for measured ones. */
export function legacyQuantity(batch: Pick<PantryBatch, 'unit' | 'packages' | 'packageSize'>): number {
  if (isCountUnit(batch.unit)) return batch.packages;
  return batch.packageSize ?? batch.packages;
}

export type PantryMergeFields = Pick<PantryBatch, 'nameKey' | 'location' | 'packageSize' | 'unit' | 'expiryDate'> & { packageText?: string | null };

/** Batches with the same key are the same stock and merge; any difference keeps them apart (SH-23a). */
export function pantryMergeKey(batch: PantryMergeFields): string {
  const key: unknown[] = [batch.nameKey, batch.location, batch.packageSize ?? null, batch.unit, batch.expiryDate ?? null];
  // A package kept as written (SH3-22) is its own stock: "100 cups" never merges into plain items.
  if (batch.packageText) key.push(batch.packageText);
  return JSON.stringify(key);
}

/**
 * The existing batch a new one merges into: same merge key. Prefers a batch that
 * still has stock and room below `MAX_PACKAGES`, then one with room (an empty
 * one), and only then a full one (the add then goes to new batches: `planMergeAdd`).
 */
export function findPantryMergeTarget<T extends PantryBatch>(batches: readonly T[], incoming: PantryMergeFields): T | undefined {
  const key = pantryMergeKey(incoming);
  const matches = batches.filter((batch) => !batch.needsRepair && pantryMergeKey(batch) === key);
  return matches.find((batch) => batch.packages > 0 && batch.packages < MAX_PACKAGES)
    ?? matches.find((batch) => batch.packages < MAX_PACKAGES)
    ?? matches[0];
}

export type PantryMergeDecision =
  /** Add the packages to `target`, the batch as just re-read (inside the transaction). */
  | { kind: 'merge'; target: PantryBatch }
  /** Create a separate batch: offline, the target is gone, or its merge key changed. */
  | { kind: 'create' };

/**
 * Whether adding stock still merges into the batch the form matched (SH-23a). The
 * match was made from what was on screen; another member may since have changed
 * that batch's name, shelf, package size, unit or expiry, or deleted it. Online,
 * the caller re-reads the target inside a transaction and passes it as `stored`;
 * the packages merge only while its merge key still equals the incoming one.
 * Offline nothing can be verified (a queued increment would credit whatever the
 * batch has become by the time it syncs), so a separate batch is created; two
 * batches with the same key are shown on one tile anyway.
 */
export function decidePantryMerge({
  offline, targetId, stored, incoming, timeZone,
}: {
  offline: boolean;
  targetId: string;
  /** The target as read now, or null/undefined when it is missing or could not be read. */
  stored: Record<string, unknown> | null | undefined;
  incoming: PantryMergeFields;
  timeZone?: string | null;
}): PantryMergeDecision {
  if (offline || !stored) return { kind: 'create' };
  const target = readPantryBatch(targetId, stored, timeZone);
  if (!target.nameKey || target.needsRepair || pantryMergeKey(target) !== pantryMergeKey(incoming)) return { kind: 'create' };
  return { kind: 'merge', target };
}

/** A product on one shelf: the batches of one name in one location, shown as one tile. */
export type PantryProduct = {
  /** `nameKey|location`: stable across batches, used for the tile. */
  key: string;
  name: string;
  nameKey: string;
  location: PantryItemLocation;
  /** Visible batches (packages > 0), soonest expiry first. */
  batches: PantryBatch[];
  /** Total packages across the visible batches. */
  totalPackages: number;
  /** The soonest expiry among the visible batches, or null. */
  nextExpiry: string | null;
};

/** Soonest expiry first; undated batches last; then smaller batches, then id (stable). */
export function compareBatchesForUse(a: PantryBatch, b: PantryBatch): number {
  if (a.expiryDate !== b.expiryDate) {
    if (a.expiryDate === null) return 1;
    if (b.expiryDate === null) return -1;
    return a.expiryDate < b.expiryDate ? -1 : 1;
  }
  if (a.packages !== b.packages) return a.packages - b.packages;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Groups visible batches (packages > 0, or `needsRepair`) into products, sorted
 * by name. Empty batches are hidden; a batch that needs repair is shown (it is
 * not empty) but adds nothing to `totalPackages`.
 */
export function groupPantryBatches(batches: readonly PantryBatch[]): PantryProduct[] {
  const groups = new Map<string, PantryProduct>();
  for (const batch of batches) {
    if ((batch.packages <= 0 && !batch.needsRepair) || !batch.nameKey) continue;
    const key = `${batch.nameKey}|${batch.location}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, name: batch.name, nameKey: batch.nameKey, location: batch.location, batches: [], totalPackages: 0, nextExpiry: null };
      groups.set(key, group);
    }
    group.batches.push(batch);
    group.totalPackages += batch.packages;
  }
  const products = [...groups.values()];
  for (const product of products) {
    product.batches.sort(compareBatchesForUse);
    product.nextExpiry = product.batches.find((batch) => batch.expiryDate !== null)?.expiryDate ?? null;
  }
  return products.sort((a, b) => a.name.localeCompare(b.name) || a.location.localeCompare(b.location));
}

/** The batch "used one" takes a package from: the soonest-expiring batch that still has stock (never one that needs repair). */
export function chooseUsedUpBatch(batches: readonly PantryBatch[]): PantryBatch | undefined {
  return [...batches].filter((batch) => batch.packages > 0 && !batch.needsRepair).sort(compareBatchesForUse)[0];
}

/** The batch "One more" adds to: the soonest batch that does not need repair. */
export function chooseAddOneBatch(batches: readonly PantryBatch[]): PantryBatch | undefined {
  return [...batches].filter((batch) => !batch.needsRepair).sort(compareBatchesForUse)[0];
}

export type AddOnePlan =
  /** Add the package to `batch` (an increment, or a legacy upgrade that splits above 10,000). */
  | { kind: 'increment'; batch: PantryBatch }
  /**
   * The soonest batch is full (10,000, the rules' limit per batch) and no batch
   * with the same merge key has room: add one package as a merge into `full`
   * (`saveBatch`), which re-checks it and creates an overflow batch of the same
   * product (same shelf, size, unit and expiry) when it is still full.
   */
  | { kind: 'create'; full: PantryBatch; input: PantryBatchInput };

/**
 * Where "One more" puts its package: the soonest batch (`chooseAddOneBatch`)
 * while it has room below `MAX_PACKAGES` (or is a legacy document, whose
 * upgrade splits a large count), else a batch with the same merge key that has
 * room, else a new overflow batch. A full batch never receives an increment the
 * rules would refuse.
 */
export function planAddOne(batches: readonly PantryBatch[]): AddOnePlan | undefined {
  const soonest = chooseAddOneBatch(batches);
  if (!soonest) return undefined;
  if (soonest.legacy || soonest.packages < MAX_PACKAGES) return { kind: 'increment', batch: soonest };
  const sibling = findPantryMergeTarget(batches, soonest);
  if (sibling && sibling.packages < MAX_PACKAGES) return { kind: 'increment', batch: sibling };
  return {
    kind: 'create',
    full: soonest,
    input: {
      name: soonest.name,
      location: soonest.location,
      unit: soonest.unit,
      packages: 1,
      packageSize: soonest.packageSize,
      expiryDate: soonest.expiryDate,
      barcode: soonest.barcode,
      // The overflow batch is the same stock: an unresolved package (SH3-22) goes with it, so
      // it keeps the merge key and the package as written.
      ...(soonest.packageText ? { packageText: soonest.packageText } : {}),
    },
  };
}

export type UsedUpOutcome = {
  batch: PantryBatch;
  /** Packages left across the product after this tap. */
  remaining: number;
  /** D-8: the product reached zero, so ask "Add to list?" (Add / Not now). Nothing is added without the tap. */
  askAddToList: boolean;
};

/** What one "used one" tap does to a product, or null when nothing is left to use. */
export function usedUpOutcome(product: Pick<PantryProduct, 'batches'>): UsedUpOutcome | null {
  const batch = chooseUsedUpBatch(product.batches);
  if (!batch) return null;
  const total = product.batches.reduce((sum, entry) => sum + (entry.needsRepair ? 0 : Math.max(0, entry.packages)), 0);
  const remaining = Math.max(0, total - 1);
  return { batch, remaining, askAddToList: remaining === 0 };
}

export type PackageChangeToast = {
  title: string;
  description: string;
  /** Whether the toast carries Undo: only once the server has acknowledged the change. */
  offerUndo: boolean;
};

/**
 * The toast after a "used one" / "Out of this" change (SH-29c, EH-23). Since the
 * page sends these to the server operations through the person's offline queue,
 * Undo is offered for every one: applied (`'saved'`), waiting on this device
 * (`'queued'`) or held by this page only (`'page'`, a browser without
 * IndexedDB). It is safe offline because the Undo is no independent increment: a
 * change never sent is removed from the queue, and a sent one is taken back by the
 * server's compare-and-revert Undo only while the batch still holds what that
 * change left (a refused or changed one is not undone, and says so). The page's
 * own transaction for an older batch answers only `'saved'`.
 */
export function packageChangeToast(outcome: 'saved' | 'queued' | 'page', title: string, description: string): PackageChangeToast {
  if (outcome === 'saved') return { title, description, offerUndo: true };
  if (outcome === 'page') return { title: 'Waiting to send', description: `${title}. ${description} ${KEEP_PAGE_OPEN}`, offerUndo: true };
  return {
    title: 'Saved on this device',
    description: `${title}. ${description} It syncs when you are back online; Undo takes it back if nothing changed meanwhile.`,
    offerUndo: true,
  };
}

/**
 * Whether a used-up batch may be deleted: no packages left and nobody touched it
 * in the last minute. A batch that needs repair is never empty stock, so never.
 */
export function shouldDeleteEmptyBatch(batch: Pick<PantryBatch, 'packages' | 'updatedAtMs'> & Partial<Pick<PantryBatch, 'needsRepair'>>, nowMs: number): boolean {
  if (batch.packages > 0 || batch.needsRepair) return false;
  return batch.updatedAtMs === null || nowMs - batch.updatedAtMs >= EMPTY_BATCH_GRACE_MS;
}

// --- Household-zone days (SH-10a/b, D-6) ------------------------------------

/** Today in the household's zone (`yyyy-MM-dd`). */
export function householdToday(now: Date, timeZone?: string | null): string {
  return localDay(now, safeTimeZone(timeZone));
}

/** Milliseconds until the next household midnight (at least one second), for re-keying "today". */
export function msUntilHouseholdMidnight(now: Date, timeZone?: string | null): number {
  const minutes = localMinutes(now, safeTimeZone(timeZone));
  const msIntoMinute = now.getSeconds() * 1000 + now.getMilliseconds();
  return Math.max(1000, (24 * 60 - minutes) * 60_000 - msIntoMinute);
}

/**
 * The calendar day a date picker selected, as `yyyy-MM-dd`. The picker hands back
 * the device's local midnight of the chosen day, so its local calendar fields are
 * the day itself. Never `toISOString()`, which is a day late every evening in Texas.
 */
export function dayFromPicker(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The device-local Date a date picker shows for a stored day (inverse of `dayFromPicker`). */
export function pickerDateForDay(day: string | null | undefined): Date | undefined {
  if (!day || !isDayString(day)) return undefined;
  const [year, month, date] = day.split('-').map(Number);
  const local = new Date(year, month - 1, date);
  // "2026-11-31" would roll over to Dec 1: not a real day.
  return local.getMonth() === month - 1 && local.getDate() === date ? local : undefined;
}

/** Adds calendar months to a day, clamped to the end of a shorter month (Jan 31 + 1 mo = Feb 28/29). */
export function addMonthsToDay(day: string, months: number): string {
  const [year, month, date] = day.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date, lastDay));
  return target.toISOString().slice(0, 10);
}

export type ExpiryChip = '3d' | '1w' | '1mo' | 'freezer3mo';

export const EXPIRY_CHIPS: readonly { id: ExpiryChip; label: string }[] = [
  { id: '3d', label: '+3 d' },
  { id: '1w', label: '+1 w' },
  { id: '1mo', label: '+1 mo' },
  { id: 'freezer3mo', label: 'Freezer +3 mo' },
];

/** The expiry a quick chip sets, counted from the household's today. */
export function expiryFromChip(chip: ExpiryChip, now: Date, timeZone?: string | null): string {
  const today = householdToday(now, timeZone);
  switch (chip) {
    case '3d': return addDays(today, 3);
    case '1w': return addDays(today, 7);
    case '1mo': return addMonthsToDay(today, 1);
    case 'freezer3mo': return addMonthsToDay(today, 3);
  }
}

/** Days from the household's today to an expiry (date-only or legacy ISO); negative once past. */
export function daysUntilDay(expiryDate: string | null | undefined, today: string, timeZone?: string | null): number | null {
  const day = toDay(expiryDate, safeTimeZone(timeZone));
  return day === null ? null : diffDays(day, today);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Short expiry for a tile: "expired", "today", "tomorrow", "Fri", "next Fri", or "Mar 4". */
export function shortExpiryLabel(day: string, today: string): string {
  const days = diffDays(day, today);
  if (days < 0) return 'expired';
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  const date = new Date(`${day}T00:00:00Z`);
  const weekday = WEEKDAYS[date.getUTCDay()];
  if (days < 7) return weekday;
  if (days < 14) return `next ${weekday}`;
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

/**
 * Rounds an amount for display or the recipe flow without losing small values:
 * two decimals from 1 up, three significant digits below 1 (0.004 stays 0.004,
 * 0.12345 becomes 0.123), so a valid tiny package never reads as 0.
 */
export function roundAmount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? Math.round(value * 100) / 100 : Number(value.toPrecision(3));
}

const formatAmount = (value: number) => String(roundAmount(value));

/** Units a recipe total below 1 kg or 1 L is restated in before rounding (0.004 kg is 4 g, 0.002 L is 2 ml). */
const SMALLER_UNIT: Partial<Record<PantryItemUnit, { unit: PantryItemUnit; factor: number }>> = {
  kg: { unit: 'g', factor: 1000 },
  L: { unit: 'ml', factor: 1000 },
};

const restateSmall = (quantity: number, unit: PantryItemUnit): { quantity: number; unit: PantryItemUnit } => {
  const smaller = SMALLER_UNIT[unit];
  return smaller && quantity > 0 && quantity < 1 ? { quantity: quantity * smaller.factor, unit: smaller.unit } : { quantity, unit };
};


/**
 * One batch's amount: "3 cans", "2 × 450 g", or "1 pack (g)" when a measured
 * size is unknown; a batch that needs repair says so with its stored amount.
 */
export function batchAmountLabel(batch: Pick<PantryBatch, 'packages' | 'packageSize' | 'unit'> & Partial<Pick<PantryBatch, 'needsRepair' | 'repairAmount' | 'packageText'>>): string {
  if (batch.needsRepair) return `${batch.repairAmount ?? '?'} ${batch.unit}, too large for one package: edit to fix`;
  // A package kept as written (SH3-22): "1 item (100 cups)".
  if (batch.packageText) return `${batchAmountLabel({ packages: batch.packages, packageSize: batch.packageSize, unit: batch.unit })} (${batch.packageText})`;
  const count = formatAmount(batch.packages);
  // "1 item", "3 cans" (SH3-16, the shared formatter).
  if (isCountUnit(batch.unit)) return formatQuantity(batch.packages, batch.unit, count);
  if (batch.packageSize !== null) return `${count} × ${formatAmount(batch.packageSize)} ${batch.unit}`;
  return `${formatQuantity(batch.packages, 'packs', count)} (${batch.unit})`;
}

/** Larger units a repair edit restates an oversized amount in (150,000 g is 150 kg). */
const LARGER_UNIT: Partial<Record<PantryItemUnit, { unit: PantryItemUnit; factor: number }>> = {
  g: { unit: 'kg', factor: 1000 },
  ml: { unit: 'L', factor: 1000 },
};

/**
 * The form values a repair edit of a `needsRepair` batch starts with: always 1
 * package (never 0, which would store no stock and let the cleanup delete it) and,
 * when the stored amount converts cleanly to a larger unit within one package's
 * limit (g to kg, ml to L), that unit and size; otherwise the stored unit with no
 * size, which the member must enter (`repairEditError`).
 */
export function repairEditPrefill(batch: Pick<PantryBatch, 'unit' | 'repairAmount'>): { packages: number; unit: PantryItemUnit; packageSize: number | null } {
  const larger = LARGER_UNIT[batch.unit];
  const amount = batch.repairAmount;
  if (larger && amount !== null && amount > 0) {
    const converted = amount / larger.factor;
    if (validSize(converted) !== null) return { packages: 1, unit: larger.unit, packageSize: converted };
  }
  return { packages: 1, unit: batch.unit, packageSize: null };
}

export const REPAIR_PACKAGES_MESSAGE = 'Keep at least 1 package: this item still has stock.';
export const REPAIR_SIZE_MESSAGE = `Enter the size of one package, above 0 and up to ${MAX_PACKAGE_SIZE}.`;

/**
 * Why a repair edit cannot be saved yet, or null when it can: it needs at least
 * one package and, for a weight or volume, a valid size of one package, so
 * correcting the size can never store zero stock.
 */
export function repairEditError(values: { packages: number; unit: string; packageSize: string }): { field: 'packages' | 'packageSize'; message: string } | null {
  if (!(Number(values.packages) >= 1)) return { field: 'packages', message: REPAIR_PACKAGES_MESSAGE };
  if (!isCountUnit(values.unit)) {
    const size = values.packageSize.trim() === '' ? null : Number(values.packageSize);
    if (validSize(size !== null && Number.isFinite(size) ? size : null) === null) return { field: 'packageSize', message: REPAIR_SIZE_MESSAGE };
  }
  return null;
}

/** A tile's summary: each batch's amount with its expiry ("2 × 450 g · next Fri, 1 × 450 g"). */
export function productSummary(product: Pick<PantryProduct, 'batches'>, today: string): string {
  return product.batches
    .map((batch) => batch.expiryDate ? `${batchAmountLabel(batch)} · ${shortExpiryLabel(batch.expiryDate, today)}` : batchAmountLabel(batch))
    .join(', ');
}

/**
 * One line of stock sent to the recipe flow. `unit` is free text there (a stored
 * unit, or a pack label). `expiresOn` is the soonest expiry (date-only, household
 * day) among the batches in this line, and `expiresInDays` the days from the
 * household's today to it (0 = today); both null when no batch has an expiry.
 */
export type RecipeStockItem = {
  name: string;
  quantity: number;
  unit: string;
  expiresOn: string | null;
  expiresInDays: number | null;
};

/** The recipe flow accepts at most this many stock lines. */
export const RECIPE_MAX_ITEMS = 60;

/** The recipe unit for packages of a measured product whose size is unknown: "packs of unknown size (g)". */
export const unknownSizeRecipeUnit = (unit: PantryItemUnit, packages: number) =>
  `${unitForCount(packages, 'packs')} of unknown size (${unit})`;

const soonerDay = (a: string | null, b: string | null) => (a === null ? b : b === null ? a : a < b ? a : b);

/**
 * Stock a recipe may use (SH-27e, SH-31a), soonest expiry first. Left out:
 * used-up batches (no packages), batches that need repair (their amount is not
 * usable stock until edited) and expired batches (expiry before the household's
 * today; a batch expiring today is still offered). Counted units send the package
 * count; measured units with a known size send packages × size, summed per unit.
 * A measured batch with no package size has no amount in its unit, so its
 * packages are sent as their own line ("2 packs of unknown size (g)") and never
 * added to, or passed off as, grams or litres. Amounts keep their precision: a
 * total below 1 kg or 1 L is restated in g or ml, then joined with any g/ml line
 * and rounded by `roundAmount` (0.004 kg of yeast is sent as 4 g, never 0),
 * capped at the recipe flow's 100,000. Each line carries the soonest expiry of
 * its batches; lines are ordered by it (undated last, then by name) and cut to
 * the flow's 60 lines, so what is about to go off is always sent.
 */
export function usableRecipeItems(products: readonly PantryProduct[], today: string): RecipeStockItem[] {
  const items: RecipeStockItem[] = [];
  const line = (name: string, quantity: number, unit: string, expiresOn: string | null) => {
    items.push({ name, quantity, unit, expiresOn, expiresInDays: expiresOn === null ? null : Math.max(0, diffDays(expiresOn, today)) });
  };
  for (const product of products) {
    const measured = new Map<PantryItemUnit, { quantity: number; expiresOn: string | null }>();
    const unknownSize = new Map<PantryItemUnit, { quantity: number; expiresOn: string | null }>();
    const addTo = (map: typeof measured, unit: PantryItemUnit, quantity: number, expiresOn: string | null) => {
      const current = map.get(unit);
      map.set(unit, current
        ? { quantity: current.quantity + quantity, expiresOn: soonerDay(current.expiresOn, expiresOn) }
        : { quantity, expiresOn });
    };
    for (const batch of product.batches) {
      if (batch.packages <= 0 || batch.needsRepair || (batch.expiryDate !== null && batch.expiryDate < today)) continue;
      if (!isCountUnit(batch.unit) && batch.packageSize === null) {
        addTo(unknownSize, batch.unit, batch.packages, batch.expiryDate);
        continue;
      }
      const amount = isCountUnit(batch.unit) ? batch.packages : batch.packages * batch.packageSize!;
      addTo(measured, batch.unit, amount, batch.expiryDate);
    }
    // A small kg/L total is restated in g/ml first, then joined with any g/ml line, then rounded.
    const lines = new Map<PantryItemUnit, { quantity: number; expiresOn: string | null }>();
    for (const [unit, entry] of measured) {
      const restated = restateSmall(entry.quantity, unit);
      addTo(lines, restated.unit, restated.quantity, entry.expiresOn);
    }
    for (const [unit, entry] of lines) line(product.name, Math.min(MAX_PACKAGE_SIZE, roundAmount(entry.quantity)), unit, entry.expiresOn);
    for (const [unit, entry] of unknownSize) {
      const quantity = Math.min(MAX_PACKAGE_SIZE, roundAmount(entry.quantity));
      line(product.name, quantity, unknownSizeRecipeUnit(unit, quantity), entry.expiresOn);
    }
  }
  // Stable sort: products arrive by name, so equal expiries keep name order.
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const x = a.item.expiresOn;
      const y = b.item.expiresOn;
      if (x !== y) {
        if (x === null) return 1;
        if (y === null) return -1;
        return x < y ? -1 : 1;
      }
      return a.index - b.index;
    })
    .slice(0, RECIPE_MAX_ITEMS)
    .map(({ item }) => item);
}

// --- Where "Put on a shopping list" goes (SH-6, SH3-15) ------------------

export type GroceryListChoice<T> =
  /** No Grocery list: create "Groceries" and add to it. */
  | { kind: 'create' }
  /** Exactly one Grocery list: add straight to it (one tap). */
  | { kind: 'direct'; list: T }
  /** Several: show the picker, preselecting the shared destination (`resolveGroceryDestination`). */
  | { kind: 'pick'; lists: T[]; preselectId: string };

/**
 * Where "Put on a shopping list" (SH-6) and the zero prompt's Add go.
 * `preferredId` is the shared destination resolver's answer (the household
 * default, else the Grocery list used most recently by anyone); the picker opens
 * on it, else on the resolver's own tie-break (the first by name).
 */
export function groceryListChoice<T extends { id: string; name: string; type?: string }>(
  lists: readonly T[],
  preferredId?: string | null,
): GroceryListChoice<T> {
  const grocery = eligibleGroceryLists(lists);
  if (grocery.length === 0) return { kind: 'create' };
  if (grocery.length === 1) return { kind: 'direct', list: grocery[0] };
  const preselect = resolveGroceryDestination({ lists: grocery, explicitId: preferredId }).list ?? grocery[0];
  return { kind: 'pick', lists: grocery, preselectId: preselect.id };
}

// --- Write shapes (no Firebase types; the writer adds increments and server time) ---

export type PantryBatchInput = {
  name: string;
  location: PantryItemLocation;
  unit: PantryItemUnit;
  packages: number;
  packageSize: number | null;
  expiryDate: string | null;
  barcode?: string | null;
  /** The scanned package as written when it was not understood (SH3-22): stored with `packageUnresolved: true`. */
  packageText?: string | null;
};

/** The longest pantry item name (the recipe flow accepts no more; the rules enforce it). */
export const PANTRY_NAME_MAX = 120;

/**
 * A pantry name as stored: whitespace collapsed, trimmed, and cut to
 * `PANTRY_NAME_MAX` UTF-16 units (never leaving half of a surrogate pair), so a
 * longer shopping item name still saves when it moves to the pantry.
 */
export function clampPantryName(raw: string): string {
  let name = raw.replace(/\s+/g, ' ').trim();
  if (name.length <= PANTRY_NAME_MAX) return name;
  name = name.slice(0, PANTRY_NAME_MAX);
  if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1);
  return name.trimEnd();
}

/**
 * Whether an edit makes a batch's package structured (a weight or volume with a valid size of
 * one package), so the scanned package text kept as unresolved (SH3-22) no longer describes it
 * and is removed with the edit (`saveBatch`). An edit that leaves the package unstructured
 * (a count unit, or no size) keeps the text.
 */
export function editResolvesPackage(input: Pick<PantryBatchInput, 'unit' | 'packageSize'>): boolean {
  return !isCountUnit(input.unit) && validSize(input.packageSize) !== null;
}

/** The v2 fields of a batch, with the dual-written legacy `quantity`. Attribution and time are added by the writer. */
export function pantryBatchFields(input: PantryBatchInput) {
  const name = clampPantryName(input.name);
  const packages = clampPackages(Math.round(input.packages));
  const packageSize = isCountUnit(input.unit) ? null : validSize(input.packageSize);
  const expiryDate = input.expiryDate && isDayString(input.expiryDate) ? input.expiryDate : null;
  const fields = {
    name,
    nameKey: itemNameKey(name),
    location: input.location,
    unit: input.unit,
    packages,
    packageSize,
    expiryDate,
    quantity: legacyQuantity({ unit: input.unit, packages, packageSize }),
    schemaVersion: PANTRY_SCHEMA_VERSION,
  };
  const packageText = storedPackageText(input.packageText);
  return {
    ...fields,
    ...(input.barcode ? { barcode: input.barcode.slice(0, 128) } : {}),
    ...(packageText ? { packageText, packageUnresolved: true as const } : {}),
  };
}

/**
 * An online add merged into `targetPackages` (the target as re-read inside the
 * transaction) without passing the rules' `MAX_PACKAGES` per batch: the target
 * is filled up to 10,000 (`toTarget`, possibly 0) and the overflow becomes new
 * batches of the same product (`newBatches`, full fields, each at most 10,000).
 * Nothing is dropped.
 */
export function planMergeAdd(targetPackages: number, input: PantryBatchInput): {
  toTarget: number;
  newBatches: ReturnType<typeof pantryBatchFields>[];
} {
  const { toTarget, newBatches } = fillBatch(pantryBatchFields(input).packages, targetPackages);
  return { toTarget, newBatches: newBatches.map((packages) => pantryBatchFields({ ...input, packages })) };
}

/**
 * A package change the page refuses before writing anything, with a message
 * meant for the member (the toast shows `message` as is).
 */
export class PantryChangeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PantryChangeRefused';
  }
}

export const LEGACY_OFFLINE_MESSAGE = 'Connect to update this older item.';
export const NEEDS_REPAIR_MESSAGE = 'This item\'s amount is too large for one package. Edit it to fix the size first.';
export const NOTHING_LEFT_MESSAGE = 'There is nothing left of this item to use.';
export const BATCH_GONE_MESSAGE = 'This item was removed on another device.';
/** A change sent to the server against a batch someone changed meanwhile (the server left it to the page). */
export const CHANGED_ELSEWHERE_MESSAGE = 'This item changed on another device. Try again.';
/** A change aimed at stock this page added that the server has not created yet. */
/** Out of this on a product above 50 batches, refused after some parts went through. */
export const PARTLY_CHANGED_MESSAGE = 'Only part of it was changed: some of its stock was not, so it is still in the pantry.';
export const STILL_SAVING_MESSAGE = 'This item is still being saved. Try again in a moment.';

/** How many packages of a split legacy count the document itself keeps: the remainder, so undoing a "used one" still fits. */
const keptByDocument = (total: number) => (total <= 0 ? 0 : ((total - 1) % MAX_PACKAGES) + 1);

/**
 * The absolute fields that upgrade a legacy document while changing its package
 * count by `delta` (a legacy document has no `packages` to increment), computed
 * from the document as just re-read in the caller's transaction. Nothing is
 * lost: a total above 10,000 (a legacy count may be larger) is split, the
 * document keeping the remainder (1 to 10,000, so undoing a "used one" still
 * fits) and `newBatches` holding full 10,000-package batches of the same product,
 * written in the same transaction. Refuses (`PantryChangeRefused`) a batch that
 * needs repair and a change that would go below zero. Used only for the first
 * write to a pre-v2 document; the migration removes this case.
 */
export function planLegacyUpgrade(batch: PantryBatch, delta: number): {
  fields: ReturnType<typeof pantryBatchFields>;
  newBatches: ReturnType<typeof pantryBatchFields>[];
} {
  if (batch.needsRepair) throw new PantryChangeRefused(NEEDS_REPAIR_MESSAGE);
  const total = Math.round(batch.packages + delta);
  if (total < 0) throw new PantryChangeRefused(NOTHING_LEFT_MESSAGE);
  const kept = keptByDocument(total);
  const input: PantryBatchInput = {
    name: batch.name,
    location: batch.location,
    unit: batch.unit,
    packages: kept,
    packageSize: batch.packageSize,
    expiryDate: batch.expiryDate,
    barcode: batch.barcode,
  };
  return {
    fields: pantryBatchFields(input),
    newBatches: splitPackages(total - kept).map((packages) => pantryBatchFields({ ...input, packages })),
  };
}

/**
 * The most packages the add/edit form accepts: `MAX_PACKAGES`, or, when editing
 * a legacy count stored above that, its stored count, so the form never lowers
 * that stock on its own (the save splits it: `planBatchEdit`).
 */
export function editPackagesLimit(batch: Pick<PantryBatch, 'packages'> | null | undefined): number {
  return Math.max(MAX_PACKAGES, batch?.packages ?? 0);
}

/** The form's package stepper: one step, kept between 0 and `limit`. */
export function stepPackages(current: number, amount: number, limit: number): number {
  return Math.min(limit, Math.max(0, (Number.isFinite(current) ? current : 0) + amount));
}

/**
 * The writes for saving the edit form. A count up to 10,000 is the edited
 * document's alone. A larger count (a legacy count stored above 10,000 and kept
 * or lowered in the form) is split like `planLegacyUpgrade`: the document keeps
 * the remainder (1 to 10,000) and `newBatches` hold full 10,000-package batches
 * of the same product, written with it. Nothing is dropped.
 */
export function planBatchEdit(input: PantryBatchInput): {
  fields: ReturnType<typeof pantryBatchFields>;
  newBatches: ReturnType<typeof pantryBatchFields>[];
} {
  const total = Math.max(0, Math.round(input.packages));
  const kept = keptByDocument(total);
  return {
    fields: pantryBatchFields({ ...input, packages: kept }),
    newBatches: splitPackages(total - kept).map((packages) => pantryBatchFields({ ...input, packages })),
  };
}

export type PackageChangeRoute =
  /** A v2 batch: an `increment(delta)`, which queues offline and adds up across devices. */
  | { kind: 'increment' }
  /** A legacy batch, online: re-read it in a transaction and upgrade it from that read (`planLegacyUpgrade`). */
  | { kind: 'transaction' }
  /** Refused before writing: `message` is shown to the member. */
  | { kind: 'refuse'; message: string };

/**
 * How a package change on a batch is written (PR #129 review). A v2 batch takes
 * an increment. A legacy batch has no `packages` to increment, so it needs
 * absolute values; written from the screen, two devices' taps would both write
 * the same count (deducting one) and a stale offline device could overwrite
 * newer stock. So it is upgraded only online, inside a transaction that re-reads
 * the document; offline the change is refused with "Connect to update this
 * older item." A batch that needs repair is refused everywhere.
 */
export function packageChangeRoute(batch: Pick<PantryBatch, 'legacy' | 'needsRepair'>, offline: boolean): PackageChangeRoute {
  if (batch.needsRepair) return { kind: 'refuse', message: NEEDS_REPAIR_MESSAGE };
  if (!batch.legacy) return { kind: 'increment' };
  if (offline) return { kind: 'refuse', message: LEGACY_OFFLINE_MESSAGE };
  return { kind: 'transaction' };
}

/**
 * Whether undoing a change (`increment(-delta)` on the same document) is still
 * within the rules' 10,000 per batch, given the document's count right after
 * the change. False only when a legacy count above 10,000 was emptied at once.
 */
export function undoFits(packagesAfter: number, delta: number): boolean {
  return packagesAfter - delta <= MAX_PACKAGES;
}

/**
 * The data-change event a pantry → shopping write announces (`notifyDataChanged`),
 * so the Lists tab's fallback counts refresh: only once the server confirmed the
 * write (`saved`, the merge or the new item); a write still on this device, still
 * sending or failed is not counted by the server yet, so it announces nothing.
 */
export function shoppingWriteNotice(householdId: string, listId: string, state: SaveState) {
  return state === 'saved' ? { module: 'shopping' as const, householdId, listId } : null;
}
