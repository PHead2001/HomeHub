// Hourly removal of a wall tablet's product photos that no scan card took
// (SH3-23; docs/modules/barcode-library/README.md, "Tablet photos"). The
// constants are in shared/library-photo-uploads.ts.

import type {Firestore} from "firebase-admin/firestore";
import {
  LIBRARY_PHOTO_SWEEP_LIMIT,
  LIBRARY_PHOTO_UPLOAD_FOLDER,
  isTabletPhotoPath,
} from "./shared/library-photo-uploads";

/** The part of a Storage bucket the sweep uses (Admin SDK, or a double). */
export type LibraryPhotoSweepBucket = {
  file(path: string): {
    delete(options?: {ignoreNotFound?: boolean}): Promise<unknown>;
  };
};

/**
 * Upload tickets that expired without a card action taking them. Each one is
 * claimed (deleted) in a transaction first, so a late card action can no
 * longer take it, then its photo is deleted unless a library product points
 * at it. At most LIBRARY_PHOTO_SWEEP_LIMIT tickets a run; the next run
 * continues.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {LibraryPhotoSweepBucket | null} bucket Storage bucket (null: skip).
 * @param {string} householdId Household to sweep.
 * @param {Date} now Current instant.
 * @return {Promise<number>} How many tickets were removed.
 */
export const sweepExpiredLibraryPhotoUploads = async (
  db: Firestore,
  bucket: LibraryPhotoSweepBucket | null,
  householdId: string,
  now: Date,
): Promise<number> => {
  if (!bucket) return 0;
  const house = db.collection("households").doc(householdId);
  const expired = await house.collection(LIBRARY_PHOTO_UPLOAD_FOLDER)
    .where("expiresAt", "<", now)
    .limit(LIBRARY_PHOTO_SWEEP_LIMIT)
    .get();
  let removed = 0;
  for (const ticket of expired.docs) {
    // A card action takes a photo only while its ticket exists (in the
    // action's own transaction), so once the ticket is gone here, no product
    // can be given the photo any more.
    const path = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ticket.ref);
      const expiresAt = fresh.get("expiresAt");
      if (!fresh.exists || !(expiresAt?.toMillis?.() < now.getTime())) {
        return null;
      }
      tx.delete(fresh.ref);
      return fresh.get("path") as unknown;
    });
    if (path === null) continue;
    if (isTabletPhotoPath(path, householdId)) {
      const holders = await house.collection("barcode-library")
        .where("imagePath", "==", path).limit(1).get();
      if (holders.empty) await bucket.file(path).delete({ignoreNotFound: true});
    }
    removed++;
  }
  return removed;
};
