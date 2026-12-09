/**
 * A typed or quick add as the server's add takes it and answers it (audit 3 EH-23; sent by
 * personal-item-ops.ts). Pure; unit tested in tests/unit/shopping-pending-ops.test.ts.
 */
import { MAX_ITEM_QUANTITY, MAX_QUICK_ADD_ITEMS, itemNameKey, normalizeItemName } from './items';
import type { AddEntry, SaveTarget } from './add-items';
import type { ItemUndo } from '@/lib/dashboard/quick-add-undo';
import type { AddedItem } from '@/lib/server/shopping-item-operations';

/** One entry of a typed add, as the server's add takes it (`parseAddEntries`). */
export type TypedAddEntry = { name: string; quantity: number; size?: number; sizeUnit?: string; mergeInto?: string; forceNew?: true; rememberAlias?: true };

/** The entries of a typed add as the server takes them: a confirmed item (SH3-4) as `mergeInto` with its alias, "Add as a new item" as `forceNew`. */
export function typedEntriesOf(entries: readonly AddEntry[]): TypedAddEntry[] {
  return entries.map((entry) => ({
    name: entry.name,
    quantity: entry.quantity,
    ...(entry.size ? { size: entry.size } : {}),
    ...(entry.sizeUnit ? { sizeUnit: entry.sizeUnit } : {}),
    ...(typeof entry.mergeTargetId === 'string' ? { mergeInto: entry.mergeTargetId, rememberAlias: true as const } : {}),
    ...(entry.mergeTargetId === null ? { forceNew: true as const } : {}),
  }));
}

/**
 * Where each entry went, from the server's answer: the item the server names for it
 * (`entryItemIds`, one per entry sent). Without them (an answer stored before they existed): a
 * created item of the same name, else the item it raised (the chosen one, or the one of its name).
 */
export function entryResults(entries: readonly AddEntry[], items: readonly AddedItem[], entryItemIds?: readonly string[]): Array<AddedItem | null> {
  // The server names the item of each entry (`entryItemIds`): no guessing by name, so an entry
  // the automatic match folded into a differently named item ("Eggs" raising "Egg") gets that item.
  if (entryItemIds && entryItemIds.length === entries.length) {
    return entryItemIds.map((itemId) => items.find((item) => item.itemId === itemId) ?? null);
  }
  // An answer stored before the server named them (a replay of an older add): matched by name.
  const used = new Set<string>();
  const merges = items.filter((item) => !item.created);
  const createdFor = (entry: AddEntry) => {
    const key = itemNameKey(entry.name);
    const created = items.find((item) => item.created && !used.has(item.itemId) && itemNameKey(item.name) === key);
    if (created) used.add(created.itemId);
    return created ?? null;
  };
  const results: Array<AddedItem | null> = entries.map(() => null);
  // A chosen item goes to its merge; "Add as a new item" takes a created item of its name before
  // an entry without a choice can (which may have raised a needed item of the same name instead).
  entries.forEach((entry, index) => {
    if (typeof entry.mergeTargetId === 'string') results[index] = merges.find((item) => item.itemId === entry.mergeTargetId) ?? null;
    else if (entry.mergeTargetId === null) results[index] = createdFor(entry);
  });
  entries.forEach((entry, index) => {
    if (entry.mergeTargetId !== undefined) return;
    const key = itemNameKey(entry.name);
    results[index] = createdFor(entry) ?? merges.find((item) => itemNameKey(item.name) === key) ?? merges[0] ?? null;
  });
  return results;
}

/**
 * Where an entry went, as the command palette's own Undo takes it (QA-9, `ItemUndo`): a created
 * item, or a merge with the item's version as the server's add read it (`mergeStamp`, null
 * without one), so the Undo keeps an item someone changed since.
 */
export function saveTargetOf(result: AddedItem | null): SaveTarget | null {
  if (!result) return null;
  return result.created
    ? { itemId: result.itemId, merged: false, quantity: result.quantity }
    // The increase the server applied: capped at the quantity ceiling, so never what was asked.
    : { itemId: result.itemId, merged: true, editStamp: result.mergeStamp ?? null, quantity: Math.max(0, result.after - result.before) };
}

/**
 * The command palette's Undo requests (QA-9, `ItemUndo`) for the items an add saved (pure): one per
 * item, however many entries went into it, taking back what the add put on it as a whole (the
 * target's `quantity`, else `fallback`, the entry's asked quantity, for a target without one);
 * an item the add did not raise (0 at the quantity ceiling) gets none.
 */
export function undoRequestsOf(targets: ReadonlyArray<{ target: SaveTarget | null; fallback: number }>): ItemUndo[] {
  const seen = new Set<string>();
  const requests: ItemUndo[] = [];
  for (const { target, fallback } of targets) {
    if (!target || seen.has(target.itemId)) continue;
    seen.add(target.itemId);
    const quantity = target.quantity ?? fallback;
    if (!(quantity > 0)) continue;
    requests.push({ itemId: target.itemId, merged: target.merged, quantity, ...(target.merged ? { editStamp: target.editStamp ?? null } : {}) });
  }
  return requests;
}

/**
 * A submission as the server's add takes it (pure): entries without a merge choice are one per
 * name, as `parseAddEntries` folds them (quantities added up, capped at 999), so each folded entry
 * gets the server's one item and its whole quantity (the command palette's Undo then takes all of
 * it back). `groupOf[i]`: the folded entry the i-th entry went into. Entries with a choice
 * (`mergeTargetId`, an item or null) are never folded, as on the server.
 */
export function foldAddEntries<E extends AddEntry>(entries: readonly E[]): { folded: E[]; groupOf: number[] } {
  const folded: E[] = [];
  const byKey = new Map<string, number>();
  const groupOf = entries.map((entry) => {
    if (entry.mergeTargetId === undefined) {
      const key = itemNameKey(normalizeItemName(entry.name));
      const at = byKey.get(key);
      if (at !== undefined) {
        folded[at] = { ...folded[at], quantity: Math.min(MAX_ITEM_QUANTITY, folded[at].quantity + entry.quantity) };
        return at;
      }
      byKey.set(key, folded.length);
    }
    folded.push({ ...entry });
    return folded.length - 1;
  });
  return { folded, groupOf };
}

/** Entries in batches the server's add accepts (at most `MAX_QUICK_ADD_ITEMS` each), in order (pure). */
export function addBatches<T>(entries: readonly T[], size: number = MAX_QUICK_ADD_ITEMS): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < entries.length; start += size) batches.push(entries.slice(start, start + size));
  return batches;
}
