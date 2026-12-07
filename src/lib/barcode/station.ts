/**
 * The kitchen scan station (BL-20, BL-21; audit 17.3 and D-8). Pure; unit
 * tested in tests/unit/barcode-station.test.ts.
 *
 * The station keeps one action selected (Used up, Restock or Add to list) and
 * applies it to every product scanned, so a run of empty packages is "scan,
 * scan, scan". Used up removes ONE package (never 1 g of a measured amount); at
 * zero the station asks "Add to list?" (Add / Not now) and adds nothing by itself.
 * The chosen action and destination list stay until someone changes them (BL3-1).
 */
import { lookupMiss, type LookupMiss, type LookupSummary } from './lookup-outcome';
import { normalizeGtin } from './gtin';

export type StationMode = 'used' | 'restock' | 'list';

export const STATION_MODES: readonly { id: StationMode; label: string; hint: string }[] = [
  { id: 'used', label: 'Used up', hint: 'Each scan takes one package out of the pantry.' },
  { id: 'restock', label: 'Restock', hint: 'Each scan adds one package to the pantry.' },
  { id: 'list', label: 'Add to list', hint: 'Each scan puts one on the shopping list.' },
];

const isStationMode = (value: unknown): value is StationMode => value === 'used' || value === 'restock' || value === 'list';

/**
 * The action the station starts on: `?mode=used|restock|list` in the address,
 * else the one last chosen on this device (`stored`), else Used up.
 */
export function stationModeFrom(search: string, stored?: string | null): StationMode {
  const mode = new URLSearchParams(search).get('mode');
  if (isStationMode(mode)) return mode;
  return isStationMode(stored) ? stored : 'used';
}

// --- What this station remembers (BL3-1) ----------------------------------

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** The action last chosen on this device (not household data). */
export const STATION_MODE_KEY = 'homehub.scanStation.mode';
/**
 * The destination list chosen on this station with "Change", per household
 * (`{ [householdId]: { listId } }`). Written only by that explicit choice, never by
 * an add elsewhere, so another surface's additions cannot move where the station
 * sends items. Forgotten with the household (`HOUSEHOLD_MAP_KEYS`).
 */
export const STATION_MEMORY_KEY = 'homehub.scanStation.v1';

const readMap = (storage: KeyValueStorage): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STATION_MEMORY_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
};

/** The list chosen on this station for `householdId`, or null (none, blocked or corrupt storage). */
export function readStationList(storage: KeyValueStorage | null, householdId: string | null | undefined): string | null {
  if (!storage || !householdId) return null;
  const entry = readMap(storage)[householdId];
  const listId = entry && typeof entry === 'object' ? (entry as { listId?: unknown }).listId : null;
  return typeof listId === 'string' && listId ? listId : null;
}

/** Remembers `listId` as this station's destination in `householdId` (never throws). */
export function rememberStationList(storage: KeyValueStorage | null, householdId: string | null | undefined, listId: string): void {
  if (!storage || !householdId || !listId) return;
  const map = readMap(storage);
  map[householdId] = { listId };
  try {
    storage.setItem(STATION_MEMORY_KEY, JSON.stringify(map));
  } catch {
    // Storage blocked: the shared destination order decides next time.
  }
}

/** Forgets this station's remembered destination in `householdId` when it is `listId` (a list deleted elsewhere; never throws). */
export function forgetStationList(storage: KeyValueStorage | null, householdId: string | null | undefined, listId: string | null | undefined): void {
  if (!storage || !householdId || !listId || readStationList(storage, householdId) !== listId) return;
  const map = readMap(storage);
  delete map[householdId];
  try {
    storage.setItem(STATION_MEMORY_KEY, JSON.stringify(map));
  } catch {
    // Storage blocked: nothing to forget.
  }
}

/**
 * The station's destination list was deleted elsewhere: the lists the server
 * confirmed (`confirmedIds`; null while only the cache or nothing has answered,
 * which is no proof) no longer hold it, so the station resolves it again.
 */
export const stationDestinationGone = (destinationId: string | null | undefined, confirmedIds: readonly string[] | null): boolean =>
  Boolean(destinationId && confirmedIds && !confirmedIds.includes(destinationId));

/** The action last chosen on this device, or null. */
export function readStationMode(storage: KeyValueStorage | null): StationMode | null {
  try {
    const value = storage?.getItem(STATION_MODE_KEY);
    return isStationMode(value) ? value : null;
  } catch {
    return null;
  }
}

/** Remembers the chosen action on this device (never throws). */
export function rememberStationMode(storage: KeyValueStorage | null, mode: StationMode): void {
  try {
    storage?.setItem(STATION_MODE_KEY, mode);
  } catch {
    // Storage blocked: the station starts on Used up next time.
  }
}

export type StationLookup = LookupSummary & { productName?: string | null; libraryItem?: { id: string; name: string } | null };

export type StationProduct = { barcode: string; name: string; libraryId: string | null };

/** The product a lookup found (the library's name first), or the miss to show. */
export function stationProduct(result: StationLookup, scanned: string): { kind: 'product'; product: StationProduct } | { kind: 'miss'; miss: LookupMiss } {
  const name = (result.libraryItem?.name || result.productName || '').trim();
  const miss = result.libraryItem ? null : lookupMiss(result);
  if (!name || miss) return { kind: 'miss', miss: miss ?? { kind: 'not-found' } };
  const normalized = normalizeGtin(scanned);
  return {
    kind: 'product',
    product: { barcode: result.libraryItem?.id ?? (normalized.ok ? normalized.id : scanned), name, libraryId: result.libraryItem?.id ?? null },
  };
}

export type UsedUpAnswer =
  | { kind: 'not-stocked' }
  | { kind: 'nothing-left'; name: string }
  | { kind: 'used'; name: string; remaining: number; askAddToList: boolean };

/** The station's line after Used up. */
export function usedUpLine(answer: UsedUpAnswer, scannedName: string): string {
  if (answer.kind === 'not-stocked') return `${scannedName} is not in the pantry.`;
  if (answer.kind === 'nothing-left') return `There is nothing left of ${answer.name} to use.`;
  if (answer.remaining === 0) return `Used the last ${answer.name}.`;
  return `Used one ${answer.name}. ${answer.remaining} left.`;
}

/** The station's line after Restock. */
export function restockLine(name: string, merged: boolean): string {
  return merged ? `One more ${name} in the pantry.` : `${name} is in the pantry (1).`;
}

/**
 * Whether a station scan's change is confirmed, so its success sound and buzz may
 * play (BL3-1; never on the read itself): a personal write the server saved
 * (`'saved'`; not one only stored on this device or still sending), or a wall
 * tablet action the server applied (not one only queued on the tablet).
 */
export const stationChangeConfirmed = (outcome: string | { ok: boolean; queued?: boolean }): boolean =>
  typeof outcome === 'string' ? outcome === 'saved' : outcome.ok && !outcome.queued;
