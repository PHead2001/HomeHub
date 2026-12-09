/**
 * A typed or quick add as the server's add takes it and answers it (audit 3 EH-23; sent by
 * personal-item-ops.ts). Pure; unit tested in tests/unit/shopping-pending-ops.test.ts.
 */
import { itemNameKey } from './items';
import type { AddEntry } from './add-items';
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
 * Where each entry went, from the server's answer: a created item of the same name, else the
 * item it raised (the chosen one, or the one of its name).
 */
export function entryResults(entries: readonly AddEntry[], items: readonly AddedItem[]): Array<AddedItem | null> {
  const used = new Set<string>();
  return entries.map((entry) => {
    const key = itemNameKey(entry.name);
    const created = items.find((item) => item.created && !used.has(item.itemId) && itemNameKey(item.name) === key);
    if (created) {
      used.add(created.itemId);
      return created;
    }
    const merges = items.filter((item) => !item.created);
    if (typeof entry.mergeTargetId === 'string') return merges.find((item) => item.itemId === entry.mergeTargetId) ?? null;
    return merges.find((item) => itemNameKey(item.name) === key) ?? merges[0] ?? null;
  });
}

