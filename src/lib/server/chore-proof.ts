import 'server-only';

import type { TxAuthorityCheck } from '@/lib/server/operation-context';
import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { safeTimeZone } from '@functions/shared/calendar';
import { isDocId } from '@functions/shared/push-media';
import { firebaseTokenRemover, type TokenRemover } from '@functions/shared/link-rotation';
import { applicationDefault } from 'firebase-admin/app';
import { completionEligibility, isChoreDocId, stringList } from '@/lib/chores/completion';
import {
  MAX_PROOF_BYTES,
  PROOF_IMAGE_TYPES,
  PROOF_UPLOAD_FOLDER,
  PROOF_UPLOAD_TTL_MS,
  isProofImageType,
  isProofPathFor,
  needsPhotoProof,
  proofPath,
  proofTicketId,
  readProof,
  type BeginUploadOutcome,
  type ReviewOutcome,
  type SubmitOutcome,
  type ViewProofOutcome,
} from '@/lib/chores/proof';
import { checkRateBudgets, type RateBudget } from '@/lib/server/rate-budget';
import { validateProofImage, type ProofImageCheck } from '@/lib/server/proof-image';
import type { DocumentReference, DocumentSnapshot, Transaction } from 'firebase-admin/firestore';
import { publicDisplayName } from '@/lib/member-directory';
import { getMemberPermissions } from '@/lib/permissions';
import type { HouseholdMember, HouseholdPermission } from '@/lib/types';

/**
 * Audit 3 HH-11 (phase 6): how a proof photo's download tokens are removed. Firebase Storage's
 * own token API (`delete_token`), the one way that works in production and the Storage
 * emulator alike (writing the token list only adds to it in the emulator). Tests replace it.
 */
export const proofTokens: { remover: () => TokenRemover } = {
  remover: () => {
    const emulator = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    return firebaseTokenRemover(
      emulator ? `http://${emulator}` : 'https://firebasestorage.googleapis.com',
      async () => (emulator ? 'owner' : (await applicationDefault().getAccessToken()).access_token),
    );
  },
};

const tokenList = (raw: unknown): string[] =>
  typeof raw === 'string' ? raw.split(',').map((token) => token.trim()).filter(Boolean) : [];

/**
 * Removes every download token the uploader could have copied from a proof photo. False when
 * one is still there (the photo must then not be sent: a link to it would outlive the reader's
 * access). Two ways, and the re-read decides: each token through the token API (best effort:
 * what the Storage emulator honours), then a metadata update clearing the field (what
 * production honours; it also drops the fresh random token Storage issues in place of the
 * last, which nobody has seen and the emulator keeps).
 */
const removeDownloadTokens = async (bucket: ProofBucket, path: string): Promise<boolean> => {
  try {
    const [meta] = await bucket.file(path).getMetadata();
    const copied = tokenList(meta.metadata?.firebaseStorageDownloadTokens);
    const remove = proofTokens.remover();
    for (const token of copied) {
      await remove(bucket.name, path, token).catch((error: unknown) => {
        console.warn('The token API did not remove a proof photo token; clearing it instead', error instanceof Error ? error.message : String(error));
      });
    }
    await bucket.file(path).setMetadata({ metadata: { firebaseStorageDownloadTokens: null } });
    const [after] = await bucket.file(path).getMetadata();
    const left = new Set(tokenList(after.metadata?.firebaseStorageDownloadTokens));
    return copied.every((token) => !left.has(token));
  } catch (error) {
    console.error('A proof photo\'s download token could not be removed', error instanceof Error ? error.message : String(error));
    return false;
  }
};

/**
 * Photo proof for kids (CH-30) through the Admin SDK. Audit 3 HH-12, the upload lifecycle:
 * 1. `beginChoreProofUploadAs`: the server checks the chore is one this kid may send a photo
 *    for now (the same check as sending) and the upload budget, and issues a ticket
 *    (`households/{h}/proof-uploads/{uid}-{random}`): the one object path, content type, size
 *    limit and a 10-minute lifetime. The Storage rules accept the upload only as that ticket
 *    says, once (no overwrite).
 * 2. `submitChoreProofAs`: the server downloads the photo and decodes it
 *    (`validateProofImage`); only then is it marked `validated`, the only state in which the
 *    Storage rules let a reviewer read it. An invalid photo is deleted with its ticket.
 * 3. Abandoned tickets and their uploads are removed by hourly upkeep (`sweepProofUploads`).
 * Submitting needs `chores.complete` (the server action) and a child role; the photo must be
 * the ticket's, in Storage under this chore's folder, named for the caller, no bigger than
 * 5 MB, with the caller as `uploadedByUid`. The chore stays open
 * with `proof.status: 'pending'`: no points. Reviewing needs `chores.edit` and is never
 * by the person who sent the photo: approving completes the chore in one transaction,
 * credited to the kid at the instant they sent it; sending it back leaves it open
 * (`proof.status: 'rejected'`). Either way the photo is then deleted (best effort):
 * it is only kept while someone has to look at it. A review names the photo it saw
 * (`photoPath`) and is refused as `changed` when another photo is waiting by then. A
 * refused send deletes its upload, unless a pending proof already holds that photo.
 */

