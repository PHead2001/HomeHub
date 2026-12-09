import 'server-only';

import { randomUUID } from 'node:crypto';
import { adminDb, adminStorageBucket } from '@/lib/server/firebase-admin';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { isProofImageType, PROOF_IMAGE_TYPES } from '@/lib/chores/proof';
import { authorizeDeviceAction, DEVICE_REQUEST_MAX_BYTES } from '@/lib/server/device-gate';
import { DeviceActionError } from '@/lib/server/device-errors';
import { deviceOperationContext } from '@/lib/server/operation-context';
import { checkRateBudgets, type RateBudget } from '@/lib/server/rate-budget';
import { reencodeImage, validateImageBytes } from '@/lib/server/proof-image';
import { TABLET_PHOTO_MAX_BYTES, TABLET_PHOTO_MAX_EDGE } from '@/lib/barcode/tablet-photo';
import { downloadUrlOf, libraryPhotos } from '@/lib/server/library-photo-uploads';
import { PetFeedingError } from '@/lib/server/pet-feeding';
import { setPetPhotoAs, type PetPinResult } from '@/lib/server/pet-records';
import { isDocId } from '@functions/shared/push-media';
import { ownedPhotoPath, petPhotoFolder } from '@/lib/pets/profile';
import { withoutEmails } from '@/lib/server/device-chores';

// A pet's photo from a registered wall tablet (PE3-8, OD-9d; docs/modules/devices/README.md,
// "Device actions: pets", and docs/modules/pets/README.md, "Wall tablet"). A device has no
// Storage access: the photo's bytes come to this device action, which passes the device action
// gate at PIN level (`pets.photo.upload`: the tablet, its household and generation, the person
// chosen in "Who's here?" with their tablet PIN, their own pets.editProfiles, the Pets section),
// and goes through the pipeline the kitchen tablet's product photos use (SH3-23,
// src/lib/server/device-library-photo.ts): the bytes checked by decoding them
// (`validateImageBytes`), re-encoded upright at most 1024 px with no metadata
// (`reencodeImage`), written by the Admin SDK into the pet's own folder (as a phone's upload,
// `households/{h}/pets/{petId}/<uuid>.<ext>`) with a download token, then set on the pet.

export type DevicePetPhotoRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  /** One per photo the tablet sends (kept across its retries): a retry answers as the first. */
  opId: unknown;
  petId: unknown;
  /** `image/jpeg`, `image/png` or `image/webp` (checked against the bytes themselves). */
  contentType?: unknown;
  /** The photo, base64 (at most `TABLET_PHOTO_MAX_BYTES` decoded). */
  data?: unknown;
  /** `true`: remove the pet's photo instead (no photo is sent). */
  remove?: unknown;
  /** Never sent: a PIN-level action does not wait in the offline queue (refused when present). */
  queued?: unknown;
};

export type DevicePetPhotoOptions = { clock?: () => Date; clientAddress?: string };

/** Durable upload budgets per tablet and per household (an hour each), as product photos have. */
export const PET_PHOTO_UPLOAD_BUDGETS = { devicePerHour: 20, householdPerHour: 60, windowMs: 60 * 60 * 1000 } as const;

export const petPhotoUploadBudgets = (householdId: string, deviceId: string): RateBudget[] => [
  { key: `pet-photo:device:${householdId}:${deviceId}`, limit: PET_PHOTO_UPLOAD_BUDGETS.devicePerHour, windowMs: PET_PHOTO_UPLOAD_BUDGETS.windowMs },
  { key: `pet-photo:household:${householdId}`, limit: PET_PHOTO_UPLOAD_BUDGETS.householdPerHour, windowMs: PET_PHOTO_UPLOAD_BUDGETS.windowMs },
];

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_BASE64_LENGTH = Math.ceil(TABLET_PHOTO_MAX_BYTES / 3) * 4;

type Upload = { kind: 'upload'; contentType: keyof typeof PROOF_IMAGE_TYPES; bytes: Uint8Array } | { kind: 'remove' };

/** The request's shape, before anything is read (`invalid_input`). */
const shaped = (input: DevicePetPhotoRequest | null | undefined): Upload => {
  if (!input || typeof input !== 'object') throw new DeviceActionError('invalid_input');
  const { data, ...rest } = input;
  // Everything but the photo within the usual device request budget; the photo has its own.
  if (exceedsPayloadBudget(rest, DEVICE_REQUEST_MAX_BYTES)) throw new DeviceActionError('invalid_input');
  if (input.queued !== undefined || !isDocId(input.petId)) throw new DeviceActionError('invalid_input');
  if (input.remove === true) {
    if (data !== undefined || input.contentType !== undefined) throw new DeviceActionError('invalid_input');
    return { kind: 'remove' };
  }
  if (input.remove !== undefined || !isProofImageType(input.contentType)) throw new DeviceActionError('invalid_input');
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_BASE64_LENGTH || data.length % 4 !== 0 || !BASE64.test(data)) {
    throw new DeviceActionError('invalid_input');
  }
  const bytes = new Uint8Array(Buffer.from(data, 'base64'));
  if (bytes.byteLength === 0 || bytes.byteLength > TABLET_PHOTO_MAX_BYTES) throw new DeviceActionError('invalid_input');
  return { kind: 'upload', contentType: input.contentType, bytes };
};

const asDeviceError = (error: unknown): never => {
  if (error instanceof PetFeedingError) throw new DeviceActionError(error.reason === 'conflict' ? 'conflict' : 'invalid_input');
  throw error;
};

