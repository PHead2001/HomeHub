'use server';

import { timeServerAction } from '@/lib/server/action-timing';
import { AuthorizationError } from '@/lib/server/auth';
import { OperationError } from '@/lib/server/operation-errors';
import {
  PersonalPetsError,
  addCareForMember,
  addNoteForMember,
  addWeightForMember,
  correctFeedTimeForMember,
  createPetForMember,
  deleteLogForMember,
  deleteNoteForMember,
  editNoteForMember,
  editPetForMember,
  feedPetForMember,
  finishLegacyForMember,
  giveDoseForMember,
  mergeLegacyForMember,
  oneOffDoseForMember,
  saveCourseForMember,
  setCourseFinishedForMember,
  setNotePinnedForMember,
  undoCareForMember,
  undoDoseForMember,
  undoFeedForMember,
} from '@/lib/server/personal-pets';
import type { CourseFormValues } from '@/lib/pets/medication-course';
import type { NoteTag } from '@/lib/pets/notes';
import type { PetFormState } from '@/lib/pets/pet-draft';
import type { PersonalScanRefusal } from '@/lib/scanner/refusals';

// A person's Pets writes (docs/modules/pets/README.md, "Server operations"; audit 3 EH-23):
// a feeding (every feeding entry point on a phone or desktop) and its Undo, a care entry and
// its Undo, Give dose and its Undo. Each authorizes the person (`authorizeMember`, revocation
// aware) and runs the shared operation a wall tablet runs, with the personal op ledger. They are
// sent through the personal offline queue (src/lib/scanner/), so an answer carries a refusal code
// the queue and the screens act on (`PersonalScanRefusal`). Logic: src/lib/server/personal-pets.ts.
// Each call logs one timing line (PF-7, `timeServerAction`) as `pets.<action>` with its outcome.

export type PetsActionResult<T> = { ok: true; data: T } | { ok: false; code: PersonalScanRefusal };

type Request = { idToken: string; householdId: string; uid: string; opId: string; queued?: { createdAt: string } };

const run = <T>(action: string, label: string, work: () => Promise<T>): Promise<PetsActionResult<T>> =>
  timeServerAction(`pets.${action}`, async (): Promise<PetsActionResult<T>> => {
    try {
      return { ok: true, data: await work() };
    } catch (error) {
      if (error instanceof AuthorizationError) return { ok: false, code: error.code };
      if (error instanceof OperationError) return { ok: false, code: error.code };
      if (error instanceof PersonalPetsError) return { ok: false, code: error.code };
      console.error(`${label} failed`, error instanceof Error ? error.message : String(error));
      return { ok: false, code: 'failed' };
    }
  });

export type PersonalFeedInput = {
  petId: string;
  portion: { amount: number; unit: string };
  portionFromSlot?: boolean;
  food: string;
  comments?: string;
  /** The answer to "Feed again?" (the state it was shown for). */
  confirm?: { lastLogId: string | null; countToday: number; slotId?: string | null } | null;
  /** ISO; a chosen earlier time. */
  backdatedAt?: string | null;
};

export async function feedPetAction(input: Request & PersonalFeedInput) {
  return run('feedPet', 'Pets feed', () => feedPetForMember(input));
}

export async function undoFeedAction(input: Request & { petId?: string }) {
  return run('undoFeed', 'Pets feed Undo', () => undoFeedForMember(input));
}

export async function addCareAction(input: Request & { petId: string; activity: string; notes?: string }) {
  return run('addCare', 'Pets care entry', () => addCareForMember(input));
}

export async function undoCareAction(input: Request & { petId?: string }) {
  return run('undoCare', 'Pets care entry Undo', () => undoCareForMember(input));
}

export type PersonalDoseInput = {
  petId: string;
  courseId: string;
  occurrenceKey: string;
  /** The occurrence's instant (ms) Give dose showed. */
  occurrenceAt?: number;
  /** ISO; a chosen earlier given-at time. */
  givenAt?: string | null;
  notes?: string;
  confirm?: { lastLogId: string | null; occurrence?: string } | null;
  medication?: string;
  dosage?: string;
};

