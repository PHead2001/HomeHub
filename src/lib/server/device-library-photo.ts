import 'server-only';

import { randomUUID } from 'node:crypto';
import { adminDb } from '@/lib/server/firebase-admin';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { isProofImageType, PROOF_IMAGE_TYPES } from '@/lib/chores/proof';
import { photoUrlAcceptedOnCreate } from '@/lib/barcode/library-writes';
import { authorizeDeviceAction, DEVICE_REQUEST_MAX_BYTES, type DeviceAuthority } from '@/lib/server/device-gate';
import { DeviceActionError } from '@/lib/server/device-errors';
import { checkRateBudgets } from '@/lib/server/rate-budget';
import { reencodeImage, validateImageBytes } from '@/lib/server/proof-image';
import {
  TABLET_PHOTO_MAX_BYTES,
  TABLET_PHOTO_MAX_EDGE,
  discardLibraryPhotoUpload,
  downloadUrlOf,
  isUploadId,
  libraryPhotoUploadBudgets,
  libraryPhotoUploadRefOf,
  libraryPhotos,
  pendingTicket,
  tabletPhotoPath,
  type RememberPhotoClaim,
} from '@/lib/server/library-photo-uploads';
import type { RememberOutcome } from '@/lib/server/library-operations';

// The kitchen tablet's product photo (SH3-23; docs/modules/devices/README.md, "Device actions:
// pantry", and docs/modules/barcode-library/README.md, "Tablet photos"). A registered device has
// no Storage access and no Storage rule: the photo's bytes come to these device actions, which pass
// the device action gate (`authorizeDeviceAction`: the tablet, its household and generation, the
// person chosen in "Who's here?", that person's own shopping.edit, the Shopping section switch;
// face level, `staged`), and the server checks, writes and later binds or removes the photo
// (src/lib/server/library-photo-uploads.ts). The card actions (src/lib/server/device-pantry.ts,
// src/lib/server/device-shopping.ts) turn the card's `remember.photoUpload` into a claim bound
// to the calling tablet with `deviceRememberOf` and settle it with `settlePhotoClaim`.

export type DevicePhotoRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  /** The tablet's id for this photo (a lower-case UUID), kept across its retries. */
  uploadId: unknown;
  /** `image/jpeg`, `image/png` or `image/webp` (checked against the bytes themselves). */
  contentType?: unknown;
  /** The photo, base64 (at most `TABLET_PHOTO_MAX_BYTES` decoded). */
  data?: unknown;
  /** Never sent: an upload does not wait in the offline queue (refused when present). */
  queued?: unknown;
};

export type DevicePhotoOptions = { clock?: () => Date; clientAddress?: string };

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The longest base64 text `TABLET_PHOTO_MAX_BYTES` can take. */
const MAX_BASE64_LENGTH = Math.ceil(TABLET_PHOTO_MAX_BYTES / 3) * 4;

const shaped = (input: DevicePhotoRequest | null | undefined): DevicePhotoRequest => {
  if (!input || typeof input !== 'object') throw new DeviceActionError('invalid_input');
  // Everything but the photo within the usual device request budget; the photo has its own.
  const { data: _data, ...rest } = input;
  void _data;
  if (exceedsPayloadBudget(rest, DEVICE_REQUEST_MAX_BYTES)) throw new DeviceActionError('invalid_input');
  if (input.queued !== undefined) throw new DeviceActionError('invalid_input');
  if (!isUploadId(input.uploadId)) throw new DeviceActionError('invalid_input');
  return input;
};

const authorize = (capability: 'library.photo' | 'library.photo.discard', input: DevicePhotoRequest, options: DevicePhotoOptions) => authorizeDeviceAction({
  idToken: input.idToken as string,
  householdId: input.householdId as string,
  capability,
  actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
  pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
}, { clientAddress: options.clientAddress, clock: options.clock });

const ticketHooks = (authority: DeviceAuthority) => ({
  precheck: (tx: FirebaseFirestore.Transaction) => authority.hooks.precheck(tx),
  finalize: (tx: FirebaseFirestore.Transaction, path: string) => authority.hooks.finalize(tx, { targetPath: path, summary: {} }),
});

