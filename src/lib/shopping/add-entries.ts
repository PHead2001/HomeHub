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
 *   neither, within the rules' bounds (`packageSize`); `packCount` (2 to 99 containers in one
 *   package, with a size only: "3 x 150 g") keeps a multipack's structure (SH3-22).
 * - Merge choice (optional, per entry): none merges into the list's still-needed item of the
 *   same name (the default); `mergeInto: <itemId>` raises that item's quantity instead;
 *   `forceNew: true` always creates a new item. Both at once is out of shape. The operation
 *   re-validates a `mergeInto` target inside its transaction.
 * - `rememberAlias: true` (only with `mergeInto`): the member answered a product-match
 *   question with "Increase quantity" (SH3-4); the operation remembers the typed name as a
 *   household alias of the item's product in the same transaction (src/lib/products/aliases.ts).
 * - Entries without a choice are one per name (repeats add up, capped at 999). Entries with a
 *   choice are never folded into others: each says where it goes.
 *
 * Null when anything is out of shape.
 */
import { MAX_ITEM_QUANTITY, MAX_QUICK_ADD_ITEMS, itemNameKey, normalizeItemName } from './items';
import { packCountOf, packageSize } from './scan';

export type AddEntryChoice = { mergeInto?: string; forceNew?: true; rememberAlias?: true };

export type AddEntryInput = {
  name: string;
  quantity: number;
  size?: number;
  sizeUnit?: string;
  packCount?: number;
} & AddEntryChoice;

/** An item id as Firestore allows it (`isDocId` in functions/src/shared/push-media.ts). */
const itemId = (value: unknown): value is string =>
  typeof value === 'string' && /^[^/]{1,200}$/.test(value) && value !== '.' && value !== '..' && !/^__.*__$/.test(value);

export function parseAddEntries(value: unknown): AddEntryInput[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_QUICK_ADD_ITEMS) return null;
  const plain = new Map<string, AddEntryInput>();
  const ordered: AddEntryInput[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    const { name, quantity, size, sizeUnit, packCount, mergeInto, forceNew, rememberAlias } = raw as Record<string, unknown>;
    if (typeof name !== 'string' || name.length > 500) return null;
    const clean = normalizeItemName(name);
    if (!clean) return null;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ITEM_QUANTITY) return null;
    // A package size: both or neither, each within the rules' bounds.
    if ((size === undefined) !== (sizeUnit === undefined)) return null;
    const packaged = size === undefined ? null : packageSize(size, sizeUnit);
    if (size !== undefined && !packaged) return null;
    if (packCount !== undefined && (!packaged || !packCountOf(packCount))) return null;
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
      ...(mergeInto !== undefined ? { mergeInto } : {}),
      ...(forceNew ? { forceNew: true as const } : {}),
      ...(rememberAlias ? { rememberAlias: true as const } : {}),
    };
    if (mergeInto !== undefined || forceNew) {
      ordered.push(entry);
      continue;
    }
    const key = itemNameKey(clean);
    const existing = plain.get(key);
    if (existing) {
      existing.quantity = Math.min(MAX_ITEM_QUANTITY, existing.quantity + quantity);
      continue;
    }
    plain.set(key, entry);
    ordered.push(entry);
  }
  return ordered;
}