export async function giveDoseAction(input: Request & PersonalDoseInput) {
  return run('giveDose', 'Pets dose', () => giveDoseForMember(input));
}

export async function undoDoseAction(input: Request & { petId?: string }) {
  return run('undoDose', 'Pets dose Undo', () => undoDoseForMember(input));
}


// --- Step 2 (EH-23 part 2): the rest of a person's Pets writes ---------------------------------
// History deletes and a feeding's time correction, notes and weights, one-off doses, courses and
// the legacy medication card, Add pet and the Edit pet form. Same boundary and answers as above.

export async function addNoteAction(input: Request & { petId: string; text: string; tag?: NoteTag | null; day?: string; pinned?: boolean }) {
  return run('addNote', 'Pets note', () => addNoteForMember(input));
}

export async function addWeightAction(input: Request & { petId: string; value: number; unit: string; day?: string }) {
  return run('addWeight', 'Pets weight', () => addWeightForMember(input));
}

export async function pinNoteAction(input: Request & { petId: string; noteId: string }) {
  return run('pinNote', 'Pets note pin', () => setNotePinnedForMember({ ...input, pinned: true }));
}

export async function unpinNoteAction(input: Request & { petId: string; noteId: string }) {
  return run('unpinNote', 'Pets note unpin', () => setNotePinnedForMember({ ...input, pinned: false }));
}

export async function editNoteAction(input: Request & { petId: string; noteId: string; expected: { text: string; tag: NoteTag | null }; text: string; tag?: NoteTag | null }) {
  return run('editNote', 'Pets note edit', () => editNoteForMember(input));
}

export async function deleteNoteAction(input: Request & { petId: string; noteId: string }) {
  return run('deleteNote', 'Pets note delete', () => deleteNoteForMember(input));
}

export async function deleteLogAction(input: Request & { petId: string; kind: 'feeding-logs' | 'care-logs' | 'medication-logs' | 'weights'; logId: string }) {
  return run('deleteLog', 'Pets log delete', () => deleteLogForMember(input));
}

export async function correctFeedTimeAction(input: Request & { petId: string; logId: string; date: string }) {
  return run('correctFeedTime', 'Pets feeding time correction', () => correctFeedTimeForMember(input));
}

export async function oneOffDoseAction(input: Request & { petId: string; medication: string; dosage: string; notes?: string; givenAt?: string | null }) {
  return run('oneOffDose', 'Pets one-off dose', () => oneOffDoseForMember(input));
}

export async function saveCourseAction(input: Request & { petId: string; courseId?: string; create?: boolean; values: CourseFormValues; base?: unknown }) {
  return run('saveCourse', 'Pets course save', () => saveCourseForMember({ ...input, legacyKey: undefined }));
}

export async function confirmLegacyAction(input: Request & { petId: string; legacyKey: string; values: CourseFormValues }) {
  return run('confirmLegacy', 'Pets legacy medication confirm', () => saveCourseForMember({ ...input, create: true }));
}

export async function finishCourseAction(input: Request & { petId: string; courseId: string }) {
  return run('finishCourse', 'Pets course finish', () => setCourseFinishedForMember({ ...input, finished: true }));
}

export async function resumeCourseAction(input: Request & { petId: string; courseId: string }) {
  return run('resumeCourse', 'Pets course resume', () => setCourseFinishedForMember({ ...input, finished: false }));
}

export async function finishLegacyAction(input: Request & { petId: string; key: string; name: string; dosage: string }) {
  return run('finishLegacy', 'Pets legacy medication finish', () => finishLegacyForMember(input));
}

export async function mergeLegacyAction(input: Request & { petId: string; key: string; courseId: string }) {
  return run('mergeLegacy', 'Pets legacy medication merge', () => mergeLegacyForMember(input));
}

export async function createPetAction(input: Request & { petId: string; values: PetFormState; photoUrl?: string }) {
  return run('createPet', 'Pets create', () => createPetForMember(input));
}

export async function editPetAction(input: Request & { petId: string; values: PetFormState; photoUrl?: string | null }) {
  return run('editPet', 'Pets edit', () => editPetForMember(input));
}