export class ChoreProofError extends Error {
  constructor(readonly code: 'invalid' | 'not-found') {
    super(code);
    this.name = 'ChoreProofError';
  }
}

/** The part of a Storage bucket these operations use (the Admin SDK bucket, or a test double). */
export type ProofBucket = {
  name: string;
  file(path: string): {
    exists(): Promise<[boolean]>;
    getMetadata(): Promise<[{ contentType?: string; size?: number | string; metadata?: Record<string, unknown> | null }]>;
    download(): Promise<[Uint8Array]>;
    /** A `null` value removes that key (Cloud Storage custom metadata). */
    setMetadata(metadata: { metadata: Record<string, string | null> }): Promise<unknown>;
    delete(options?: { ignoreNotFound?: boolean }): Promise<unknown>;
  };
};

const HOUR_MS = 60 * 60 * 1000;
/** HH-12: upload tickets per kid and per household in any rolling hour. */
export const PROOF_UPLOAD_BUDGETS = { perUploader: 10, perHousehold: 60, windowMs: HOUR_MS } as const;

const uploadBudgets = (householdId: string, uid: string): RateBudget[] => [
  { key: `proof-upload:household:${householdId}`, limit: PROOF_UPLOAD_BUDGETS.perHousehold, windowMs: PROOF_UPLOAD_BUDGETS.windowMs },
  { key: `proof-upload:uploader:${householdId}:${uid}`, limit: PROOF_UPLOAD_BUDGETS.perUploader, windowMs: PROOF_UPLOAD_BUDGETS.windowMs },
];

const ticketRef = (house: DocumentReference, ticketId: string) => house.collection(PROOF_UPLOAD_FOLDER).doc(ticketId);

type EligibilityRefusal = 'missing' | 'completed' | 'early' | 'not-required' | 'already-pending';

/**
 * Whether this kid may send a photo for this chore now. The one check both issuing a ticket and
 * sending the photo run, so they can never disagree. Throws `not-found` for a household that is
 * gone or being deleted.
 */
async function proofRefusal(tx: Transaction, house: DocumentReference, choreId: string, uid: string, now: Date): Promise<{ refusal: EligibilityRefusal | null; member: DocumentSnapshot; chore: DocumentSnapshot }> {
  const [home, member, chore] = await tx.getAll(house, house.collection('members').doc(uid), house.collection('chores').doc(choreId));
  if (!home.exists || home.get('deletingAt')) throw new ChoreProofError('not-found');
  if (!chore.exists) return { refusal: 'missing', member, chore };
  if (chore.get('isCompleted') === true) return { refusal: 'completed', member, chore };
  const templateId = chore.get('templateId');
  const template = typeof templateId === 'string' && isDocId(templateId) ? await tx.get(house.collection('chore-templates').doc(templateId)) : null;
  if (!needsPhotoProof(member.get('role'), template?.exists ? template.data() : null)) return { refusal: 'not-required', member, chore };
  if (completionEligibility(chore.data()!, now, safeTimeZone(home.get('timeZone'))) === 'early') return { refusal: 'early', member, chore };
  if (readProof(chore.get('proof'))?.status === 'pending') return { refusal: 'already-pending', member, chore };
  return { refusal: null, member, chore };
}

/**
 * HH-12 step 1: issues a one-time upload ticket for a photo of this chore (see the module
 * comment). Refused without a ticket, and without spending budget, when the chore cannot take
 * a photo from this kid now; `rate-limited` when the kid or the household has used up the
 * hour's uploads.
 */
