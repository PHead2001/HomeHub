'use client';

/**
 * The rest of a person's Pets writes on a phone or desktop through server operations (audit 3
 * EH-23, part 2; docs/modules/pets/README.md, "On a phone or desktop: server operations"): the
 * history's deletes and a feeding's time correction, notes and weights, one-off doses, course
 * create, edit, finish and resume, the legacy medication card, Add pet and the Edit pet form.
 * Each press is one intent in this device's personal offline queue (src/lib/scanner/), under one
 * operation id taken per press or per opened form (a retry reuses it, so it is applied at most
 * once), sent at once when online and answered honestly:
 *
 * - **saved** (`saved`, `deleted`, `already`, `added`): the server applied it, or it was
 *   already so;
 * - **refused**: thrown, as `PetsRecordRefused` with the operation's reason (`gone`,
 *   `changed`, `missing`, `not-active`, `pin-limit`, `duplicate-name`, `invalid` with the
 *   field errors, `future`, `too-old`) or as `PetsWriteRefused` with the boundary's code
 *   (`forbidden`, `stale_intent`, ...);
 * - **queued**: stored on this device (offline, an outage, no answer within the wait), sent later
 *   with the same opId; `durable: false` when only this page holds it. A refusal at that later
 *   send is told once as a late notice (src/lib/scanner/late-notices.ts).
 *
 * A feeding's time correction and the legacy card's Finish and Merge stay online only, as
 * before (`offline`): they are judged against the history as it is when they apply.
 */
import { runScannerIntent } from '@/lib/scanner/scanner-client';
import type { ScannerCapability } from '@/lib/scanner/personal-queue';
import { isBrowserOffline } from '../firestore-offline';
import { petsRefusalMessage, PetsWriteRefused } from './personal-writes';

export type PetsSession = { uid: string; householdId: string };

/** What a Pets record write answered on this device. */
export type PetsRecordOutcome =
  | { status: 'saved' | 'deleted' | 'already' | 'added'; courseId?: string; replayed?: boolean }
  | { status: 'queued'; durable: boolean };

/** The operation refused (nothing written): its reason, and a form's field errors. */
export class PetsRecordRefused extends Error {
  constructor(readonly reason: string, readonly errors: Record<string, string> = {}) {
    super(Object.values(errors)[0] ?? REFUSAL_COPY[reason] ?? 'HomeHub could not save that. Please try again.');
    this.name = 'PetsRecordRefused';
  }
}

/** Plain words for an operation's refusal (a screen with its own wording maps the reason first). */
const REFUSAL_COPY: Record<string, string> = {
  gone: 'It was removed meanwhile.',
  changed: 'Someone changed it meanwhile. Check it and try again.',
  missing: 'That course was removed meanwhile.',
  'not-active': 'That course is no longer active.',
  'pin-limit': 'There are already as many pinned notes as allowed. Unpin or remove one first.',
  'duplicate-name': 'Another pet already has that name.',
  invalid: 'What was entered could not be saved.',
  future: 'Pick a time that has already passed.',
  'too-old': 'Pick a time within the last 7 days.',
};

/** The online-only actions, when this device is offline. */
export class PetsOffline extends Error {
  constructor() {
    super('You are offline. Try again when this device is back online.');
    this.name = 'PetsOffline';
  }
}

type PinAnswer = { status: string; reason?: string; errors?: Record<string, string>; courseId?: string; replayed?: boolean };

/**
 * One Pets record write through the personal queue. `display` (the pet's and the writer's
 * names) is kept in the intent for the pending entries and late notices only; the server reads
 * its own fields.
 */
export async function runPetsRecord(input: {
  session: PetsSession;
  capability: Exclude<ScannerCapability, `${string}.undo`>;
  intent: Record<string, unknown>;
  opId?: string;
  display?: { petName?: string; byName?: string };
  onlineOnly?: boolean;
}): Promise<PetsRecordOutcome> {
  if (input.onlineOnly && isBrowserOffline()) throw new PetsOffline();
  const answer = await runScannerIntent<PinAnswer>({
    session: input.session,
    capability: input.capability,
    opId: input.opId,
    intent: { ...input.intent, ...(input.display ? { display: input.display } : {}) },
  });
  if (answer.state === 'refused') throw new PetsWriteRefused(answer.code, petsRefusalMessage(answer.code));
  if (answer.state === 'queued') return { status: 'queued', durable: answer.durable };
  const data = answer.data;
  if (data.status === 'refused') throw new PetsRecordRefused(String(data.reason ?? 'invalid'), data.errors ?? {});
  return {
    status: data.status === 'deleted' || data.status === 'already' || data.status === 'added' ? data.status : 'saved',
    ...(data.courseId ? { courseId: data.courseId } : {}),
    ...(data.replayed ? { replayed: true } : {}),
  };
}

/** Whether an outcome is waiting on this device rather than applied. */
export const isQueued = (outcome: PetsRecordOutcome): outcome is { status: 'queued'; durable: boolean } => outcome.status === 'queued';

/** A fresh operation id for a press that has no form of its own (a delete, a pin, Finish). */
export const newPetsOpId = (): string => crypto.randomUUID();

export type DeletableLogKind = 'feeding-logs' | 'care-logs' | 'medication-logs' | 'weights';

/** The history's delete of a feeding, care entry, dose or weighing, by log id (`pets.log.delete`). */
export const deletePetLogPress = (input: { session: PetsSession; petId: string; kind: DeletableLogKind; logId: string; petName?: string }) =>
  runPetsRecord({ session: input.session, capability: 'pets.log.delete', opId: newPetsOpId(), intent: { petId: input.petId, kind: input.kind, logId: input.logId }, display: { petName: input.petName } });
