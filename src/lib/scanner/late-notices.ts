/**
 * What a person is told when a scanner write that waited on this device synced and the
 * server answered that it did nothing (docs/modules/shopping/README.md, "Personal offline
 * queue"): the product was no longer in the pantry, a batch needs the Pantry page, the list
 * was removed, or the item an addition named changed. Applied changes say nothing more (the
 * scan already said "saved on this device"). Pure; unit tested.
 */
import type { QueuedScannerIntent } from './personal-queue';

const nameOf = (entry: Pick<QueuedScannerIntent, 'intent'>, data: Record<string, unknown>): string => {
  const fromAnswer = typeof data.name === 'string' ? data.name : null;
  const fromIntent = typeof entry.intent.name === 'string' ? entry.intent.name : null;
  const entries = Array.isArray(entry.intent.entries) ? entry.intent.entries as Array<{ name?: unknown }> : [];
  const fromEntries = typeof entries[0]?.name === 'string' ? entries[0].name : null;
  return fromAnswer ?? fromIntent ?? fromEntries ?? 'That product';
};

export function lateAnswerNotice(entry: Pick<QueuedScannerIntent, 'capability' | 'intent'>, data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const answer = data as Record<string, unknown>;
  const name = nameOf(entry, answer);
  switch (entry.capability) {
    case 'pantry.useUp':
      if (answer.status === 'not_stocked') return `Your Used up of ${name} synced, but it was not in the pantry any more.`;
      if (answer.status === 'needs_phone') return `Your Used up of ${name} was not applied: change that batch on the Pantry page.`;
      return null;
    case 'pantry.restock':
      if (answer.status === 'needs_phone') return `Your Restock of ${name} was not applied: change that batch on the Pantry page.`;
      return null;
    case 'shopping.add':
      if (answer.status === 'gone') return `${name} was not added: that list was removed before it synced.`;
      if (answer.status === 'target_changed') return `${name} was not added: the item it was meant for changed before it synced.`;
      return null;
    default:
      return null;
  }
}