/**
 * `pets.photo.upload` (PIN level, never queued): a new photo for the pet, or `remove: true`.
 * In order: the request's shape (`invalid_input` before anything is read), the gate, then for a
 * photo one transaction with the gate's precheck (a retry of an opId already applied answers its
 * stored result without storing anything) and the durable upload budgets (`rate_limited`); the
 * bytes decoded (`invalid_input` when they are not the image they claim, `unavailable` when the
 * image library cannot load: fail closed), re-encoded and stored; then the pet's `photoUrl` set
 * in the gate's transaction (`setPetPhotoAs`: precheck, the pet, the write, finalize with the
 * PIN-level activity entry). A photo that is not then set on the pet (refused, failed, a replay)
 * is deleted again. After the commit the replaced photo is deleted when it is the pet's own
 * (`ownedPhotoPath`: its folder, or a legacy photo in the household's pets folder no other pet
 * uses), as on a phone.
 */
export async function setPetPhotoFromTablet(input: DevicePetPhotoRequest, options: DevicePetPhotoOptions = {}): Promise<PetPinResult> {
  const upload = shaped(input);
  const petId = input.petId as string;
  const clock = options.clock ?? (() => new Date());
  const authority = await authorizeDeviceAction({
    idToken: input.idToken as string,
    householdId: input.householdId as string,
    capability: 'pets.photo.upload',
    actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
    pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
    opId: input.opId as string,
  }, { clientAddress: options.clientAddress, clock: options.clock });
  const db = adminDb;
  const householdId = authority.householdId;
  const pet = db.collection('households').doc(householdId).collection('pets').doc(petId);
  const ctx = { ...deviceOperationContext(authority), authority };

  let photoUrl = '';
  let stored: { path: string; remove: () => Promise<void> } | null = null;
  const bucket = adminStorageBucket();
  if (upload.kind === 'upload') {
    const begun = await db.runTransaction(async (tx): Promise<PetPinResult | null> => {
      const { replay } = (await authority.hooks.precheck(tx)) ?? {};
      if (replay) {
        if (replay.targetPath !== pet.path) throw new DeviceActionError('conflict');
        return { ...(replay.summary.result as PetPinResult), replayed: true } as PetPinResult;
      }
      const budget = await checkRateBudgets(tx, db, petPhotoUploadBudgets(householdId, authority.deviceId), clock().getTime());
      if (!budget.ok) throw new DeviceActionError('rate_limited');
      budget.record();
      return null;
    });
    if (begun) return withoutEmails(begun);
    let encoded: Uint8Array;
    try {
      const check = await validateImageBytes(upload.bytes, upload.contentType, TABLET_PHOTO_MAX_BYTES);
      if (!check.ok) {
        console.warn('A tablet pet photo failed validation', check.reason);
        throw new DeviceActionError('invalid_input');
      }
      encoded = await reencodeImage(upload.bytes, upload.contentType, TABLET_PHOTO_MAX_EDGE);
    } catch (error) {
      if (error instanceof DeviceActionError) throw error;
      console.error('A tablet pet photo could not be checked', error instanceof Error ? error.message : String(error));
      throw new DeviceActionError('unavailable');
    }
    if (!bucket) throw new DeviceActionError('unavailable');
    const path = `${petPhotoFolder(householdId, petId)}${randomUUID()}.${PROOF_IMAGE_TYPES[upload.contentType]}`;
    // The object's own download token: the link the pet stores, as a phone's upload gets one.
    const token = randomUUID();
    try {
      // Create-only: the write fails rather than replace an object already at this path.
      await bucket.file(path).save(encoded, {
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
        contentType: upload.contentType,
        metadata: { contentType: upload.contentType, metadata: { firebaseStorageDownloadTokens: token, deviceId: authority.deviceId } },
      });
    } catch (error) {
      console.error('A tablet pet photo could not be stored', error instanceof Error ? error.message : String(error));
      throw new DeviceActionError('unavailable');
    }
    photoUrl = downloadUrlOf(libraryPhotos.host(), bucket.name, path, token);
    stored = { path, remove: () => bucket.file(path).delete({ ignoreNotFound: true }).then(() => undefined) };
  }

  let outcome: Awaited<ReturnType<typeof setPetPhotoAs>>;
  try {
    outcome = await setPetPhotoAs(db, householdId, { petId, photoUrl }, ctx).catch(asDeviceError);
  } catch (error) {
    await stored?.remove().catch(() => undefined);
    throw error;
  }
  // Not set on the pet (a replay answered, nothing changed, refused): nothing may keep it.
  if (stored && (outcome.result.status !== 'saved' || outcome.result.replayed)) await stored.remove().catch(() => undefined);
  if (outcome.replacedPhotoUrl) await deleteReplacedPhoto(householdId, petId, outcome.replacedPhotoUrl, bucket);
  return withoutEmails(outcome.result);
}

/** The replaced photo, only when it is this pet's own (PE-21f); a failure is logged (the pet is saved either way). Also a phone's edit's (personal-pets.ts). */
export async function deleteReplacedPhoto(householdId: string, petId: string, url: string, bucket: ReturnType<typeof adminStorageBucket>): Promise<void> {
  if (!bucket) return;
  try {
    let own = ownedPhotoPath(url, { householdId, petId, bucket: bucket.name });
    if (!own) return;
    if (!own.startsWith(petPhotoFolder(householdId, petId))) {
      const pets = await adminDb.collection('households').doc(householdId).collection('pets').get();
      const others = pets.docs.filter((entry) => entry.id !== petId).map((entry) => entry.get('photoUrl') as unknown);
      own = ownedPhotoPath(url, { householdId, petId, bucket: bucket.name, otherPetPhotoUrls: others });
      if (!own) return;
    }
    await bucket.file(own).delete({ ignoreNotFound: true });
  } catch (error) {
    console.warn('A replaced pet photo could not be removed', error instanceof Error ? error.message : String(error));
  }
}
