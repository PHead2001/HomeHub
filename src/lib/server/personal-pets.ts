import 'server-only';

import { adminDb, adminStorageBucket } from '@/lib/server/firebase-admin';
import { serverNow } from '@/lib/server/clock';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { authorizeMember, type IdTokenVerifier } from '@/lib/server/auth';
import { personalOperationContext, type OperationContext, type OperationUndoContext } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';
import { assertQueuedFresh, personalLedger } from '@/lib/server/personal-ops';
import { DEVICE_ACTION_POLICY, type DeviceCapability } from '@/lib/devices/action-policy';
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
import {
  addNoteAs,
  addWeightAs,
  correctFeedTimeAs,
  createPetAs,
  deleteLogAs,
  deleteNoteAs,
  editNoteAs,
  editPetFormAs,
  finishLegacyAs,
  giveDoseAs,
  mergeLegacyAs,
  oneOffDoseAs,
  saveCourseAs,
  setCourseFinishedAs,
  setNotePinnedAs,
  undoDoseAs,
  type DoseAsResult,
  type OneOffDoseAsResult,
  type PetPinResult,
  type RecordAsResult,
} from '@/lib/server/pet-records';
import { deleteReplacedPhoto } from '@/lib/server/device-pet-photo';
import { petPhotoFolder, storagePathOfUrl } from '@/lib/pets/profile';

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

/**
 * Add pet and the Edit pet form decide only a calendar day (the day a confirmed meal plan takes
 * effect), never against a Firestore stamp: they read the one server clock tests may pin
 * (`serverNow`, EH-15), so against the emulator the day is the suite's pinned instant's.
 */
const calendarClock = (options: PersonalPetsOptions): PersonalPetsOptions => ({ ...options, clock: options.clock ?? (() => serverNow()) });

/** The request names another account than the one signed in: never applied. */
export class PersonalPetsError extends Error {
  constructor(readonly code: 'wrong_account') {
    super(code);
    this.name = 'PersonalPetsError';
  }
}

type Authorized = { ctx: OperationContext & { undo?: OperationUndoContext['undo'] }; householdId: string; queuedAt: Date | null };

/** The personal Pets operations a tablet does not have (a phone's one-off dose and legacy medication card). */
export type PersonalOnlyPetsCapability = 'pets.dose.oneOff' | 'pets.medication.finishLegacy' | 'pets.medication.mergeLegacy';
export type PersonalPetsCapability = DeviceCapability | PersonalOnlyPetsCapability;

/** The tablet's permission list for a capability (one place, R5): the gate's any-of. */
const policyPermissions = (capability: DeviceCapability): readonly HouseholdPermission[] => DEVICE_ACTION_POLICY[capability].permissions ?? [];

/**
 * The permission (any of) each personal Pets capability needs before anything is read: the
 * rules' own for a phone's write, the same lists a tablet's gate uses. Each operation then
 * applies its finer rule (an author within 10 minutes, pets.editProfiles for a pinned note's
 * delete, the medication table) against the permissions re-read in its transaction.
 */
const PERMISSION_OF: Partial<Record<PersonalPetsCapability, readonly HouseholdPermission[]>> = {
  'pets.feed': [PET_PERMISSIONS.addLogs],
  'pets.feed.undo': [PET_PERMISSIONS.addLogs],
  'pets.care.add': [PET_PERMISSIONS.addLogs],
  'pets.care.undo': [PET_PERMISSIONS.addLogs],
  'pets.dose.give': MEDICATION_ACTION_PERMISSIONS['pets.dose.give'],
  'pets.dose.undo': MEDICATION_ACTION_PERMISSIONS['pets.dose.undo'],
  'pets.note.add': policyPermissions('pets.note.add'),
  'pets.weight.add': policyPermissions('pets.weight.add'),
  'pets.note.pin': policyPermissions('pets.note.pin'),
  'pets.note.unpin': policyPermissions('pets.note.unpin'),
  'pets.note.editPinned': policyPermissions('pets.note.editPinned'),
  'pets.note.delete': policyPermissions('pets.note.delete'),
  'pets.log.delete': policyPermissions('pets.log.delete'),
  'pets.log.correctTime': policyPermissions('pets.log.correctTime'),
  'pets.course.edit': policyPermissions('pets.course.edit'),
  'pets.course.finish': policyPermissions('pets.course.finish'),
  'pets.course.resume': policyPermissions('pets.course.resume'),
  'pets.medication.confirmLegacy': policyPermissions('pets.medication.confirmLegacy'),
  'pets.profile.edit': [PET_PERMISSIONS.editProfiles],
  'pets.pet.create': policyPermissions('pets.pet.create'),
  'pets.dose.oneOff': MEDICATION_ACTION_PERMISSIONS['pets.dose.oneOff'],
  'pets.medication.finishLegacy': MEDICATION_ACTION_PERMISSIONS['pets.course.finish'],
  'pets.medication.mergeLegacy': MEDICATION_ACTION_PERMISSIONS['pets.course.edit'],
};

