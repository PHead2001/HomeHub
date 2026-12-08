import 'server-only';

import { Timestamp, type DocumentReference, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import { photoPathAcceptedOnCreate, photoUrlAcceptedOnCreate } from '@/lib/barcode/library-writes';
import { adminStorageBucket } from '@/lib/server/firebase-admin';
import type { RateBudget } from '@/lib/server/rate-budget';
import {
  LIBRARY_PHOTO_FOLDER,
  LIBRARY_PHOTO_UPLOAD_FOLDER,
  LIBRARY_PHOTO_UPLOAD_TTL_MS,
  TABLET_PHOTO_PREFIX,
  isTabletPhotoPath,
} from '@functions/shared/library-photo-uploads';

// Product photos from a wall tablet's scan card (SH3-23; docs/modules/barcode-library/README.md,
// "Tablet photos"). Registered devices have no Storage access and no Storage rule: the tablet sends
// the photo's bytes to a device action (src/lib/server/device-library-photo.ts), the server decodes
// and re-encodes them, chooses the path (`households/{h}/barcode-library/tablet-{objectId}.{ext}`, a fresh server UUID per upload,
// the folder and one-segment shape the library's rules and `photoPathAcceptedOnCreate` accept),
// writes them with the Admin SDK and records an upload ticket
// (`households/{h}/library-photo-uploads/{uploadId}`: the tablet, the person, the path, the
// download URL, `state` pending then ready, `expiresAt`). The card's Put in pantry or Add to list
// names the upload (`remember.photoUpload`), and the library save takes the ticket in the action's
// own transaction (`ticketPhoto` in `rememberWrite`): only then does a product point at the photo.
// Everything else removes the ticket in a transaction first and only then the photo
// (`discardLibraryPhotoUpload`: Skip, an action that did not take it; hourly upkeep once it
// expired, functions/src/library-photo-sweep.ts), so a photo a product holds is never deleted.

/** A card action's reference to a tablet upload, bound by the device layer to the calling tablet. */
export type RememberPhotoClaim = { uploadId: string; deviceId: string };

/** A product an Undo removed: its managed photo, and whether its own action took a tablet upload for it. */
export type UndonePhoto = { path: string; viaTicket: boolean };

export { TABLET_PHOTO_MAX_BYTES, TABLET_PHOTO_MAX_EDGE } from '@/lib/barcode/tablet-photo';

/**
 * Uploads per rolling hour (durable `rateBudgets`): per tablet and per household (several tablets
 * share it). Each upload is checked and written once; a retry of the same upload id is free.
 */
export const LIBRARY_PHOTO_UPLOAD_BUDGETS = { devicePerHour: 30, householdPerHour: 120, windowMs: 60 * 60 * 1000 } as const;

export const libraryPhotoUploadBudgets = (householdId: string, deviceId: string): RateBudget[] => [
  { key: `library-photo:device:${householdId}:${deviceId}`, limit: LIBRARY_PHOTO_UPLOAD_BUDGETS.devicePerHour, windowMs: LIBRARY_PHOTO_UPLOAD_BUDGETS.windowMs },
  { key: `library-photo:household:${householdId}`, limit: LIBRARY_PHOTO_UPLOAD_BUDGETS.householdPerHour, windowMs: LIBRARY_PHOTO_UPLOAD_BUDGETS.windowMs },
];

const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An upload id: a lower-case UUID the tablet makes once per photo (its retries reuse it). */
export const isUploadId = (value: unknown): value is string => typeof value === 'string' && UPLOAD_ID.test(value);

export const libraryPhotoUploadRefOf = (db: Firestore, householdId: string, uploadId: string): DocumentReference =>
  db.collection('households').doc(householdId).collection(LIBRARY_PHOTO_UPLOAD_FOLDER).doc(uploadId);

/**
 * The object path the server chooses for an upload: `objectId` is a fresh server UUID, never the
 * tablet's upload id, so no request can name an object a product already holds.
 */
export const tabletPhotoPath = (householdId: string, objectId: string, extension: string) =>
  `households/${householdId}/${LIBRARY_PHOTO_FOLDER}/${TABLET_PHOTO_PREFIX}${objectId}.${extension}`;

/** A Firebase Storage download URL (the shape the library rules accept), with the object's own token. */
export const downloadUrlOf = (host: string, bucketName: string, path: string, token: string) =>
  `${host}/v0/b/${bucketName}/o/${encodeURIComponent(path)}?alt=media&token=${encodeURIComponent(token)}`;

/** The part of a Storage bucket these operations use (the Admin SDK bucket, or a test double). */
export type LibraryPhotoBucket = {
  name: string;
  file(path: string): {
    save(data: Uint8Array, options: { resumable: false; preconditionOpts: { ifGenerationMatch: 0 }; contentType: string; metadata: { contentType: string; metadata: Record<string, string> } }): Promise<unknown>;
    getMetadata(): Promise<[{ metadata?: Record<string, unknown> | null }]>;
    delete(options?: { ignoreNotFound?: boolean }): Promise<unknown>;
  };
};

/** Where photos are written and how their links read. Tests replace both. */
export const libraryPhotos: { bucket: () => LibraryPhotoBucket | null; host: () => string } = {
  bucket: () => adminStorageBucket() as unknown as LibraryPhotoBucket | null,
  host: () => {
    const emulator = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    return emulator ? `http://${emulator}` : 'https://firebasestorage.googleapis.com';
  },
};

/** The ticket a new upload starts with (`pending` until its photo is written). */
export const pendingTicket = (input: { deviceId: string; generation: number; actorUid: string; path: string; contentType: string; nowMs: number }) => ({
  deviceId: input.deviceId,
  generation: input.generation,
  actorUid: input.actorUid,
  path: input.path,
  contentType: input.contentType,
  state: 'pending',
  createdAt: Timestamp.fromMillis(input.nowMs),
  expiresAt: Timestamp.fromMillis(input.nowMs + LIBRARY_PHOTO_UPLOAD_TTL_MS),
});

/**
 * The photo a card action may take from a ticket (read in its transaction): a `ready` upload of
 * this household, made by the claiming tablet, not expired, with the path and URL the library
 * accepts. Null otherwise (gone, still pending, expired, malformed): the product is then saved
 * without it. A ticket of another tablet never reaches here (`rememberRead` refuses it).
 */
export const ticketPhoto = (ticket: DocumentSnapshot | null, householdId: string, claim: RememberPhotoClaim, nowMs: number): { imageUrl: string; imagePath: string } | null => {
  if (!ticket?.exists || ticket.get('deviceId') !== claim.deviceId || ticket.get('state') !== 'ready') return null;
  const expiresAt = ticket.get('expiresAt');
  if (!(expiresAt instanceof Timestamp) || expiresAt.toMillis() <= nowMs) return null;
  const imagePath = ticket.get('path');
  const imageUrl = ticket.get('imageUrl');
  if (!isTabletPhotoPath(imagePath, householdId) || !photoPathAcceptedOnCreate(householdId, imagePath)) return null;
  if (typeof imageUrl !== 'string' || !imageUrl || !photoUrlAcceptedOnCreate(householdId, imageUrl)) return null;
  return { imageUrl, imagePath };
};

/** True when no product of the household's library points at `path`. */
const unused = async (db: Firestore, householdId: string, path: string): Promise<boolean> => {
  const holders = await db.collection('households').doc(householdId).collection('barcode-library').where('imagePath', '==', path).limit(1).get();
  return holders.empty;
};

/**
 * Removes an upload nobody took: the ticket first, in a transaction (only this tablet's; a card
 * action that takes it commits only while it exists, so either that action has it or no one
 * ever will), then its photo, unless a product points at it. `gone` when there was no ticket of
 * this tablet (taken, discarded or swept already): nothing is deleted. `authorize` re-checks the
 * caller inside the transaction (the device gate's precheck). Best effort on the photo.
 */
export async function discardLibraryPhotoUpload(
  db: Firestore,
  householdId: string,
  input: { uploadId: string; deviceId: string },
  hooks?: { precheck?: (tx: FirebaseFirestore.Transaction) => Promise<unknown>; finalize?: (tx: FirebaseFirestore.Transaction, path: string) => void },
): Promise<{ status: 'discarded' | 'gone' }> {
  const ref = libraryPhotoUploadRefOf(db, householdId, input.uploadId);
  const path = await db.runTransaction(async (tx): Promise<string | null> => {
    await hooks?.precheck?.(tx);
    const ticket = await tx.get(ref);
    if (!ticket.exists || ticket.get('deviceId') !== input.deviceId) return null;
    tx.delete(ref);
    hooks?.finalize?.(tx, ref.path);
    const stored = ticket.get('path');
    return typeof stored === 'string' ? stored : '';
  });
  if (path === null) return { status: 'gone' };
  if (isTabletPhotoPath(path, householdId)) await deletePhotoUnlessUsed(db, householdId, path);
  return { status: 'discarded' };
}

/** Deletes a managed photo no product points at (best effort: a failure only leaves a file behind). */
export async function deletePhotoUnlessUsed(db: Firestore, householdId: string, path: string): Promise<boolean> {
  const bucket = libraryPhotos.bucket();
  if (!bucket) return false;
  try {
    if (!(await unused(db, householdId, path))) return false;
    await bucket.file(path).delete({ ignoreNotFound: true });
    return true;
  } catch (error) {
    console.warn('A product photo could not be removed', error instanceof Error ? error.message : String(error));
    return false;
  }
}

/**
 * After an Undo removed a product a card saved (SH3-23, the scan card's Undo): its photo is
 * deleted too, when it provably belongs to that action and nothing else holds it:
 * - a tablet upload the action took (its stored result says `photo: 'saved'`; the ticket was
 *   deleted in that action's transaction, so no other product was given it by the server);
 * - otherwise (a phone's own upload, whose path the client named) only an object uploaded by the
 *   person undoing it (`uploadedByUid` in its metadata, set by `uploadLibraryPhoto`), so a member
 *   who may not delete photos can never have the server delete someone else's.
 * Either way only while no product of the library points at it. Best effort.
 */
export async function removeUndonePhoto(db: Firestore, householdId: string, photo: UndonePhoto, actorUid: string): Promise<boolean> {
  if (!photoPathAcceptedOnCreate(householdId, photo.path)) return false;
  if (photo.viaTicket) {
    if (!isTabletPhotoPath(photo.path, householdId)) return false;
    return deletePhotoUnlessUsed(db, householdId, photo.path);
  }
  const bucket = libraryPhotos.bucket();
  if (!bucket) return false;
  try {
    const [meta] = await bucket.file(photo.path).getMetadata();
    if (meta.metadata?.uploadedByUid !== actorUid) return false;
  } catch {
    return false;
  }
  return deletePhotoUnlessUsed(db, householdId, photo.path);
}
