'use client';

/**
 * A care entry for a person (audit 3 EH-23): the server operation a wall tablet runs
 * (`addCareAction` → `addCareAs`), sent through this device's personal offline queue
 * (src/lib/scanner/) under one operation id per press: saved, refused (thrown as
 * `PetsWriteRefused`), or saved on this device (sent later with the same opId; the entry is
 * dated at this device's time). The pending entry shows in the pet's care history until the
 * server's copy arrives (`pendingCareLogs`). Its Undo (`undoCarePress`) is by that opId.
 */
import { runScannerIntent, undoScannerIntent } from '@/lib/scanner/scanner-client';
import { careIntent, petsRefusalMessage, PetsWriteRefused, undoQueuedOutcome, type UndoPressOutcome } from './personal-writes';

/** `durable: false`: queued but held by this page only (no IndexedDB). */
export type CareEntryResult = { status: 'saved' | 'queued'; logId: string; durable?: boolean };

export async function addCareEntry(input: {
  householdId: string;
  user: { uid: string; name: string };
  petId: string;
  activity: string;
  notes?: string;
  /** One id per press (a retry of the same press reuses it). */
  opId?: string;
}): Promise<CareEntryResult> {
  const answer = await runScannerIntent<{ logId: string }>({
    session: { uid: input.user.uid, householdId: input.householdId },
    capability: 'pets.care.add',
    ...(input.opId ? { opId: input.opId } : {}),
    intent: careIntent({ petId: input.petId, activity: input.activity, notes: input.notes, display: { byName: input.user.name } }),
  });
  if (answer.state === 'refused') throw new PetsWriteRefused(answer.code, petsRefusalMessage(answer.code));
  if (answer.state === 'queued') return { status: 'queued', logId: answer.opId, durable: answer.durable };
  return { status: 'saved', logId: answer.data.logId };
}

/** The Undo of a care entry this person just logged, by its operation id. */
export async function undoCarePress(input: { householdId: string; uid: string; opId: string }): Promise<UndoPressOutcome> {
  const answer = await undoScannerIntent({ session: { uid: input.uid, householdId: input.householdId }, capability: 'pets.care.add', opId: input.opId });
  if (answer.state === 'removed' || answer.state === 'saved') return 'saved';
  if (answer.state === 'refused') {
    if (answer.code === 'already_undone') return 'saved';
    throw new PetsWriteRefused(answer.code, petsRefusalMessage(answer.code, true));
  }
  return undoQueuedOutcome(answer);
}