export async function beginChoreProofUploadAs(
  db: Firestore,
  householdId: string,
  caller: { uid: string; authorize?: TxAuthorityCheck },
  input: { choreId?: unknown; contentType?: unknown },
  now: Date,
  nowMs: number = Date.now(),
): Promise<BeginUploadOutcome> {
  const house = houseOf(db, householdId);
  const choreId = choreIdOf(input?.choreId);
  if (!isProofImageType(input?.contentType)) throw new ChoreProofError('invalid');
  const contentType = input.contentType;
  const ticketId = `${caller.uid}-${randomUUID().replace(/-/g, '')}`;
  const path = proofPath(householdId, choreId, caller.uid, ticketId.slice(caller.uid.length + 1), PROOF_IMAGE_TYPES[contentType]);
  const expiresAt = new Date(nowMs + PROOF_UPLOAD_TTL_MS);
  return db.runTransaction(async (tx): Promise<BeginUploadOutcome> => {
    await caller.authorize?.(tx);
    const { refusal } = await proofRefusal(tx, house, choreId, caller.uid, now);
    if (refusal) return { choreId, status: 'refused', refused: refusal };
    const budget = await checkRateBudgets(tx, db, uploadBudgets(householdId, caller.uid), nowMs);
    if (!budget.ok) return { choreId, status: 'refused', refused: 'rate-limited' };
    budget.record();
    tx.create(ticketRef(house, ticketId), {
      uid: caller.uid,
      choreId,
      fileName: path.slice(path.lastIndexOf('/') + 1),
      path,
      contentType,
      maxBytes: MAX_PROOF_BYTES,
      createdAt: Timestamp.fromMillis(nowMs),
      expiresAt: Timestamp.fromDate(expiresAt),
    });
    return { choreId, status: 'ready', path, contentType, maxBytes: MAX_PROOF_BYTES, expiresAt: expiresAt.toISOString() };
  });
}

const houseOf = (db: Firestore, householdId: string) => {
  if (!isDocId(householdId)) throw new ChoreProofError('invalid');
  return db.collection('households').doc(householdId);
};

const choreIdOf = (value: unknown): string => {
  if (!isChoreDocId(value)) throw new ChoreProofError('invalid');
  return value;
};

/** The photo is there, within the limit, uploaded by the caller under this ticket as its content type. */
async function photoIsTheirs(bucket: ProofBucket | null, path: string, uid: string, ticket: { id: string; contentType: string }): Promise<boolean> {
  if (!bucket) return false;
  try {
    const file = bucket.file(path);
    const [exists] = await file.exists();
    if (!exists) return false;
    const [meta] = await file.getMetadata();
    const size = Number(meta.size ?? NaN);
    return meta.contentType === ticket.contentType && Number.isFinite(size) && size > 0 && size <= MAX_PROOF_BYTES
      && meta.metadata?.uploadedByUid === uid && meta.metadata?.ticket === ticket.id;
  } catch {
    return false;
  }
}

/** HH-12 step 2: the photo's own bytes, decoded; `null` when it could not be read at all. */
async function checkPhotoBytes(bucket: ProofBucket, path: string, contentType: string): Promise<ProofImageCheck | null> {
  if (!isProofImageType(contentType)) return { ok: false, reason: 'format' };
  try {
    const [bytes] = await bucket.file(path).download();
    return await validateProofImage(bytes, contentType);
  } catch {
    return null;
  }
}

/** Deletes proof photos nobody needs any more (best effort: a failure only leaves a file behind). */
export async function deleteProofPhotos(bucket: ProofBucket | null, paths: readonly string[]): Promise<void> {
  if (!bucket) return;
  await Promise.all([...new Set(paths)].map(path => bucket.file(path).delete({ ignoreNotFound: true }).catch(() => undefined)));
}

