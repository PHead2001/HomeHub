/**
 * The names of the scanner additions to one list (a scan add or the scan card's Add to list) still waiting in the personal queue
 * (`WaitingScans`, audit 3 EH-23). Pure; unit tested. A typed add (`list.add`) is not listed: the
 * Shopping page shows it as a pending row of its own (src/lib/shopping/pending-ops.ts).
 */
import { isShoppingAddKind, type QueuedScannerIntent } from './personal-queue';

export function waitingScanNames(entries: readonly Pick<QueuedScannerIntent, 'kind' | 'capability' | 'intent'>[], listId: string): string[] {
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'action' || !isShoppingAddKind(entry.capability) || entry.capability === 'list.add' || entry.intent.listId !== listId) continue;
    const added = Array.isArray(entry.intent.entries) ? entry.intent.entries as Array<{ name?: unknown; quantity?: unknown }> : [];
    for (const item of added) {
      if (typeof item.name !== 'string') continue;
      const quantity = typeof item.quantity === 'number' && item.quantity > 1 ? ` ×${item.quantity}` : '';
      names.push(`${item.name}${quantity}`);
    }
  }
  return names;
}
