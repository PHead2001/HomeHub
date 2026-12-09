'use client';

/**
 * The one feed operation (audit PE-23, canonical for PE-1; PE-5; PE-2) for a person on a
 * phone or desktop. Every feeding entry point goes through it: the Feed button
 * (`useQuickFeed`), the `?feed=1` picker, the command palette's quick add (`logFeeding`),
 * the palette's Feeding mode, the dashboard's one-tap Fed and the feeding-log form
 * (including backdated entries).
 *
 * Since audit 3 EH-23 a feed is a server operation (`feedPetAction` → `feedPetAs`, the one
 * a wall tablet runs): the intent is stored in this device's personal offline queue
 * (IndexedDB, src/lib/scanner/) under the press's operation id, sent at once when online,
 * and answered honestly: saved (with "Feed again?" asked by the server when it applies),
 * refused (thrown as `PetsWriteRefused`), or saved on this device (offline, an outage, or
 * no answer within the wait: it is sent with the same opId later, and the server records it
 * as an offline entry at this device's time). Each press carries one operation id
 * (`newFeedOpId`), reused by "Feed again" and Retry, so it is recorded at most once
 * (PE-23h), and a "Feed again?" answer carries the state it was shown for (`feedConfirmOf`),
 * so a stale answer never bypasses a newer feed (PE-23g). The pending entry shows on the
 * pet's card and history until the server's copy arrives (`pendingFeedLogs`).
 *
 * The client transactions (`feed-transaction.ts`: `runFeed`, `runUndoFeed`,
 * `runCorrectFeedTime`) stay for older clients' rules and for the history's delete and
 * time correction, which move to server operations in the next step.
 */
import { db } from '@/lib/firebase';
import { runScannerIntent, undoScannerIntent } from '@/lib/scanner/scanner-client';
import { runCorrectFeedTime, runUndoFeed, type FeedPetInput, type FeedPetResult } from './feed-transaction';
import { feedAnswerOf, feedIntent, petsRefusalMessage, PetsWriteRefused, undoQueuedOutcome, type UndoPressOutcome } from './personal-writes';

export type { FeedPetInput, FeedPetResult } from './feed-transaction';
export { FeedCorrectionError } from './feed-transaction';

/**
 * Logs a feeding through the server operation, or returns `needsConfirm` so the UI can ask
 * "Feed again?". `queued`: stored on this device, sent later with the same opId.
 */
export async function feedPet(input: FeedPetInput & { petName?: string }): Promise<FeedPetResult> {
  const answer = await runScannerIntent<Parameters<typeof feedAnswerOf>[0]>({
    session: { uid: input.user.uid, householdId: input.householdId },
    capability: 'pets.feed',
    opId: input.opId,
    intent: feedIntent({
      petId: input.petId, portion: input.portion, portionFromSlot: input.portionFromSlot, food: input.food, comments: input.comments,
      confirm: input.confirm ?? null, backdatedAt: input.backdatedAt ?? null,
      display: { byName: input.user.name, ...(input.petName ? { petName: input.petName } : {}) },
    }),
  });
  if (answer.state === 'refused') throw new PetsWriteRefused(answer.code, petsRefusalMessage(answer.code));
  // Stored on this device: the log id is the press's opId (the server writes it under it).
  // `durable: false`: held by this page only (no IndexedDB), lost if the page closes before it is sent.
  if (answer.state === 'queued') return { status: 'queued', logId: answer.opId, countToday: 0, perDay: null, durable: answer.durable };
  return feedAnswerOf(answer.data) as FeedPetResult;
}

/**
 * The Undo of a feed this person just made, by its operation id (the log id): removed from
 * this device when it was never sent, else reversed by the server (`pets.feed.undo`: the same
 * person, inside the window, the log unchanged since). `queued`: the Undo waits on this device.
 */
export async function undoFeedPress(input: { householdId: string; uid: string; opId: string }): Promise<UndoPressOutcome> {
  const answer = await undoScannerIntent({ session: { uid: input.uid, householdId: input.householdId }, capability: 'pets.feed', opId: input.opId });
  if (answer.state === 'removed' || answer.state === 'saved') return 'saved';
  if (answer.state === 'refused') {
    if (answer.code === 'already_undone') return 'saved';
    throw new PetsWriteRefused(answer.code, petsRefusalMessage(answer.code, true));
  }
  return undoQueuedOutcome(answer);
}

/**
 * Deletes a feeding by its log id (the history's delete), keeping the feeding state honest
 * (see `runUndoFeed`). Still a client write under the rules (audit 3 EH-23, step 2 moves it).
 */
export function undoFeed(input: Parameters<typeof runUndoFeed>[1]): Promise<'saved' | 'queued'> {
  return runUndoFeed(db, input);
}

/** Corrects a saved feeding's effective time (PE-5e, see `runCorrectFeedTime`); a client write under the rules for now. */
export function correctFeedTime(input: Parameters<typeof runCorrectFeedTime>[1]): Promise<'saved'> {
  return runCorrectFeedTime(db, input);
}
