'use server';

import { timeServerAction } from '@/lib/server/action-timing';
import { AuthorizationError } from '@/lib/server/auth';
import { OperationError } from '@/lib/server/operation-errors';
import {
  PersonalPetsError,
  addCareForMember,
  feedPetForMember,
  giveDoseForMember,
  undoCareForMember,
  undoDoseForMember,
  undoFeedForMember,
} from '@/lib/server/personal-pets';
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
