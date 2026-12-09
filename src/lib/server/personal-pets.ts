import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { authorizeMember, type IdTokenVerifier } from '@/lib/server/auth';
import { personalOperationContext, type OperationContext, type OperationUndoContext } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';
import { assertQueuedFresh, personalLedger } from '@/lib/server/personal-ops';
import type { DeviceCapability } from '@/lib/devices/action-policy';
import type { HouseholdPermission } from '@/lib/types';
import { PET_PERMISSIONS } from '@/lib/permissions';
import { MEDICATION_ACTION_PERMISSIONS } from '@/lib/pets/medication-permissions';
import {
  PetFeedingError,
  addCareAs,
  feedPetAs,
  undoCareAs,
  undoFeedAs,
  type CareAsResult,
  type FeedAsResult,
  type PetUndoOutcome,
} from '@/lib/server/pet-feeding';
import { giveDoseAs, undoDoseAs, type DoseAsResult } from '@/lib/server/pet-records';

// A person's Pets writes on the server (docs/modules/pets/README.md, "Server operations";
// audit 3 EH-23, EH-13, HH-03, HH-04): feeding (live, an earlier time, a replay from this
// device's queue) and its Undo, care entries and their Undo, and Give dose and its Undo. The
// personal counterpart of a wall tablet's Pets device actions (src/lib/server/device-pets.ts):
// each authorizes the person with `authorizeMember` (the ID token verified with revocation
// checked; an approved, current member of the household holding the permission the rules ask
// of a phone for that write: `pets.addLogs`, a dose's Undo `pets.addLogs` or
// `pets.deleteLogs`), checks the request names that same account (`wrong_account`: an
// offline entry made under another account is never applied under this one), refuses a queued
// replay older than the ledger can answer for (`stale_intent`), then runs the SAME operation a
// tablet runs (`feedPetAs`, `addCareAs`, `giveDoseAs` and their Undo), with
// `personalOperationContext`: the in-transaction re-check (HH-03) and the personal op ledger's
// hooks (src/lib/server/personal-ops.ts) for idempotency by opId and Undo by the same person.
// The author's name is the member record's display name (as a tablet's), the time the server's.
// Every personal feed is recorded as `pets.feed` (the 12-hour line is a tablet level, not a
// person's: a retry across it must replay, not conflict); a dose as `pets.dose.give`.

/** Request size budget (as a tablet's). */
export const PERSONAL_PETS_REQUEST_MAX_BYTES = 16 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PersonalPetsRequest = {
  idToken: unknown;
  householdId: unknown;
  /** The account the intent was made for (a queued entry keeps it); must be the token's. */
  uid: unknown;
  /** The client's idempotency key (a UUID taken once per press; a resend reuses it). */
  opId: unknown;
  /** A replay from the personal offline queue: when the entry was made (client clock, ISO). */
  queued?: { createdAt?: unknown } | null;
};

/**
 * `clock`: the server clock. The real time unless a test injects one: Pets runs at the real
 * time on every surface (a tablet's Pets actions too), because a feed's day, its "Feed again?"
 * check and a dose's window are judged against the server times Firestore stamps.
 */
export type PersonalPetsOptions = { clock?: () => Date; verify?: IdTokenVerifier };

/** The request names another account than the one signed in: never applied. */
export class PersonalPetsError extends Error {
  constructor(readonly code: 'wrong_account') {
    super(code);
    this.name = 'PersonalPetsError';
  }
}

type Authorized = { ctx: OperationContext & { undo?: OperationUndoContext['undo'] }; householdId: string; queuedAt: Date | null };

/** The permission (any of) each personal Pets capability needs: the rules' own for a phone's write. */
const PERMISSION_OF: Partial<Record<DeviceCapability, readonly HouseholdPermission[]>> = {
  'pets.feed': [PET_PERMISSIONS.addLogs],
  'pets.feed.undo': [PET_PERMISSIONS.addLogs],
  'pets.care.add': [PET_PERMISSIONS.addLogs],
  'pets.care.undo': [PET_PERMISSIONS.addLogs],
  'pets.dose.give': MEDICATION_ACTION_PERMISSIONS['pets.dose.give'],
  'pets.dose.undo': MEDICATION_ACTION_PERMISSIONS['pets.dose.undo'],
};

const authorize = async (capability: DeviceCapability, input: PersonalPetsRequest, options: PersonalPetsOptions): Promise<Authorized> => {
  if (!input || typeof input !== 'object' || exceedsPayloadBudget(input, PERSONAL_PETS_REQUEST_MAX_BYTES)) throw new OperationError('invalid');
  if (typeof input.opId !== 'string' || !UUID.test(input.opId)) throw new OperationError('invalid');
  const permission = PERMISSION_OF[capability];
  if (!permission) throw new OperationError('invalid');
  const opId = input.opId.toLowerCase();
  const member = await authorizeMember({ idToken: input.idToken, householdId: input.householdId }, permission, { verify: options.verify });
  if (input.uid !== member.uid) throw new PersonalPetsError('wrong_account');
  const now = (options.clock ?? (() => new Date()))();
  let queuedCreatedAt: string | null = null;
  if (input.queued !== undefined && input.queued !== null) {
    if (typeof input.queued !== 'object' || typeof input.queued.createdAt !== 'string') throw new OperationError('invalid');
    assertQueuedFresh(input.queued.createdAt, now);
    queuedCreatedAt = input.queued.createdAt;
  }
  // The author's name as a tablet records it: the member record's display name (never an email).
  const record = await adminDb.collection('households').doc(member.householdId).collection('members').doc(member.uid).get();
  const name = typeof record.get('displayName') === 'string' ? (record.get('displayName') as string) : '';
  const ledger = personalLedger({ db: adminDb, householdId: member.householdId, uid: member.uid, capability, opId, now, queuedCreatedAt });
  return {
    householdId: member.householdId,
    ctx: personalOperationContext({ uid: member.uid, name, recheck: member.recheck }, now, opId, ledger),
    // A queued replay happened at its own time (the device's clock, bounded above): never later than now.
    queuedAt: queuedCreatedAt ? new Date(Math.min(Date.parse(queuedCreatedAt), now.getTime())) : null,
  };
};

