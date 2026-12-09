'use client';

/**
 * Medication course actions for a person (P3). Give dose and its Undo are server operations
 * since audit 3 EH-23 (`giveDoseAction` → `giveDoseAs`, the operation a wall tablet runs),
 * sent through this device's personal offline queue (src/lib/scanner/) under the press's
 * operation id: saved (with "Already given?" asked by the server when it applies), refused
 * (thrown as `MedicationActionError` with the reason, or `PetsWriteRefused`), or saved on
 * this device (sent later with the same opId; the server records an offline dose at this
 * device's time with the occurrence, medication and dosage shown; it never asks then, so
 * offline "Already given?" is asked on this device first, from its cache and its own waiting
 * doses: `offlineDoseCheck`). Every Give dose entry point
 * (card chip, Medication tab, reminder deep link) goes through `giveDose`.
 *
 * The rest still writes through the client SDK under the rules (`medication-transaction.ts`,
 * each taking the instance, so tests run the same code on the emulator): the history's dose
 * delete (`undoDose` by log id), one-off doses, course edits, finish and resume, and the
 * legacy confirmation; they move to server operations in the next step.
 */
import { db } from '@/lib/firebase';
import { isBrowserOffline } from '@/lib/firestore-offline';
import { runScannerIntent, undoScannerIntent, waitingScannerIntents } from '@/lib/scanner/scanner-client';
import {
  MedicationActionError,
  offlineDoseCheck,
  runConfirmLegacy,
  runFinishCourse,
  runFinishLegacy,
  runMergeLegacy,
  runOneOffDose,
  runResumeCourse,
  runSaveCourse,
  runUndoDose,
  type GiveDoseInput,
  type GiveDoseResult,
} from './medication-transaction';
import { doseAnswerOf, doseIntent, pendingDoseLogs, petsRefusalMessage, PetsWriteRefused, undoQueuedOutcome, type UndoPressOutcome } from './personal-writes';

export type { GiveDoseInput, GiveDoseResult } from './medication-transaction';
export { MedicationActionError } from './medication-transaction';

type Rest<T extends (...args: never[]) => unknown> = Parameters<T>[1];

/** What Give dose showed: the occurrence's instant, and the medication and dosage (a queued dose records them). */
export type ShownDose = { occurrenceAt: number; medication: string; dosage: string; petName?: string };

/** Records a dose through the server operation, or returns `needsConfirm` ("Already given?"). */
export async function giveDose(input: GiveDoseInput & ShownDose): Promise<GiveDoseResult> {
  const session = { uid: input.user.uid, householdId: input.householdId };
  if (isBrowserOffline()) {
    // Offline the dose is queued, and the server records a queued dose without asking: ask
    // "Already given?" here first, from this device's cache and its own waiting doses.
    const waiting = pendingDoseLogs(await waitingScannerIntents(session).catch(() => []), input.petId);
    const asked = await offlineDoseCheck(db, input, waiting);
    if (asked) return asked;
  }
  const answer = await runScannerIntent<Parameters<typeof doseAnswerOf>[0]>({
    session,
    capability: 'pets.dose.give',
    opId: input.opId,
    intent: doseIntent({
      petId: input.petId, courseId: input.courseId, occurrenceKey: input.occurrenceKey, occurrenceAt: input.occurrenceAt,
      givenAt: input.givenAt, notes: input.notes, confirm: input.confirm ?? null, medication: input.medication, dosage: input.dosage,
      display: { byName: input.user.name, ...(input.petName ? { petName: input.petName } : {}) },
    }),
  });
  if (answer.state === 'refused') throw new PetsWriteRefused(answer.code, petsRefusalMessage(answer.code));
  if (answer.state === 'queued') return { status: 'queued', logId: answer.opId, occurrence: null, nextAfter: null, durable: answer.durable };
  const result = doseAnswerOf(answer.data);
  // A refusal of the dose itself (a future or too old time, a finished course, an occurrence the schedule lacks).
  if (result.status === 'refused') throw new MedicationActionError(result.reason as MedicationActionError['reason']);
  return result as GiveDoseResult;
}

/**
 * The Undo of a dose this person just recorded, by its operation id (the log id): removed from
 * this device when never sent, else reversed by the server (`pets.dose.undo`: the same person,
 * inside the window, the record unchanged since; the course's pointer moves off it).
 */
export async function undoDosePress(input: { householdId: string; uid: string; opId: string }): Promise<UndoPressOutcome> {
  const answer = await undoScannerIntent({ session: { uid: input.uid, householdId: input.householdId }, capability: 'pets.dose.give', opId: input.opId });
  if (answer.state === 'removed' || answer.state === 'saved') return 'saved';
  if (answer.state === 'refused') {
    if (answer.code === 'already_undone') return 'saved';
    throw new PetsWriteRefused(answer.code, petsRefusalMessage(answer.code, true));
  }
  return undoQueuedOutcome(answer);
}

/** The history's dose delete by log id (still a client write under the rules). */
export const undoDose = (input: Rest<typeof runUndoDose>) => runUndoDose(db, input);
export const logOneOffDose = (input: Rest<typeof runOneOffDose>) => runOneOffDose(db, input);
export const saveCourse = (input: Rest<typeof runSaveCourse>) => runSaveCourse(db, input);
export const finishCourse = (input: Rest<typeof runFinishCourse>) => runFinishCourse(db, input);
export const resumeCourse = (input: Rest<typeof runResumeCourse>) => runResumeCourse(db, input);
export const confirmLegacy = (input: Rest<typeof runConfirmLegacy>) => runConfirmLegacy(db, input);
export const finishLegacy = (input: Rest<typeof runFinishLegacy>) => runFinishLegacy(db, input);
export const mergeLegacy = (input: Rest<typeof runMergeLegacy>) => runMergeLegacy(db, input);