const authorize = async (capability: PersonalPetsCapability, input: PersonalPetsRequest, options: PersonalPetsOptions): Promise<Authorized> => {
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
  // The ledger keys by name only: a personal-only name is recorded as itself.
  const ledger = personalLedger({ db: adminDb, householdId: member.householdId, uid: member.uid, capability: capability as DeviceCapability, opId, now, queuedCreatedAt });
  return {
    householdId: member.householdId,
    // The re-check answers the member's current permissions (HH-03): the operations' finer rules read them.
    ctx: personalOperationContext({ uid: member.uid, name, recheck: member.recheckAuthority }, now, opId, ledger),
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


// --- Step 2: the rest of a person's Pets writes (EH-23 part 2) -----------------------------
// Each is the operation a wall tablet runs at PIN level (src/lib/server/pet-records.ts), or for
// a phone's own controls (a one-off dose, the legacy medication card, the whole Edit pet form)
// one written beside them in the same style; recorded by opId in the personal op ledger (a
// retry or a queued replay answers what the first run answered) and re-checked in the
// transaction (HH-03: the member's current permissions, which the operation's own rules read).

const pin = async <T,>(capability: PersonalPetsCapability, input: PersonalPetsRequest, options: PersonalPetsOptions, run: (ctx: OperationContext, householdId: string, queuedAt: Date | null) => Promise<T>): Promise<T> => {
  const { ctx, householdId, queuedAt } = await authorize(capability, input, options);
  // An operation may refuse its input before it returns a promise (a synchronous throw): the same refusal.
  return plain(await Promise.resolve().then(() => run(ctx, householdId, queuedAt)).catch(neutral));
};

/** `pets.note.add`: a dated entry or a pinned note (held to the cap on pinned notes). */
export const addNoteForMember = (input: PersonalPetsRequest & { petId: unknown; text: unknown; tag?: unknown; day?: unknown; pinned?: unknown }, options: PersonalPetsOptions = {}): Promise<RecordAsResult> =>
  pin('pets.note.add', input, options, (ctx, h, queuedAt) => addNoteAs(adminDb, h, { petId: input.petId, text: input.text, tag: input.tag, day: input.day, pinned: input.pinned }, ctx, { queuedAt }));

/** `pets.weight.add`: a weighing. */
export const addWeightForMember = (input: PersonalPetsRequest & { petId: unknown; value: unknown; unit: unknown; day?: unknown }, options: PersonalPetsOptions = {}): Promise<RecordAsResult> =>
  pin('pets.weight.add', input, options, (ctx, h, queuedAt) => addWeightAs(adminDb, h, { petId: input.petId, value: input.value, unit: input.unit, day: input.day }, ctx, { queuedAt }));

/** `pets.note.pin` / `pets.note.unpin` (pinning a pinned note shows it first). */
export const setNotePinnedForMember = (input: PersonalPetsRequest & { petId: unknown; noteId: unknown; pinned: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin(input.pinned === true ? 'pets.note.pin' : 'pets.note.unpin', input, options, (ctx, h) => setNotePinnedAs(adminDb, h, { petId: input.petId, noteId: input.noteId, pinned: input.pinned === true }, ctx));

/** `pets.note.editPinned`: a note's text and tag, bound to what the form opened with (`changed`, `gone`). */
export const editNoteForMember = (input: PersonalPetsRequest & { petId: unknown; noteId: unknown; expected: unknown; text: unknown; tag?: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin('pets.note.editPinned', input, options, (ctx, h) => editNoteAs(adminDb, h, { petId: input.petId, noteId: input.noteId, expected: input.expected, text: input.text, tag: input.tag }, ctx));

/** `pets.note.delete`. */
export const deleteNoteForMember = (input: PersonalPetsRequest & { petId: unknown; noteId: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin('pets.note.delete', input, options, (ctx, h) => deleteNoteAs(adminDb, h, { petId: input.petId, noteId: input.noteId }, ctx));

/** `pets.log.delete`: the history's delete of a feeding, care entry, dose or weighing, by log id. */
export const deleteLogForMember = (input: PersonalPetsRequest & { petId: unknown; kind: unknown; logId: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin('pets.log.delete', input, options, (ctx, h) => deleteLogAs(adminDb, h, { petId: input.petId, kind: input.kind, logId: input.logId }, ctx));

/** `pets.log.correctTime`: a feeding's effective time. */
export const correctFeedTimeForMember = (input: PersonalPetsRequest & { petId: unknown; logId: unknown; date: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin('pets.log.correctTime', input, options, (ctx, h) => correctFeedTimeAs(adminDb, h, { petId: input.petId, logId: input.logId, date: input.date }, ctx));

/** `pets.dose.oneOff`: a dose outside any course. */
export const oneOffDoseForMember = (input: PersonalPetsRequest & { petId: unknown; medication: unknown; dosage: unknown; notes?: unknown; givenAt?: unknown }, options: PersonalPetsOptions = {}): Promise<OneOffDoseAsResult> =>
  pin('pets.dose.oneOff', input, options, (ctx, h, queuedAt) => oneOffDoseAs(adminDb, h, { petId: input.petId, medication: input.medication, dosage: input.dosage, notes: input.notes, givenAt: input.givenAt }, ctx, { queuedAt }));

/** `pets.course.edit` (create or edit) and, with a legacy key, `pets.medication.confirmLegacy`. */
export const saveCourseForMember = (input: PersonalPetsRequest & { petId: unknown; courseId?: unknown; create?: unknown; values: unknown; legacyKey?: unknown; base?: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin(input.legacyKey !== undefined && input.legacyKey !== null ? 'pets.medication.confirmLegacy' : 'pets.course.edit', input, options, (ctx, h) =>
    saveCourseAs(adminDb, h, { petId: input.petId, courseId: input.courseId, create: input.create === true, values: input.values, legacyKey: input.legacyKey, base: input.base }, ctx));

/** `pets.course.finish` / `pets.course.resume`. */
export const setCourseFinishedForMember = (input: PersonalPetsRequest & { petId: unknown; courseId: unknown; finished: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin(input.finished === true ? 'pets.course.finish' : 'pets.course.resume', input, options, (ctx, h) => setCourseFinishedAs(adminDb, h, { petId: input.petId, courseId: input.courseId, finished: input.finished === true }, ctx));

/** `pets.medication.finishLegacy`: a legacy medication finished without a schedule. */
export const finishLegacyForMember = (input: PersonalPetsRequest & { petId: unknown; key: unknown; name: unknown; dosage: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin('pets.medication.finishLegacy', input, options, (ctx, h) => finishLegacyAs(adminDb, h, { petId: input.petId, key: input.key, name: input.name, dosage: input.dosage }, ctx));

/** `pets.medication.mergeLegacy`: a legacy name merged into an active course. */
export const mergeLegacyForMember = (input: PersonalPetsRequest & { petId: unknown; key: unknown; courseId: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin('pets.medication.mergeLegacy', input, options, (ctx, h) => mergeLegacyAs(adminDb, h, { petId: input.petId, key: input.key, courseId: input.courseId }, ctx));

/**
 * A photo a phone uploaded for this pet (Storage rules: its own folder), or `''` (none or
 * removed): only a download URL of this project's bucket inside the pet's own folder is
 * accepted (`invalid` otherwise), so a pet never points at another pet's or household's object.
 */
const ownPhotoUrl = (value: unknown, householdId: string, petId: unknown): string => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 2048 || typeof petId !== 'string') throw new OperationError('invalid');
  const path = storagePathOfUrl(value, adminStorageBucket()?.name ?? null);
  if (!path || !path.startsWith(petPhotoFolder(householdId, petId))) throw new OperationError('invalid');
  return value;
};

/** `pets.pet.create`: the Add pet form under the dialog's id, with the photo it uploaded first. */
export const createPetForMember = (input: PersonalPetsRequest & { petId: unknown; values: unknown; photoUrl?: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> =>
  pin('pets.pet.create', input, calendarClock(options), (ctx, h) => createPetAs(adminDb, h, { petId: input.petId, values: input.values, photoUrl: ownPhotoUrl(input.photoUrl, h, input.petId) }, ctx));

/**
 * `pets.profile.edit`: the whole Edit pet form (`editPetFormAs`). `photoUrl`: a new photo
 * uploaded to the pet's folder, `''` to remove it, null or absent to keep it. After the commit
 * the replaced photo is deleted when it is the pet's own (as a tablet's photo change).
 */
export async function editPetForMember(input: PersonalPetsRequest & { petId: unknown; values: unknown; photoUrl?: unknown }, options: PersonalPetsOptions = {}): Promise<PetPinResult> {
  const outcome = await pin('pets.profile.edit', input, calendarClock(options), (ctx, h) =>
    editPetFormAs(adminDb, h, { petId: input.petId, values: input.values, photoUrl: input.photoUrl === undefined || input.photoUrl === null ? null : ownPhotoUrl(input.photoUrl, h, input.petId) }, ctx)
      .then(async (result) => {
        if (result.replacedPhotoUrl && typeof input.petId === 'string') await deleteReplacedPhoto(h, input.petId, result.replacedPhotoUrl, adminStorageBucket());
        return result.result;
      }));
  return outcome;
}
