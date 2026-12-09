/**
 * The pure parts of the Shopping page's server item writes (audit 3 EH-23; the queue and the
 * sends are in personal-item-ops.ts): what an intent carries, what an answer means for the
 * page's save states, and an add's retry after `target_changed`. Unit tested in
 * tests/unit/shopping-pending-ops.test.ts.
 */
import type { ScannerAnswer } from '@/lib/scanner/scanner-client';
import type { AddEntry } from './add-items';
import type { SaveState, SettledState } from './save-status';

/** `name`: the item's name as shown, kept on this device for a late notice (`meta`), never sent. */
export type ItemRef = { listId: string; itemId: string; name?: string };

/**
 * What one item operation sends and keeps (pure, unit tested): the intent names only the item
 * and the fields it changes (an edit's `name` only when the name was edited, so a queued
 * quantity edit never writes back an old name); the shown name stays on this device.
 */
export function itemIntentOf(target: ItemRef & { status?: 'needed' | 'purchased' }, changes: { name?: string; quantity?: number; category?: string } = {}): { intent: Record<string, unknown>; meta?: Record<string, unknown> } {
  return {
    intent: {
      listId: target.listId,
      itemId: target.itemId,
      ...(target.status ? { status: target.status } : {}),
      ...(changes.name !== undefined ? { name: changes.name } : {}),
      ...(changes.quantity !== undefined ? { quantity: changes.quantity } : {}),
      ...(changes.category !== undefined ? { category: changes.category } : {}),
    },
    ...(target.name ? { meta: { name: target.name } } : {}),
  };
}

/** An answer as the Shopping page's save states (save-status.ts). */
export function saveStateOf(answer: ScannerAnswer<unknown>): SaveState {
  if (answer.state === 'saved') return 'saved';
  if (answer.state === 'refused') return 'failed';
  return answer.durable ? 'stored-locally' : 'sending';
}

/**
 * The final answer of a queued change held only by this page (`final`); a durable one is
 * `saved` for the screen (it is on this device; a late refusal is told by the outbox).
 */
export function settledOf<T>(answer: ScannerAnswer<T>, applied: (data: T) => boolean = () => true): Promise<SettledState> {
  if (answer.state === 'saved') return Promise.resolve(applied(answer.data) ? 'saved' : 'failed');
  if (answer.state === 'refused') return Promise.resolve('failed');
  if (answer.durable || !answer.final) return Promise.resolve('saved');
  // Held by this page only: the eventual answer decides, and one that did nothing (an add whose
  // list was deleted meanwhile, an edit of an item bought meanwhile) is not saved.
  return answer.final.then((late) => (late.state === 'saved' && applied(late.data) ? 'saved' : 'failed'), () => 'failed');
}

/** The entries to send again after `target_changed`: only choices naming a changed item are cleared (pure). */
export function retryAfterTargetChanged(entries: readonly AddEntry[], changed: readonly string[]): AddEntry[] {
  const stale = new Set(changed);
  return entries.map((entry) => (typeof entry.mergeTargetId === 'string' && stale.has(entry.mergeTargetId) ? { ...entry, mergeTargetId: undefined } : entry));
}