const undoContextOf = (ctx: Authorized['ctx']): OperationUndoContext => {
  if (!ctx.undo) throw new OperationError('invalid');
  return ctx as OperationUndoContext;
};

/** The Pets module's own errors as the neutral refusals (a missing pet or bad input is `invalid`). */
const neutral = (error: unknown): never => {
  if (error instanceof PetFeedingError) throw new OperationError(error.reason === 'conflict' ? 'conflict' : 'invalid');
  // An opId that is not a valid record id (`doseLogId`).
  if (error instanceof Error && /^invalid-(dose|record|feed)-operation$/.test(error.message)) throw new OperationError('invalid');
  throw error;
};

/** Plain JSON answers (ids, counts and names; never an email). */
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export type PersonalFeedIntent = {
  petId: unknown;
  portion: unknown;
  portionFromSlot?: unknown;
  food: unknown;
  comments?: unknown;
  confirm?: unknown;
  backdatedAt?: unknown;
};

/**
 * `pets.feed` for a person (Feed, the hold, the earlier-time dialog, the F picker, the
 * palette, the dashboard's Fed and the detailed form): `feedPetAs` with the person as
 * `loggedByUid`. Live: the "Feed again?" check against the state and the surviving feedings,
 * answered `needsConfirm` (nothing written, no ledger entry; the same opId comes back with the
 * answer). A queued replay is recorded at the device's time as an offline entry, never asked.
 */
export async function feedPetForMember(input: PersonalPetsRequest & PersonalFeedIntent, options: PersonalPetsOptions = {}): Promise<FeedAsResult> {
  const { ctx, householdId, queuedAt } = await authorize('pets.feed', input, options);
  return plain(await feedPetAs(adminDb, householdId, {
    petId: input.petId, portion: input.portion, portionFromSlot: input.portionFromSlot, food: input.food,
    comments: input.comments, confirm: input.confirm, backdatedAt: input.backdatedAt,
  }, ctx, { queuedAt }).catch(neutral));
}

/** `pets.feed.undo`: by the feed's opId only, by the same person, inside the window. */
export async function undoFeedForMember(input: PersonalPetsRequest & { petId?: unknown }, options: PersonalPetsOptions = {}): Promise<PetUndoOutcome> {
  const { ctx, householdId } = await authorize('pets.feed.undo', input, options);
  return plain(await undoFeedAs(adminDb, householdId, { petId: input.petId }, undoContextOf(ctx)).catch(neutral));
}

/** `pets.care.add`: a care entry by the person (a queued replay dated at the device's time). */
export async function addCareForMember(input: PersonalPetsRequest & { petId: unknown; activity: unknown; notes?: unknown }, options: PersonalPetsOptions = {}): Promise<CareAsResult> {
  const { ctx, householdId, queuedAt } = await authorize('pets.care.add', input, options);
  return plain(await addCareAs(adminDb, householdId, { petId: input.petId, activity: input.activity, notes: input.notes }, ctx, { queuedAt }).catch(neutral));
}

/** `pets.care.undo`: by the entry's opId only, by the same person, inside the window. */
export async function undoCareForMember(input: PersonalPetsRequest & { petId?: unknown }, options: PersonalPetsOptions = {}): Promise<PetUndoOutcome> {
  const { ctx, householdId } = await authorize('pets.care.undo', input, options);
  return plain(await undoCareAs(adminDb, householdId, { petId: input.petId }, undoContextOf(ctx)).catch(neutral));
}

export type PersonalDoseIntent = {
  petId: unknown;
  courseId: unknown;
  occurrenceKey: unknown;
  givenAt?: unknown;
  notes?: unknown;
  confirm?: unknown;
  medication?: unknown;
  dosage?: unknown;
  occurrenceAt?: unknown;
};

/**
 * `pets.dose.give` for a person (Give dose from a chip, the Medication tab or a reminder's
 * `?dose=` link): `giveDoseAs`. "Already given?" is answered `needsConfirm`, a refusal
 * (`refused` with its reason: a future or too old time, a finished course, an occurrence the
 * schedule does not have) writes nothing; a queued replay is an offline dose at the device's
 * time, recorded with the occurrence, medication and dosage Give dose showed.
 */
export async function giveDoseForMember(input: PersonalPetsRequest & PersonalDoseIntent, options: PersonalPetsOptions = {}): Promise<DoseAsResult> {
  const { ctx, householdId, queuedAt } = await authorize('pets.dose.give', input, options);
  return plain(await giveDoseAs(adminDb, householdId, {
    petId: input.petId, courseId: input.courseId, occurrenceKey: input.occurrenceKey, givenAt: input.givenAt, notes: input.notes,
    confirm: input.confirm, medication: input.medication, dosage: input.dosage, occurrenceAt: input.occurrenceAt,
  }, ctx, { queuedAt }).catch(neutral));
}

/** `pets.dose.undo`: by the dose's opId only, by the same person, inside the window. */
export async function undoDoseForMember(input: PersonalPetsRequest & { petId?: unknown }, options: PersonalPetsOptions = {}): Promise<PetUndoOutcome> {
  const { ctx, householdId } = await authorize('pets.dose.undo', input, options);
  return plain(await undoDoseAs(adminDb, householdId, { petId: input.petId }, undoContextOf(ctx)).catch(neutral));
}