/**
 * `library.photo`: one product photo for the scan card, from the selected person. In order: the
 * request's shape (an upload id, one of three image types, base64 within 640 KB: `invalid_input`
 * before anything is read), the gate, then in one transaction (the gate's precheck re-run inside
 * it) the durable upload budgets (`rate_limited`) and a `pending` ticket; then the bytes are
 * decoded (`validateImageBytes`: the declared format by the file's own signature, one still image,
 * at most 4096 px a side, every pixel decoded; `invalid_input` otherwise, and `unavailable` when
 * the image library cannot load: fail closed), re-encoded (upright, at most 1024 px, no metadata),
 * written with the Admin SDK at the path the server chooses, and the ticket marked `ready` with
 * the photo's download URL. A refused or failed upload leaves neither ticket nor photo. A retry
 * with the same upload id answers `ready` again without writing; another tablet's id is
 * `conflict`. The answer carries the upload id only.
 */
export async function uploadLibraryPhotoFromTablet(input: DevicePhotoRequest, options: DevicePhotoOptions = {}): Promise<{ uploadId: string; status: 'ready' }> {
  const request = shaped(input);
  const uploadId = request.uploadId as string;
  if (!isProofImageType(request.contentType)) throw new DeviceActionError('invalid_input');
  const contentType = request.contentType;
  const data = request.data;
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_BASE64_LENGTH || data.length % 4 !== 0 || !BASE64.test(data)) {
    throw new DeviceActionError('invalid_input');
  }
  const clock = options.clock ?? (() => new Date());
  const authority = await authorize('library.photo', request, options);
  const bytes = new Uint8Array(Buffer.from(data, 'base64'));
  if (bytes.byteLength === 0 || bytes.byteLength > TABLET_PHOTO_MAX_BYTES) throw new DeviceActionError('invalid_input');
  const db = adminDb;
  const householdId = authority.householdId;
  const ref = libraryPhotoUploadRefOf(db, householdId, uploadId);
  // A fresh object for every upload, named by the server, never by the tablet's upload id: an id
  // used again after a card took its photo (its ticket is gone then, and the product's `imagePath`
  // shows nothing usable) makes a new object, never a write over the product's photo.
  const path = tabletPhotoPath(householdId, randomUUID(), PROOF_IMAGE_TYPES[contentType]);
  const begun = await db.runTransaction(async (tx): Promise<'new' | 'ready' | 'busy'> => {
    await authority.hooks.precheck(tx);
    const existing = await tx.get(ref);
    if (existing.exists) {
      // A retry of this tablet's own upload: answered as it stands, never written twice.
      if (existing.get('deviceId') !== authority.deviceId) throw new DeviceActionError('conflict');
      return existing.get('state') === 'ready' ? 'ready' : 'busy';
    }
    const nowMs = clock().getTime();
    const budget = await checkRateBudgets(tx, db, libraryPhotoUploadBudgets(householdId, authority.deviceId), nowMs);
    if (!budget.ok) throw new DeviceActionError('rate_limited');
    budget.record();
    tx.create(ref, pendingTicket({ deviceId: authority.deviceId, generation: authority.generation, actorUid: authority.actor!.uid, path, contentType, nowMs }));
    authority.hooks.finalize(tx, { targetPath: ref.path, summary: {} });
    return 'new';
  });
  if (begun === 'ready') return { uploadId, status: 'ready' };
  if (begun === 'busy') throw new DeviceActionError('busy');
  // From here on a refusal removes the ticket (and the photo, if it was written).
  const refuse = async (code: 'invalid_input' | 'unavailable' | 'failed'): Promise<never> => {
    await discardLibraryPhotoUpload(db, householdId, { uploadId, deviceId: authority.deviceId }).catch(() => undefined);
    throw new DeviceActionError(code);
  };
  let encoded: Uint8Array;
  try {
    const check = await validateImageBytes(bytes, contentType, TABLET_PHOTO_MAX_BYTES);
    if (!check.ok) {
      console.warn('A tablet product photo failed validation', check.reason);
      return await refuse('invalid_input');
    }
    encoded = await reencodeImage(bytes, contentType, TABLET_PHOTO_MAX_EDGE);
  } catch (error) {
    if (error instanceof DeviceActionError) throw error;
    console.error('A tablet product photo could not be checked', error instanceof Error ? error.message : String(error));
    return refuse('unavailable');
  }
  const bucket = libraryPhotos.bucket();
  if (!bucket) return refuse('unavailable');
  // The object's own download token: the link a product stores, as a phone's upload gets one.
  const token = randomUUID();
  const imageUrl = downloadUrlOf(libraryPhotos.host(), bucket.name, path, token);
  if (!photoUrlAcceptedOnCreate(householdId, imageUrl)) {
    console.error('Tablet product photos are misconfigured: the bucket\'s download links are not ones the library accepts');
    return refuse('unavailable');
  }
  try {
    // Create-only: the write fails rather than replace an object already at this path.
    await bucket.file(path).save(encoded, {
      resumable: false,
      preconditionOpts: { ifGenerationMatch: 0 },
      contentType,
      metadata: { contentType, metadata: { firebaseStorageDownloadTokens: token, uploadId, deviceId: authority.deviceId } },
    });
  } catch (error) {
    console.error('A tablet product photo could not be stored', error instanceof Error ? error.message : String(error));
    return refuse('unavailable');
  }
  const ready = await db.runTransaction(async (tx) => {
    const ticket = await tx.get(ref);
    if (!ticket.exists || ticket.get('deviceId') !== authority.deviceId || ticket.get('state') !== 'pending') return false;
    tx.update(ref, { state: 'ready', imageUrl });
    return true;
  }).catch(() => false);
  if (!ready) {
    // Discarded (Skip) or swept while it was being written: nothing may point at it.
    await bucket.file(path).delete({ ignoreNotFound: true }).catch(() => undefined);
    throw new DeviceActionError('failed');
  }
  return { uploadId, status: 'ready' };
}

