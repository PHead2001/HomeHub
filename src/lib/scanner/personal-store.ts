/**
 * Where a person's scanner queue lives on this device (audit 3 EH-23; `personal-queue.ts`):
 * the IndexedDB database `homehub-personal` (store `queue`, keyed by `opId`) and the Web
 * Lock `homehub-personal-queue` every reader and writer holds, both built with the tablet
 * queue's shared helpers (`recordDatabase`, `withNamedLock` in src/lib/devices/device-store.ts).
 * No Firebase here: the household scope (SL-3) imports it to forget a household's entries
 * without loading Firestore for signed-out visitors.
 */
import { recordDatabase, withNamedLock, type RecordStore } from '@/lib/devices/device-store';
import { forgetIntents, type QueuedScannerIntent } from './personal-queue';

export const PERSONAL_DB_NAME = 'homehub-personal';
export const PERSONAL_DB_VERSION = 1;
export const PERSONAL_QUEUE_LOCK = 'homehub-personal-queue';

const database = recordDatabase<'queue'>(PERSONAL_DB_NAME, PERSONAL_DB_VERSION, ['queue']);
let storeInstance: RecordStore<QueuedScannerIntent> | null = null;
export const queueStore = (): RecordStore<QueuedScannerIntent> => (storeInstance ??= database.store<QueuedScannerIntent>('queue'));
export const queueLock = <R,>(work: () => Promise<R>): Promise<R> => withNamedLock(PERSONAL_QUEUE_LOCK, work);

const changeListeners = new Set<() => void>();

/** Tells this page's listeners the queue changed. */
export const emitScannerQueueChange = () => changeListeners.forEach((listener) => { try { listener(); } catch { /* a listener's own problem */ } });

/** Runs `listener` whenever the queue changes on this page. Returns the unsubscribe. */
export function onScannerQueueChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/**
 * Removes the waiting scanner writes of `householdId` (null: of every household), sent or
 * not: this device no longer shows that household (SL-3, `forgetHouseholdOnDevice`). Never
 * throws.
 */
export async function forgetScannerIntents(householdId: string | null): Promise<void> {
  try {
    await forgetIntents(queueStore(), householdId, queueLock);
    emitScannerQueueChange();
  } catch {
    // Storage blocked: nothing was kept either.
  }
}