export async function submitChoreProofAs(
  db: Firestore,
  bucket: ProofBucket | null,
  householdId: string,
  caller: { uid: string; displayName?: string; authorize?: TxAuthorityCheck },
  input: { choreId?: unknown; photoPath?: unknown },
  now: Date,
): Promise<SubmitOutcome> {
  const house = houseOf(db, householdId);
  const choreId = choreIdOf(input?.choreId);
  if (!isProofPathFor(input.photoPath, householdId, choreId, caller.uid)) throw new ChoreProofError('invalid');
  const photoPath = input.photoPath;
  const ticketId = proofTicketId(photoPath);
  if (!ticketId) throw new ChoreProofError('invalid');
  const ticket = ticketRef(house, ticketId);
  // The ticket this photo was uploaded under (HH-12): issued to this kid, for this chore and path.
  const [issued, current] = await Promise.all([ticket.get(), house.collection('chores').doc(choreId).get()]);
  const ticketMatches = (snap: DocumentSnapshot) => snap.exists && snap.get('uid') === caller.uid
    && snap.get('choreId') === choreId && snap.get('path') === photoPath;
  // A retry of a send that already went through (its ticket is used up): the photo waits.
  if (!issued.exists && readProof(current.get('proof'))?.photoPath === photoPath) return { choreId, status: 'refused', refused: 'already-pending' };
  if (!ticketMatches(issued) || !bucket) return { choreId, status: 'refused', refused: 'photo-missing' };
  const contentType = String(issued.get('contentType'));
  if (!(await photoIsTheirs(bucket, photoPath, caller.uid, { id: ticketId, contentType }))) return { choreId, status: 'refused', refused: 'photo-missing' };
  const check = await checkPhotoBytes(bucket, photoPath, contentType);
  if (!check) return { choreId, status: 'refused', refused: 'photo-missing' };
  if (!check.ok) {
    console.warn('A proof photo failed validation and was deleted', check.reason);
    await deleteProofPhotos(bucket, [photoPath]);
    await ticket.delete().catch(() => undefined);
    return { choreId, status: 'refused', refused: 'photo-invalid' };
  }
  // Audit 3 HH-11: its download tokens are removed first (through the token API), so no link
  // to it exists that would outlive a member's access; reviewers see it through
  // `viewChoreProofAs`. If that fails the photo is not sent, and nothing is deleted: an
  // overlapping send of the same ticket may already hold it as the pending proof. A retry
  // tries again; an upload nothing points at is removed by the hourly sweep (with its
  // ticket once that expires).
  if (!(await removeDownloadTokens(bucket, photoPath))) {
    return { choreId, status: 'refused', refused: 'photo-missing' };
  }
  // Only a decoded photo may be shown to a reviewer (storage.rules reads `validated`).
  await bucket.file(photoPath).setMetadata({ metadata: { uploadedByUid: caller.uid, ticket: ticketId, validated: 'true' } });
  // The photo a pending proof already points at (a retry of the same send): never deleted.
  let inUse: string | null = null;
  const outcome = await db.runTransaction(async (tx): Promise<SubmitOutcome> => {
    await caller.authorize?.(tx);
    inUse = null;
    // Reads first (Firestore transactions need every read before a write).
    const current = await tx.get(ticket);
    const { refusal, member, chore } = await proofRefusal(tx, house, choreId, caller.uid, now);
    if (chore.exists) inUse = readProof(chore.get('proof'))?.photoPath ?? null;
    if (refusal) return { choreId, status: 'refused', refused: refusal };
    if (!ticketMatches(current)) return { choreId, status: 'refused', refused: 'photo-missing' };
    tx.update(chore.ref, {
      proof: {
        status: 'pending',
        photoPath,
        submittedByUid: caller.uid,
        // Shown to every member: a name, never an email.
        submittedByName: publicDisplayName(member.get('displayName'), '') || publicDisplayName(caller.displayName),
        submittedAt: now.toISOString(),
        submittedAtServer: FieldValue.serverTimestamp(),
      },
    });
    // The ticket is used: the photo now belongs to the chore's pending proof.
    tx.delete(ticket);
    return { choreId, status: 'pending' };
  });
  // A refused send (the chore was completed, deleted or changed meanwhile) leaves the
  // uploaded photo with nothing pointing at it, and the kid may not delete it: remove it
  // and its ticket here, unless it is the photo a pending proof already holds.
  if (outcome.status === 'refused' && photoPath !== inUse) {
    await deleteProofPhotos(bucket, [photoPath]);
    await ticket.delete().catch(() => undefined);
  }
  return outcome;
}

/**
 * Audit 3 HH-11: the waiting photo for a reviewer, as a data URL. The same checks as reviewing
 * (`chores.edit` now, in a transaction with the caller's authority re-checked; the chore's
 * pending photo is the one asked for), and the same Storage condition as the rules (decoded and
 * `validated`, or from before tickets). Nothing is handed out that works later without these
 * checks: no download link, no token.
 */