/**
 * `library.photo.discard`: Skip on a card whose photo was uploaded (or a card that closed without
 * its action taking it). Removes this tablet's own ticket in a transaction (the gate's precheck
 * inside it), then the photo unless a product holds it. `gone` when there is no such ticket of
 * this tablet (taken by the action, discarded or swept already, or another tablet's): nothing
 * is deleted.
 */
export async function discardLibraryPhotoFromTablet(input: DevicePhotoRequest, options: DevicePhotoOptions = {}): Promise<{ status: 'discarded' | 'gone' }> {
  const request = shaped(input);
  const authority = await authorize('library.photo.discard', request, options);
  return discardLibraryPhotoUpload(adminDb, authority.householdId, { uploadId: request.uploadId as string, deviceId: authority.deviceId }, ticketHooks(authority));
}

const OPEN_FOOD_FACTS_IMAGE = /^https:\/\/(images|static)[.]openfoodfacts[.](org|net)\/[^?#]*([?].*)?$/;

/**
 * A card's `remember` on the tablet path (SH3-23): `photoUpload` (the tablet's upload id) becomes
 * a claim bound to the calling tablet, and is removed from `remember`. A tablet never names a
 * Storage photo itself: an `imagePath`, or an `imageUrl` other than an Open Food Facts image (the
 * card's prefill from a lookup), is `invalid_input`.
 */
export function deviceRememberOf(remember: unknown, deviceId: string): { remember: unknown; claim: RememberPhotoClaim | null } {
  if (!remember || typeof remember !== 'object' || Array.isArray(remember)) return { remember, claim: null };
  const { photoUpload, ...rest } = remember as Record<string, unknown>;
  if (rest.imagePath !== undefined && rest.imagePath !== null && rest.imagePath !== '') throw new DeviceActionError('invalid_input');
  if (rest.imageUrl !== undefined && rest.imageUrl !== null && rest.imageUrl !== '' && !(typeof rest.imageUrl === 'string' && OPEN_FOOD_FACTS_IMAGE.test(rest.imageUrl))) {
    throw new DeviceActionError('invalid_input');
  }
  if (photoUpload === undefined || photoUpload === null) return { remember: rest, claim: null };
  if (!isUploadId(photoUpload)) throw new DeviceActionError('invalid_input');
  return { remember: rest, claim: { uploadId: photoUpload, deviceId } };
}

/**
 * Runs a card action with a photo claim and settles the upload: kept only when the action's
 * library save took it (`library.photo: 'saved'`, the ticket deleted in that transaction);
 * otherwise (the product was saved already, the action wrote nothing, a replay of an action that
 * did not take it, or the action failed) the ticket is removed and the photo with it. A
 * `settle` failure never changes the action's answer: upkeep removes what is left.
 */
export async function withPhotoClaim<T extends object>(householdId: string, claim: RememberPhotoClaim | null, run: () => Promise<T>): Promise<T> {
  if (!claim) return run();
  const settle = () => discardLibraryPhotoUpload(adminDb, householdId, claim).catch((error: unknown) => {
    console.warn('An unused tablet product photo could not be removed', error instanceof Error ? error.message : String(error));
  });
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await settle();
    throw error;
  }
  if ((result as { library?: RememberOutcome } | null)?.library?.photo !== 'saved') await settle();
  return result;
}
