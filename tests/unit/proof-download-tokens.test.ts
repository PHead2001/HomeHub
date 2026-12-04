import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PROOF_PHOTO_GLOB, isProofPhotoPath, stripProofDownloadTokens } from '../../scripts/ops/proof-download-tokens.mjs';

// Audit 3 HH-11: the one-off removal of download tokens from chore proof photos.
type Fake = { name: string; metadata: { metadata: Record<string, string> | null }; setMetadata(m: { metadata: Record<string, string | null> }): Promise<void> };
const fakeFile = (name: string, metadata: Record<string, string> | null, fail = false): Fake => ({
  name,
  metadata: { metadata },
  async setMetadata({ metadata: next }) {
    if (fail) throw new Error('denied');
    const merged = { ...(this.metadata.metadata ?? {}) };
    for (const [key, value] of Object.entries(next)) {
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    this.metadata.metadata = merged;
  },
});

describe('proof download tokens (HH-11)', () => {
  test('only proof photos; a dry run counts, apply removes the token and keeps the rest', async () => {
    const files = [
      fakeFile('households/h1/chore-proofs/c1/kid-AAA.jpg', { uploadedByUid: 'kid', firebaseStorageDownloadTokens: 't1' }),
      fakeFile('households/h1/chore-proofs/c2/kid-BBB.png', { uploadedByUid: 'kid', validated: 'true' }),
      fakeFile('households/h1/chore-proofs/c3/kid-CCC.webp', { firebaseStorageDownloadTokens: 't3' }, true),
      fakeFile('households/h1/pets/p1/photo.jpg', { firebaseStorageDownloadTokens: 'keep' }),
    ];
    const queries: unknown[] = [];
    const bucket = { getFiles: async (query: unknown) => { queries.push(query); return [files] as [Fake[]]; } };
    assert.deepEqual(await stripProofDownloadTokens(bucket, { apply: false }), { photos: 3, withToken: 2, stripped: 0, failed: 0 });
    assert.equal(files[0].metadata.metadata?.firebaseStorageDownloadTokens, 't1');
    assert.deepEqual(await stripProofDownloadTokens(bucket, { apply: true }), { photos: 3, withToken: 2, stripped: 1, failed: 1 });
    assert.deepEqual(files[0].metadata.metadata, { uploadedByUid: 'kid' });
    assert.equal(files[3].metadata.metadata?.firebaseStorageDownloadTokens, 'keep', 'other photos are untouched');
    assert.deepEqual(queries[0], { matchGlob: PROOF_PHOTO_GLOB });
  });

  test('the path check', () => {
    assert.equal(isProofPhotoPath('households/h/chore-proofs/c/f.jpg'), true);
    assert.equal(isProofPhotoPath('households/h/chore-proofs/c/sub/f.jpg'), false);
    assert.equal(isProofPhotoPath('households/h/maintenance/x/f.jpg'), false);
  });
});
