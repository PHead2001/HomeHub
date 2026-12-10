/**
 * The entries of one shopping add as the server checks them (audit 3 EH-23, EH-13; moved here
 * from the tablet's helpers, where it was `deviceAddEntries`): one implementation for every
 * surface that adds through the shared operation (`addShoppingItemsAs`, src/lib/server/
 * shopping-item-operations.ts): a registered wall tablet's quick add and a personal scan. Pure;
 * unit tested in tests/unit/shopping-add-entries.test.ts.
 *
 * - As the personal quick add parses them (`parseQuickAdd`): a name of at most 120 characters
 *   after `normalizeItemName`, a whole quantity from 1 to 999, at most 20 entries.
 * - A package size (BL-1: `size` with `sizeUnit`, never the count) is optional, both or
 *   neither, within the rules' bounds (`packageSize`); `packCount` (2 to 1,000 containers in one
 *   package, with a size only: "3 x 150 g") keeps a multipack's structure (SH3-22).
 * - A package no size can hold ("100 cups", "Pack of 5000"): `packageText` (1 to 80 characters,
 *   kept as written) with `packageUnresolved: true`, both or neither, and never with a size. It is
 *   what one purchase holds, never the quantity (SH3-22, owner decision: kept, never dropped).
 * - Merge choice (optional, per entry): none merges into the list's still-needed item of the
 *   same name (the default); `mergeInto: <itemId>` raises that item's quantity instead;
 *   `forceNew: true` always creates a new item. Both at once is out of shape. The operation
 *   re-validates a `mergeInto` target inside its transaction.
 * - `rememberAlias: true` (only with `mergeInto`): the member answered a product-match
 *   question with "Increase quantity" (SH3-4); the operation remembers the typed name as a
 *   household alias of the item's product in the same transaction (src/lib/products/aliases.ts).
 * - Entries without a choice are one per name and package size (repeats add up, capped at 999;
 *   "2 lb chicken, 3 lb chicken" stays two entries, QA3-4 review). Entries with a
 *   choice are never folded into others: each says where it goes.
 *
 * Null when anything is out of shape.
 */
import { MAX_ITEM_QUANTITY, MAX_QUICK_ADD_ITEMS, itemNameKey, normalizeItemName } from './items';
import { packCountOf, packageSize, storedPackageText } from './scan';

export type AddEntryChoice = { mergeInto?: string; forceNew?: true; rememberAlias?: true };

export type AddEntryInput = {
  name: string;
  quantity: number;
  size?: number;
  sizeUnit?: string;
  packCount?: number;
  /** The package as written when no size can hold it (with `packageUnresolved`, never with a size). */
  packageText?: string;
  packageUnresolved?: true;
} & AddEntryChoice;

/** An item id as Firestore allows it (`isDocId` in functions/src/shared/push-media.ts). */
const itemId = (value: unknown): value is string =>
  typeof value === 'string' && /^[^/]{1,200}$/.test(value) && value !== '.' && value !== '..' && !/^__.*__$/.test(value);

export function parseAddEntries(value: unknown): AddEntryInput[] | null {
  return parseAddEntriesIndexed(value)?.entries ?? null;
}

/**
 * `parseAddEntries` with where each submitted entry went: `entryOf[i]` is the index, in
 * `entries`, of the entry the i-th submitted one became (several submitted entries of one name
 * without a choice become one). The server's add answers per submitted entry with it
 * (`entryItemIds`), so a caller never has to guess which item an entry raised.
 */
export function parseAddEntriesIndexed(value: unknown): { entries: AddEntryInput[]; entryOf: number[] } | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_QUICK_ADD_ITEMS) return null;
  const plain = new Map<string, number>();
  const ordered: AddEntryInput[] = [];
  const entryOf: number[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    const { name, quantity, size, sizeUnit, packCount, packageText, packageUnresolved, mergeInto, forceNew, rememberAlias } = raw as Record<string, unknown>;
    if (typeof name !== 'string' || name.length > 500) return null;
    const clean = normalizeItemName(name);
    if (!clean) return null;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ITEM_QUANTITY) return null;
    // A package size: both or neither, each within the rules' bounds.
    if ((size === undefined) !== (sizeUnit === undefined)) return null;
    const packaged = size === undefined ? null : packageSize(size, sizeUnit);
    if (size !== undefined && !packaged) return null;
    if (packCount !== undefined && (!packaged || !packCountOf(packCount))) return null;
    // An unresolved package: its text and the marker together, and only without a size.
    if ((packageText === undefined) !== (packageUnresolved === undefined)) return null;
    const unresolved = packageText === undefined ? null : storedPackageText(packageText);
    if (packageText !== undefined && (!unresolved || packageUnresolved !== true || packaged)) return null;
    if (mergeInto !== undefined && !itemId(mergeInto)) return null;
    if (forceNew !== undefined && forceNew !== true) return null;
    if (mergeInto !== undefined && forceNew !== undefined) return null;
    // A confirmed merge only: an alias is learned from the item the member chose.
    if (rememberAlias !== undefined && (rememberAlias !== true || mergeInto === undefined)) return null;
    const entry: AddEntryInput = {
      name: clean,
      quantity,
      ...(packaged ?? {}),
      ...(packCount !== undefined ? { packCount: packCount as number } : {}),
      ...(unresolved ? { packageText: unresolved, packageUnresolved: true as const } : {}),
      ...(mergeInto !== undefined ? { mergeInto } : {}),
      ...(forceNew ? { forceNew: true as const } : {}),
      ...(rememberAlias ? { rememberAlias: true as const } : {}),
    };
    if (mergeInto !== undefined || forceNew) {
      entryOf.push(ordered.length);
      ordered.push(entry);
      continue;
    }
    const key = `${itemNameKey(clean)}|${entry.size ?? ''}|${(entry.sizeUnit ?? '').toLowerCase()}`;
    const existing = plain.get(key);
    if (existing !== undefined) {
      ordered[existing].quantity = Math.min(MAX_ITEM_QUANTITY, ordered[existing].quantity + quantity);
      entryOf.push(existing);
      continue;
    }
    plain.set(key, ordered.length);
    entryOf.push(ordered.length);
    ordered.push(entry);
  }
  return { entries: ordered, entryOf };
}
