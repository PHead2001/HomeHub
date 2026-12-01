// Hourly removal of kids' proof photos nothing points at any more (CH-30;
// docs/modules/chores/README.md, "Photo proof for kids"). The rule is in
// shared/proof-photos.ts.

import type {Firestore} from "firebase-admin/firestore";
import {
  PROOF_SWEEP_LIMIT,
  orphanProofPhotos,
  proofPhotoChoreId,
  proofPhotoPrefix,
} from "./shared/proof-photos";

/** The part of a Storage bucket the sweep uses (Admin SDK, or a double). */
export type ProofSweepBucket = {
  getFiles(query: {
    prefix: string; maxResults?: number; autoPaginate?: boolean;
  }): Promise<[Array<{
    name: string;
    metadata?: {timeCreated?: string};
    delete(options?: {ignoreNotFound?: boolean}): Promise<unknown>;
  }>, ...unknown[]]>;
};

/**
 * Deletes a household's proof photos that no chore holds as its waiting
 * proof, once they are older than the grace period (at most
 * PROOF_SWEEP_LIMIT a run).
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
  const [files] = await bucket.getFiles({
    prefix: proofPhotoPrefix(householdId),
    maxResults: PROOF_SWEEP_LIMIT,
    autoPaginate: false,
  });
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
