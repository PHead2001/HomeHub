// Audit 3 HH-11: removes the download token from every chore proof photo, so no link to one
// keeps working after the person who got it leaves the household (a link with a token bypasses
// the Storage rules). Reviewers see waiting photos through the server (viewChoreProofAs);
// photos sent since HH-11 lose their token when the server validates them.

/** Where proof photos live (storage.rules: households/{h}/chore-proofs/{choreId}/{file}). */
export const PROOF_PHOTO_GLOB = 'households/*/chore-proofs/**';
export const isProofPhotoPath = (name) => /^households\/[^/]+\/chore-proofs\/[^/]+\/[^/]+$/.test(name);

/**
 * Counts (and with `apply`, removes) the download tokens on proof photos. Output is counts only.
 * @param {{ getFiles(query: object): Promise<[Array<{ name: string, metadata?: { metadata?: Record<string, unknown> | null }, setMetadata(m: object): Promise<unknown> }>]> }} bucket
 * @param {{ apply: boolean }} options
 */
export async function stripProofDownloadTokens(bucket, { apply }) {
  const [files] = await bucket.getFiles({ matchGlob: PROOF_PHOTO_GLOB });
  const counts = { photos: 0, withToken: 0, stripped: 0, failed: 0 };
  for (const file of files) {
    if (!isProofPhotoPath(file.name)) continue;
    counts.photos += 1;
    const custom = file.metadata?.metadata ?? {};
    if (!custom || typeof custom !== 'object' || !('firebaseStorageDownloadTokens' in custom)) continue;
    counts.withToken += 1;
    if (!apply) continue;
    try {
      // A null value removes the key (Cloud Storage custom metadata).
      await file.setMetadata({ metadata: { firebaseStorageDownloadTokens: null } });
      counts.stripped += 1;
    } catch {
      counts.failed += 1;
    }
  }
  return counts;
}
