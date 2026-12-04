// Hourly removal of kids' proof photos nothing points at any more (CH-30;
// docs/modules/chores/README.md, "Photo proof for kids"). The rule is in
// shared/proof-photos.ts.

import type {Firestore} from "firebase-admin/firestore";
import {
  PROOF_SWEEP_LIMIT,
  PROOF_UPLOAD_FOLDER,
  choreHoldsProofPhoto,
  orphanProofPhotos,
  proofPhotoChoreId,
  proofPhotoPrefix,
} from "./shared/proof-photos";

/** The part of a Storage bucket the sweep uses (Admin SDK, or a double). */
export type ProofSweepBucket = {
  getFiles(query: ProofFilesQuery): Promise<[ProofSweepFile[],
    (ProofFilesQuery | null | undefined)?, ...unknown[]]>;
  file(path: string): {
    delete(options?: {ignoreNotFound?: boolean}): Promise<unknown>;
  };
};

/** One listing request (the Admin SDK's getFiles query). */
export type ProofFilesQuery = {
  prefix: string; maxResults?: number; autoPaginate?: boolean;
  pageToken?: string;
};

/** A listed photo. */
export type ProofSweepFile = {
  name: string;
  metadata?: {timeCreated?: string};
  delete(options?: {ignoreNotFound?: boolean}): Promise<unknown>;
};

/**
 * Deletes a household's proof photos that no chore holds as its waiting
 * proof, once they are older than the grace period. Walks the whole folder,
 * PROOF_SWEEP_LIMIT photos a page, so photos still waiting at the start of
 * the listing never keep later ones from being looked at.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {ProofSweepBucket | null} bucket Storage bucket (null: skipped).
 * @param {string} householdId Household to sweep.
 * @param {Date} now Current instant.
 * @return {Promise<number>} How many photos were deleted.
 */
export const sweepOrphanProofPhotos = async (
  db: Firestore,
  bucket: ProofSweepBucket | null,
  householdId: string,
  now: Date,
): Promise<number> => {
  if (!bucket) return 0;
  let query: ProofFilesQuery | null = {
    prefix: proofPhotoPrefix(householdId),
    maxResults: PROOF_SWEEP_LIMIT,
    autoPaginate: false,
  };
  let deleted = 0;
  while (query) {
    const [files, next] = await bucket.getFiles(query);
    deleted += await sweepPage(db, householdId, files, now);
    query = next && next.pageToken ? {...query, pageToken: next.pageToken} :
      null;
  }
  return deleted;
};

/**
 * Deletes the unused photos of one listed page.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {string} householdId Household id.
 * @param {ProofSweepFile[]} files Listed photos.
 * @param {Date} now Current instant.
 * @return {Promise<number>} How many photos were deleted.
 */
const sweepPage = async (
  db: Firestore,
  householdId: string,
  files: readonly ProofSweepFile[],
  now: Date,
): Promise<number> => {
  if (files.length === 0) return 0;
  const ids = [...new Set(files.flatMap((file) => {
    const id = proofPhotoChoreId(file.name, householdId);
    return id ? [id] : [];
  }))];
  const house = db.collection("households").doc(householdId);
  const snaps = ids.length > 0 ?
    await db.getAll(...ids.map((id) => house.collection("chores").doc(id))) :
    [];
  const chores = new Map<string, unknown>(snaps.map((snap) =>
    [snap.id, snap.exists ? snap.data() : null]));
  const doomed = new Set(orphanProofPhotos(files.map((file) => {
    const created = Date.parse(file.metadata?.timeCreated ?? "");
    return {
      name: file.name, createdMs: Number.isFinite(created) ? created : null,
    };
  }), chores, householdId, now.getTime()));
  let deleted = 0;
  for (const file of files) {
    if (!doomed.has(file.name)) continue;
    await file.delete({ignoreNotFound: true});
    deleted++;
  }
  return deleted;
};

/**
 * Audit 3 HH-12: upload tickets that expired without a send. Each one is
 * claimed (deleted) in a transaction first, so a late send can no longer use
 * it, then its upload (if it was made) is deleted unless a chore holds it as
 * its waiting proof. At most PROOF_SWEEP_LIMIT tickets a run; the
 * next run continues.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {ProofSweepBucket | null} bucket Storage bucket (null: skipped).
 * @param {string} householdId Household to sweep.
 * @param {Date} now Current instant.
 * @return {Promise<number>} How many tickets were removed.
 */
export const sweepExpiredProofUploads = async (
  db: Firestore,
  bucket: ProofSweepBucket | null,
  householdId: string,
  now: Date,
): Promise<number> => {
  if (!bucket) return 0;
  const house = db.collection("households").doc(householdId);
  const expired = await house.collection(PROOF_UPLOAD_FOLDER)
    .where("expiresAt", "<", now)
    .limit(PROOF_SWEEP_LIMIT)
    .get();
  let removed = 0;
  for (const ticket of expired.docs) {
    // Claim the ticket first, in a transaction: a send commits only while its
    // ticket exists (src/lib/server/chore-proof.ts), so either that send went
    // through and the ticket is gone (nothing to do here), or it can no
    // longer make this upload a waiting proof.
    const claimed = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ticket.ref);
      const expiresAt = fresh.get("expiresAt");
      if (!fresh.exists || !(expiresAt?.toMillis?.() < now.getTime())) {
        return null;
      }
      tx.delete(fresh.ref);
      return {path: fresh.get("path"), choreId: fresh.get("choreId")};
    });
    if (!claimed) continue;
    const {path, choreId} = claimed;
    if (typeof path === "string" &&
      path.startsWith(proofPhotoPrefix(householdId))) {
      const chore = typeof choreId === "string" && choreId ?
        await house.collection("chores").doc(choreId).get() : null;
      if (!choreHoldsProofPhoto(chore?.exists ? chore.data() : null, path)) {
        await bucket.file(path).delete({ignoreNotFound: true});
      }
    }
    removed++;
  }
  return removed;
};
