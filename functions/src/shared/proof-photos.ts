// Kids' photo proof (CH-30, docs/modules/chores/README.md): which photos in a
// household's chore-proofs folder nothing points at any more. A photo is kept
// while a chore holds it as its waiting proof; the server deletes it once it is
// reviewed, when an adult completes the chore, or when its send is refused.
// Anything else (the chore was deleted, paused or skipped while the photo
// waited, or an upload whose send never arrived) is removed by hourly upkeep
// once it is older than ORPHAN_PROOF_GRACE_MS. Pure, shared by upkeep and the
// tests.

/** Storage folder of the proof photos, under households/{id}/. */
export const PROOF_PHOTO_FOLDER = "chore-proofs";

/**
 * An unreferenced photo younger than this is left alone: its send may still
 * be on its way (the page uploads, then sends).
 */
export const ORPHAN_PROOF_GRACE_MS = 60 * 60 * 1000;

/**
 * Folder of the server-issued upload tickets (audit 3 HH-12), under
 * households/{id}/ in Firestore; mirrors PROOF_UPLOAD_FOLDER in
 * src/lib/chores/proof.ts.
 */
export const PROOF_UPLOAD_FOLDER = "proof-uploads";

/** Most photos one upkeep run looks at in one household. */
export const PROOF_SWEEP_LIMIT = 200;

/** A stored photo: its object path and when it was created (ms, or null). */
export type ProofPhotoFile = {name: string; createdMs: number | null};

/**
 * The folder prefix of a household's proof photos.
 * @param {string} householdId Household id.
 * @return {string} Prefix ending with a slash.
 */
export const proofPhotoPrefix = (householdId: string): string =>
  `households/${householdId}/${PROOF_PHOTO_FOLDER}/`;

/**
 * The chore a proof photo belongs to (its folder), or null for any other
 * path.
 * @param {string} path Object path.
 * @param {string} householdId Household id.
 * @return {string | null} Chore id.
 */
export const proofPhotoChoreId = (
  path: string,
  householdId: string,
): string | null => {
  const prefix = proofPhotoPrefix(householdId);
  if (!path.startsWith(prefix)) return null;
  const parts = path.slice(prefix.length).split("/");
  return parts.length === 2 && parts[0] && parts[1] ? parts[0] : null;
};

/**
 * Whether a stored chore holds `path` as its waiting proof photo.
 * @param {unknown} chore Chore data (null when the chore is gone).
 * @param {string} path Object path.
 * @return {boolean} The chore still needs the photo.
 */
export const choreHoldsProofPhoto = (chore: unknown, path: string): boolean => {
  if (!chore || typeof chore !== "object") return false;
  const data = chore as Record<string, unknown>;
  if (data.isCompleted === true) return false;
  const proof = data.proof;
  if (!proof || typeof proof !== "object") return false;
  const fields = proof as Record<string, unknown>;
  return fields.status === "pending" && fields.photoPath === path;
};

/**
 * The photos to delete: older than the grace period and not the waiting
 * proof of their chore. A photo with no known creation time is kept.
 * @param {ProofPhotoFile[]} files Photos in the household's folder.
 * @param {Map<string, unknown>} chores Chore data by id (null: gone).
 * @param {string} householdId Household id.
 * @param {number} nowMs Current time (ms).
 * @return {string[]} Object paths to delete.
 */
export const orphanProofPhotos = (
  files: readonly ProofPhotoFile[],
  chores: ReadonlyMap<string, unknown>,
  householdId: string,
  nowMs: number,
): string[] => files.flatMap((file) => {
  const choreId = proofPhotoChoreId(file.name, householdId);
  if (!choreId || file.createdMs === null) return [];
  if (nowMs - file.createdMs < ORPHAN_PROOF_GRACE_MS) return [];
  return choreHoldsProofPhoto(chores.get(choreId) ?? null, file.name) ?
    [] : [file.name];
});
