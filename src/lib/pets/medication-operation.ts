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
 * Since EH-23 part 2 the rest are server operations too (src/lib/pets/personal-records.ts):
 * the history's dose delete (`undoDose` by log id, `pets.log.delete`) and a one-off dose
 * (`pets.dose.oneOff`) go through the same queue (offline: stored on this device); course
 * create and edit (`pets.course.edit`), Finish and its Undo (`pets.course.finish`,
 * `pets.course.resume`) and the legacy card's Confirm, Finish and Merge
 * (`pets.medication.confirmLegacy`, `.finishLegacy`, `.mergeLegacy`) stay online only, as
 * before (`offline`). The client transactions in `medication-transaction.ts` are no longer
 * called by the app; they stay for the rules tests of what older clients write.
 */
import { db } from '@/lib/firebase';
import { isBrowserOffline } from '@/lib/firestore-offline';
import { runScannerIntent, undoScannerIntent, waitingScannerIntents } from '@/lib/scanner/scanner-client';
import { MedicationActionError, offlineDoseCheck, type GiveDoseInput, type GiveDoseResult } from './medication-transaction';
import type { CourseFields, CourseFormValues } from './medication-course';
import { doseAnswerOf, doseIntent, pendingDoseLogs, petsRefusalMessage, PetsWriteRefused, undoQueuedOutcome, type UndoPressOutcome } from './personal-writes';
import { deletePetLogPress, newPetsOpId, PetsOffline, PetsRecordRefused, runPetsRecord, type PetsRecordOutcome } from './personal-records';

export type { GiveDoseInput, GiveDoseResult } from './medication-transaction';
export { MedicationActionError } from './medication-transaction';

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

type Session = { householdId: string; user: { uid: string; name: string } };
const sessionOf = (input: Session) => ({ uid: input.user.uid, householdId: input.householdId });

const MEDICATION_REASONS = ['missing', 'finished', 'occurrence', 'future', 'too-old', 'conflict', 'offline', 'not-active', 'exists', 'changed'] as const;

/** A refusal in the medication dialogs' own reasons (`medicationRefusal` words them). */
const asMedicationError = (error: unknown): never => {
  if (error instanceof PetsOffline) throw new MedicationActionError('offline');
  if (error instanceof PetsRecordRefused) {
    const known = MEDICATION_REASONS.find((reason) => reason === error.reason);
    if (known) throw new MedicationActionError(known);
  }
  throw error;
};

/** A course write, online only: saved (or already so), refused in the dialogs' reasons. */
const courseWrite = (input: Session & { petId: string; petName?: string }, capability: Parameters<typeof runPetsRecord>[0]['capability'], intent: Record<string, unknown>, opId = newPetsOpId()) =>
  runPetsRecord({ session: sessionOf(input), capability, opId, intent: { petId: input.petId, ...intent }, display: { petName: input.petName, byName: input.user.name }, onlineOnly: true }).catch(asMedicationError);

/** The history's dose delete by log id (`pets.log.delete`; the course's pointer moves off it on the server). */
export const undoDose = (input: { householdId: string; uid: string; petId: string; logId: string; petName?: string }): Promise<PetsRecordOutcome> =>
  deletePetLogPress({ session: { uid: input.uid, householdId: input.householdId }, petId: input.petId, kind: 'medication-logs', logId: input.logId, petName: input.petName }).catch(asMedicationError);

/** A dose outside any course (`pets.dose.oneOff`), under the form's opId: queued when offline. */
export async function logOneOffDose(input: Session & { petId: string; petName?: string; opId: string; medication: string; dosage: string; notes?: string; givenAt: Date | null }): Promise<PetsRecordOutcome> {
  return runPetsRecord({
    session: sessionOf(input),
    capability: 'pets.dose.oneOff',
    opId: input.opId,
    intent: { petId: input.petId, medication: input.medication.trim(), dosage: input.dosage.trim(), notes: (input.notes ?? '').trim(), givenAt: input.givenAt ? input.givenAt.toISOString() : null },
    display: { petName: input.petName, byName: input.user.name },
  }).catch(asMedicationError);
}

/** Creates a course under the form's id, or edits an active one bound to what the form opened with (`base`). */
export const saveCourse = (input: Session & { petId: string; petName?: string; courseId: string; create: boolean; values: CourseFormValues; base?: Pick<CourseFields, 'name' | 'dosage' | 'schedule' | 'startDay' | 'endDay'> }) =>
  courseWrite(input, 'pets.course.edit', { courseId: input.courseId, create: input.create, values: input.values, ...(input.base ? { base: input.base } : {}) });

/** Finish a course (its Undo is `resumeCourse`). */
export const finishCourse = (input: Session & { petId: string; petName?: string; courseId: string }) => courseWrite(input, 'pets.course.finish', { courseId: input.courseId });

/** Resume a finished course. */
export const resumeCourse = (input: Session & { petId: string; petName?: string; courseId: string }) => courseWrite(input, 'pets.course.resume', { courseId: input.courseId });

/** Confirm a legacy medication's schedule (D-P8): a new course under the legacy name's id. */
export const confirmLegacy = (input: Session & { petId: string; petName?: string; key: string; values: CourseFormValues }) =>
  courseWrite(input, 'pets.medication.confirmLegacy', { legacyKey: input.key, values: input.values });

/** "No more doses" for a legacy medication without a schedule. */
export const finishLegacy = (input: Session & { petId: string; petName?: string; key: string; name: string; dosage: string }) =>
  courseWrite(input, 'pets.medication.finishLegacy', { key: input.key, name: input.name, dosage: input.dosage });

/** Merge a legacy name into an active course. */
export const mergeLegacy = (input: Session & { petId: string; petName?: string; key: string; courseId: string }) =>
  courseWrite(input, 'pets.medication.mergeLegacy', { key: input.key, courseId: input.courseId });