export async function viewChoreProofAs(
  db: Firestore,
  bucket: ProofBucket | null,
  householdId: string,
  caller: { uid: string; authorize?: TxAuthorityCheck },
  input: { choreId?: unknown; photoPath?: unknown },
): Promise<ViewProofOutcome> {
  const house = houseOf(db, householdId);
  const choreId = choreIdOf(input?.choreId);
  if (typeof input.photoPath !== 'string' || !input.photoPath || input.photoPath.length > 2000) throw new ChoreProofError('invalid');
  const photoPath = input.photoPath;
  const refusal = await db.runTransaction(async (tx): Promise<ViewProofOutcome | null> => {
    await caller.authorize?.(tx);
    const [home, viewer, chore] = await tx.getAll(house, house.collection('members').doc(caller.uid), house.collection('chores').doc(choreId));
    if (!home.exists || home.get('deletingAt')) throw new ChoreProofError('not-found');
    const permissions: Partial<Record<HouseholdPermission, boolean>> = viewer.exists ? getMemberPermissions(viewer.data() as HouseholdMember) : {};
    if (!permissions['chores.edit']) return { choreId, status: 'refused', refused: 'forbidden' };
    if (!chore.exists) return { choreId, status: 'refused', refused: 'missing' };
    const proof = readProof(chore.get('proof'));
    if (chore.get('isCompleted') === true || proof?.status !== 'pending') return { choreId, status: 'refused', refused: 'not-pending' };
    if (proof.photoPath !== photoPath) return { choreId, status: 'refused', refused: 'changed' };
    return null;
  }, { readOnly: true });
  if (refusal) return refusal;
  if (!bucket) return { choreId, status: 'refused', refused: 'unavailable' };
  try {
    const file = bucket.file(photoPath);
    const [meta] = await file.getMetadata();
    const custom = meta.metadata ?? {};
    const size = Number(meta.size ?? NaN);
    const contentType = meta.contentType ?? '';
    const checked = custom.validated === 'true' || !('ticket' in custom);
    if (!checked || !isProofImageType(contentType) || !Number.isFinite(size) || size <= 0 || size > MAX_PROOF_BYTES) {
      return { choreId, status: 'refused', refused: 'unavailable' };
    }
    const [bytes] = await file.download();
    return { choreId, status: 'ok', dataUrl: `data:${contentType};base64,${Buffer.from(bytes).toString('base64')}` };
  } catch {
    return { choreId, status: 'refused', refused: 'unavailable' };
  }
}

export async function reviewChoreProofAs(
  db: Firestore,
  bucket: ProofBucket | null,
  householdId: string,
  caller: { uid: string; displayName?: string; authorize?: TxAuthorityCheck },
  input: { choreId?: unknown; approve?: unknown; photoPath?: unknown },
): Promise<ReviewOutcome> {
  const house = houseOf(db, householdId);
  const choreId = choreIdOf(input?.choreId);
  const approve = input.approve === true;
  // The photo the reviewer looked at: a review never applies to a later submission.
  if (typeof input.photoPath !== 'string' || !input.photoPath || input.photoPath.length > 2000) throw new ChoreProofError('invalid');
  const expectedPath = input.photoPath;
  let photoPath: string | null = null;
  const outcome = await db.runTransaction(async (tx): Promise<ReviewOutcome> => {
    await caller.authorize?.(tx);
    photoPath = null;
    const [home, reviewer, chore] = await tx.getAll(house, house.collection('members').doc(caller.uid), house.collection('chores').doc(choreId));
    if (!home.exists || home.get('deletingAt')) throw new ChoreProofError('not-found');
    const permissions: Partial<Record<HouseholdPermission, boolean>> = reviewer.exists ? getMemberPermissions(reviewer.data() as HouseholdMember) : {};
    if (!permissions['chores.edit']) return { choreId, status: 'refused', refused: 'forbidden' };
    if (!chore.exists) return { choreId, status: 'refused', refused: 'missing' };
    const proof = readProof(chore.get('proof'));
    if (chore.get('isCompleted') === true || proof?.status !== 'pending') return { choreId, status: 'refused', refused: 'not-pending' };
    if (proof.photoPath !== expectedPath) return { choreId, status: 'refused', refused: 'changed' };
    if (proof.submittedByUid === caller.uid) return { choreId, status: 'refused', refused: 'own-photo' };
    photoPath = proof.photoPath;
    const reviewedByName = publicDisplayName(reviewer.get('displayName'), '') || publicDisplayName(caller.displayName);
    if (!approve) {
      tx.update(chore.ref, { proof: { ...proof, status: 'rejected', photoPath: null, reviewedByUid: caller.uid, reviewedByName } });
      return { choreId, status: 'sent-back' };
    }
    const submitted = new Date(proof.submittedAt);
    const steps = stringList(chore.get('subTasks')) ?? [];
    // The approval awards the points: the kid completed it when they sent the photo.
    tx.update(chore.ref, {
      isCompleted: true,
      completedAt: proof.submittedAt,
      completedAtServer: chore.get('proof.submittedAtServer') instanceof Timestamp ? chore.get('proof.submittedAtServer') : Timestamp.fromDate(submitted),
      completedByUid: proof.submittedByUid,
      completedByName: proof.submittedByName,
      completedByEmail: FieldValue.delete(),
      completionId: randomUUID(),
      ...(steps.length > 0 ? { completedSubTasks: steps } : {}),
      deviceAttribution: FieldValue.delete(),
      proof: FieldValue.delete(),
    });
    return { choreId, status: 'approved' };
  });
  if (outcome.status !== 'refused' && photoPath) await deleteProofPhotos(bucket, [photoPath]);
  return outcome;
}
