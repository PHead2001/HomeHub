/**
 * Where a person's scanner queue lives on this device (audit 3 EH-23; `personal-queue.ts`):
 * the IndexedDB database `homehub-personal` (store `queue`, keyed by `opId`) and the Web
 * Lock `homehub-personal-queue` every reader and writer holds, both built with the tablet
 * queue's shared helpers (`recordDatabase`, `withNamedLock` in src/lib/devices/device-store.ts).
 * No Firebase here: the household scope (SL-3) imports it to forget a household's entries
 * without loading Firestore for signed-out visitors.
 */
import { recordDatabase, withNamedLock, type RecordStore } from '@/lib/devices/device-store';
import { createChangeHub, createStopSignal, forgetIntents, settlesWithin, type QueuedScannerIntent } from './personal-queue';

export const PERSONAL_DB_NAME = 'homehub-personal';
export const PERSONAL_DB_VERSION = 1;
export const PERSONAL_QUEUE_LOCK = 'homehub-personal-queue';
/** Held for a whole sync (one sender across tabs); never across a storage write's caller. */
export const PERSONAL_SYNC_LOCK = 'homehub-personal-sync';

const database = recordDatabase<'queue'>(PERSONAL_DB_NAME, PERSONAL_DB_VERSION, ['queue']);
let storeInstance: RecordStore<QueuedScannerIntent> | null = null;
export const queueStore = (): RecordStore<QueuedScannerIntent> => (storeInstance ??= database.store<QueuedScannerIntent>('queue'));
/** The storage lock: every read and write of the queue, each short (never across a send). */
export const queueLock = <R,>(work: () => Promise<R>): Promise<R> => withNamedLock(PERSONAL_QUEUE_LOCK, work);
/** The sync lock: held by the one sync sending now, in any tab. */
export const syncLock = <R,>(work: () => Promise<R>): Promise<R> => withNamedLock(PERSONAL_SYNC_LOCK, work);

// Every tab of this origin shares the IndexedDB queue, so a change made in one (a scan
// stored, a sync that sent and removed entries) is told to the others too.
// Browser only: a server render (Node also has BroadcastChannel) opens no channel.
const changes = createChangeHub(typeof window === 'undefined' || typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(PERSONAL_QUEUE_LOCK));

/** Tells the listeners of this page and of this origin's other tabs that the queue changed. */
export const emitScannerQueueChange = () => changes.emit();

/** Runs `listener` whenever the queue changes, in this tab or another. Returns the unsubscribe. */
export function onScannerQueueChange(listener: () => void): () => void {
  return changes.subscribe(listener);
}

/**
 * Ends this page's scanner sends in flight and stops the syncs running (see
 * `createStopSignal`); `forgetScannerIntents` stops them before it removes entries, so the
 * queue lock is free at once rather than after a slow request's 20 s limit.
 */
export const scannerSends = createStopSignal();

let lastForget: Promise<void> = Promise.resolve();

/**
 * Waits for the removals started by `forgetScannerIntents` so far, at most `budgetMs`;
 * true when they are done. Sign-out awaits it before the page reloads.
 */
export const scannerQueueForgotten = (budgetMs: number): Promise<boolean> => settlesWithin(lastForget, budgetMs);

/**
 * Removes the waiting scanner writes of `householdId` (null: of every household), sent or
 * not: this device no longer shows that household (SL-3, `forgetHouseholdOnDevice`). Never
 * throws.
 */
export function forgetScannerIntents(householdId: string | null): Promise<void> {
  scannerSends.stop();
  const removal = (async () => {
    try {
      await forgetIntents(queueStore(), householdId, queueLock);
      emitScannerQueueChange();
    } catch {
      // Storage blocked: nothing was kept either.
    }
  })();
  lastForget = Promise.all([lastForget, removal]).then(() => undefined);
  return removal;
}
