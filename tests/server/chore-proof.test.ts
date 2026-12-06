import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb, adminStorageBucket } from '../../src/lib/server/firebase-admin';
import { completeChoresAs, completionProofPhotos } from '../../src/lib/server/chore-completion';
import sharp from 'sharp';
import { takeRateBudgets } from '../../src/lib/server/rate-budget';
import { PROOF_UPLOAD_BUDGETS, beginChoreProofUploadAs, proofTokens, reviewChoreProofAs, submitChoreProofAs, viewChoreProofAs, type ProofBucket } from '../../src/lib/server/chore-proof';
import { PROOF_UPLOAD_FOLDER, proofPath, proofTicketId } from '../../src/lib/chores/proof';
import { sweepExpiredProofUploads, sweepOrphanProofPhotos, type ProofSweepBucket } from '../../functions/src/chore-proof-sweep';
import { validateProofImage } from '../../src/lib/server/proof-image';
import { chorePoints } from '../../src/lib/chores/stats';
import type { ChoreRecord } from '../../src/lib/chores/dates';

// Photo proof for kids (CH-30) through the Admin SDK, against the Firestore emulator.
// Storage is a test double: the operations ask whether the photo exists, what it is and who
// uploaded it under which ticket, download its bytes (real images, decoded by the server:
// audit 3 HH-12), mark it validated, and delete it after the review.
const HOUSE = 'server-chore-proof-house';
const house = () => adminDb.collection('households').doc(HOUSE);
const chores = () => house().collection('chores');
// Noon on Fri Nov 27, 2026 in Chicago; the approval comes the next day.
const SENT = new Date('2026-11-27T18:00:00Z');

type FakeFile = { contentType: string; size: number; metadata: Record<string, string>; bytes: Uint8Array };
const files = new Map<string, FakeFile>();
const deleted: string[] = [];
const bucket: ProofBucket = {
  name: 'proof-test-bucket',
  file: (path: string) => ({
    exists: async () => [files.has(path)],
    getMetadata: async () => [files.get(path) ?? {}],
    download: async () => {
      const stored = files.get(path);
      if (!stored) throw new Error('No such object');
      return [stored.bytes];
    },
    setMetadata: async ({ metadata }) => {
      const stored = files.get(path);
      if (!stored) return;
      // As Cloud Storage: a null value removes the key.
      const next: Record<string, string> = { ...stored.metadata };
      for (const [key, value] of Object.entries(metadata)) {
        // As the Storage emulator: a null token field is ignored.
        if (value === null && key === 'firebaseStorageDownloadTokens' && tokensStick) continue;
        if (value === null) delete next[key];
        else next[key] = value;
      }
      stored.metadata = next;
    },
    delete: async () => { deleted.push(path); files.delete(path); },
  }),
};
let JPEG: Uint8Array = new Uint8Array();

const kid = { uid: 'proof-kid', displayName: 'Kid' };
const parent = { uid: 'proof-parent' };
const member = { uid: 'proof-member' };

/** An object placed straight into the double, with no ticket (as an older build uploaded). */
const place = (choreId: string, uid = kid.uid, extra: Partial<FakeFile> = {}, random = 'AbCdEf123456') => {
  const path = proofPath(HOUSE, choreId, uid, random);
  files.set(path, { contentType: 'image/jpeg', size: JPEG.byteLength, metadata: { uploadedByUid: uid }, bytes: JPEG, ...extra });
  return path;
};
/** HH-12: the kid asks for a ticket, then uploads exactly as it says (what the Storage rules allow). */
const upload = async (choreId: string, extra: Partial<FakeFile> = {}) => {
  const begun = await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId, contentType: 'image/jpeg' }, SENT);
  if (begun.status !== 'ready') throw new Error(`no ticket: ${begun.refused}`);
  files.set(begun.path, {
    contentType: 'image/jpeg', size: JPEG.byteLength, bytes: JPEG,
    metadata: { uploadedByUid: kid.uid, ticket: proofTicketId(begun.path)! }, ...extra,
  });
  return begun.path;
};
const tickets = () => house().collection(PROOF_UPLOAD_FOLDER);
const read = async (id: string) => (await chores().doc(id).get()).data()!;

// Direct completions delete a waiting photo through the same double.
completionProofPhotos.bucket = () => bucket;
// Tokens on the double are removed one by one, as Firebase Storage's token API does.
const realRemover = proofTokens.remover;
let removerFails = false;
let tokensStick = false;
const fakeRemover = () => async (_bucket: string, path: string, token: string) => {
  if (removerFails) throw new Error('token API unavailable');
  const stored = files.get(path);
  if (!stored) return;
  const left = String(stored.metadata.firebaseStorageDownloadTokens ?? '').split(',').filter((t) => t && t !== token);
  if (left.length) stored.metadata.firebaseStorageDownloadTokens = left.join(',');
  else delete stored.metadata.firebaseStorageDownloadTokens;
};
proofTokens.remover = fakeRemover;

beforeEach(async () => {
  if (JPEG.byteLength === 0) JPEG = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#7a9' } }).jpeg().toBuffer();
  const budgets = await adminDb.collection('rateBudgets').listDocuments();
  await Promise.all(budgets.filter((ref) => ref.id.includes(HOUSE)).map((ref) => ref.delete()));
  files.clear();
  deleted.length = 0;
  await adminDb.recursiveDelete(house());
  await house().set({ name: 'Proof', ownerUid: parent.uid, timeZone: 'America/Chicago', memberEmails: [] });
  for (const [uid, role, displayName] of [[kid.uid, 'child', 'Kid'], [parent.uid, 'owner', 'Pat'], [member.uid, 'member', 'Max']] as const) {
    await house().collection('members').doc(uid).set({ uid, role, status: 'active', displayName });
  }
  await house().collection('chore-templates').doc('dishes').set({ task: 'Dishes', requiresPhoto: true, roomIds: [], subTasks: ['Rinse', 'Dry'] });
  await house().collection('chore-templates').doc('bins').set({ task: 'Bins', roomIds: [], subTasks: [] });
  const base = { assignedToUid: kid.uid, dueDate: '2026-11-27T06:00:00.000Z', originalDueDate: '2026-11-27', isCompleted: false, roomIds: [], completedSubTasks: [] };
  await chores().doc('dishes-day').set({ ...base, task: 'Dishes', templateId: 'dishes', subTasks: ['Rinse', 'Dry'] });
  await chores().doc('bins-day').set({ ...base, task: 'Bins', templateId: 'bins', subTasks: [] });
  await chores().doc('dishes-tomorrow').set({ ...base, task: 'Dishes', templateId: 'dishes', subTasks: [], originalDueDate: '2026-11-28', dueDate: '2026-11-28T06:00:00.000Z' });
});

after(async () => {
  await adminDb.recursiveDelete(house());
});

describe('photo proof for kids (CH-30)', () => {
  test('a kid cannot complete a photo chore directly; adults can, and other chores are unchanged', async () => {
    const [refused] = await completeChoresAs(adminDb, { uid: kid.uid, email: 'kid@example.test' }, HOUSE, { choreIds: ['dishes-day'] }, SENT);
    assert.deepEqual(refused, { choreId: 'dishes-day', status: 'refused', refused: 'photo' });
    assert.equal((await read('dishes-day')).isCompleted, false);
    const [bins] = await completeChoresAs(adminDb, { uid: kid.uid, email: 'kid@example.test' }, HOUSE, { choreIds: ['bins-day'] }, SENT);
    assert.equal(bins.status, 'completed');
    const [byParent] = await completeChoresAs(adminDb, { uid: parent.uid, email: 'p@example.test' }, HOUSE, { choreIds: ['dishes-day'] }, SENT);
    assert.equal(byParent.status, 'completed');
  });

  test('the photo leaves the chore pending with no points; approval completes it for the kid at the time they sent it', async () => {
    const path = await upload('dishes-day');
    assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT), { choreId: 'dishes-day', status: 'pending' });
    const pending = await read('dishes-day');
    assert.equal(pending.isCompleted, false);
    assert.equal(pending.proof.status, 'pending');
    assert.equal(pending.proof.submittedByName, 'Kid');
    assert.equal(chorePoints({ id: 'dishes-day', ...pending } as ChoreRecord), 0);
    assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'already-pending' });

    assert.deepEqual(await reviewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', approve: true, photoPath: path }), { choreId: 'dishes-day', status: 'approved' });
    const done = await read('dishes-day');
    assert.equal(done.isCompleted, true);
    assert.equal(done.completedByUid, kid.uid);
    assert.equal(done.completedAt, SENT.toISOString());
    assert.ok(done.completedAtServer instanceof Timestamp);
    assert.deepEqual(done.completedSubTasks, ['Rinse', 'Dry']);
    assert.equal('proof' in done, false);
    assert.deepEqual(deleted, [path], 'the photo is deleted once reviewed');
  });

  test('sending it back leaves the chore open and the kid may send another', async () => {
    const path = await upload('dishes-day');
    await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT);
    assert.equal((await reviewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', approve: false, photoPath: path })).status, 'sent-back');
    const back = await read('dishes-day');
    assert.equal(back.isCompleted, false);
    assert.equal(back.proof.status, 'rejected');
    assert.equal(back.proof.photoPath, null);
    const again = await upload('dishes-day');
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: again }, SENT)).status, 'pending');
  });

  test('refuses forged, missing or foreign photos, chores that need none, and early ones', async () => {
    const theirs = place('dishes-day', member.uid);
    await assert.rejects(submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: theirs }, SENT), /invalid/);
    await assert.rejects(submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: 'households/other/chore-proofs/dishes-day/proof-kid-AbCdEf123456.jpg' }, SENT), /invalid/);
    const missing = proofPath(HOUSE, 'dishes-day', kid.uid, 'ZZZZZZ999999');
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: missing }, SENT)).status, 'refused');
    // Named for the kid but uploaded by someone else, or not an image.
    const forged = await upload('dishes-day', { metadata: { uploadedByUid: member.uid } });
    assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: forged }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'photo-missing' });
    const pdf = await upload('dishes-day', { contentType: 'application/pdf' });
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: pdf }, SENT)).status, 'refused');
    // HH-12: a photo uploaded with no ticket (as builds before it did) is never accepted.
    const unticketed = place('dishes-day', kid.uid, {}, 'NoTiCkEt0001');
    assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: unticketed }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'photo-missing' });
    // Prevention first: no ticket at all for a chore that needs no photo, or is not due yet.
    assert.deepEqual(await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'bins-day', contentType: 'image/jpeg' }, SENT), { choreId: 'bins-day', status: 'refused', refused: 'not-required' });
    assert.deepEqual(await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-tomorrow', contentType: 'image/jpeg' }, SENT), { choreId: 'dishes-tomorrow', status: 'refused', refused: 'early' });
    assert.deepEqual(await beginChoreProofUploadAs(adminDb, HOUSE, member, { choreId: 'dishes-day', contentType: 'image/jpeg' }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'not-required' });
    assert.deepEqual(await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'made-up', contentType: 'image/jpeg' }, SENT), { choreId: 'made-up', status: 'refused', refused: 'missing' });
    await assert.rejects(beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-day', contentType: 'image/heic' }, SENT), /invalid/);
    assert.equal((await read('dishes-day')).proof, undefined);
  });

  test('only a member who may edit chores reviews, and never their own photo', async () => {
    const path = await upload('dishes-day');
    await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT);
    assert.deepEqual(await reviewChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', approve: true, photoPath: path }), { choreId: 'dishes-day', status: 'refused', refused: 'forbidden' });
    // A kid given chores.edit still cannot approve their own photo.
    await house().collection('members').doc(kid.uid).update({ permissions: { 'chores.edit': true } });
    assert.deepEqual(await reviewChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', approve: true, photoPath: path }), { choreId: 'dishes-day', status: 'refused', refused: 'own-photo' });
    assert.equal((await read('dishes-day')).isCompleted, false);
    assert.equal((await reviewChoreProofAs(adminDb, bucket, HOUSE, member, { choreId: 'dishes-day', approve: true, photoPath: path })).status, 'approved');
    assert.deepEqual(await reviewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', approve: true, photoPath: path }), { choreId: 'dishes-day', status: 'refused', refused: 'not-pending' });
  });

  test('a review names the photo it saw: a newer one sent meanwhile is refused, and the old cached image never stands in for it', async () => {
    const first = await upload('dishes-day');
    await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: first }, SENT);
    assert.equal((await reviewChoreProofAs(adminDb, bucket, HOUSE, member, { choreId: 'dishes-day', approve: false, photoPath: first })).status, 'sent-back');
    const second = await upload('dishes-day');
    await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: second }, SENT);
    // A delayed approval of the first photo does not approve the second.
    assert.deepEqual(await reviewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', approve: true, photoPath: first }), { choreId: 'dishes-day', status: 'refused', refused: 'changed' });
    assert.equal((await read('dishes-day')).isCompleted, false);
    assert.equal(files.has(second), true, 'the waiting photo stays');
    await assert.rejects(reviewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', approve: true }), /invalid/);
    assert.equal((await reviewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', approve: true, photoPath: second })).status, 'approved');
  });

  test('an adult completing the chore while a photo waits deletes that photo', async () => {
    const path = await upload('dishes-day');
    await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT);
    const [done] = await completeChoresAs(adminDb, { uid: parent.uid, email: 'p@example.test' }, HOUSE, { choreIds: ['dishes-day'] }, SENT);
    assert.equal(done.status, 'completed');
    assert.equal('proof' in (await read('dishes-day')), false);
    assert.deepEqual(deleted, [path]);
  });

  test('a send refused because the chore changed meanwhile deletes its upload, never the photo already waiting', async () => {
    const path = await upload('dishes-day');
    await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT);
    // The same send retried: already waiting, and its photo is the waiting one.
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT)).status, 'refused');
    assert.equal(files.has(path), true);
    // No new ticket while a photo waits.
    assert.deepEqual(await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-day', contentType: 'image/jpeg' }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'already-pending' });
    assert.equal(files.has(path), true, 'the waiting photo is untouched');
  });

  test('a ticket issued before the chore changed: the send is refused and the upload and ticket go', async () => {
    // Two tickets before either photo is sent: the second send finds one already waiting.
    const first = await upload('dishes-day');
    const extra = await upload('dishes-day');
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: first }, SENT)).status, 'pending');
    assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: extra }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'already-pending' });
    assert.equal(files.has(extra), false);
    assert.equal((await tickets().doc(proofTicketId(extra)!).get()).exists, false);
    // A parent changed the library chore to need no photo after the ticket was issued.
    await chores().doc('bins-day').update({ templateId: 'dishes' });
    const bins = await upload('bins-day');
    await chores().doc('bins-day').update({ templateId: 'bins' });
    assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'bins-day', photoPath: bins }, SENT), { choreId: 'bins-day', status: 'refused', refused: 'not-required' });
    assert.equal(files.has(bins), false);
    // The chore was deleted after the ticket was issued.
    await chores().doc('dishes-tomorrow').update({ originalDueDate: '2026-11-27', dueDate: '2026-11-27T06:00:00.000Z' });
    const gone = await upload('dishes-tomorrow');
    await chores().doc('dishes-tomorrow').delete();
    assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-tomorrow', photoPath: gone }, SENT), { choreId: 'dishes-tomorrow', status: 'refused', refused: 'missing' });
    assert.equal(files.has(gone), false);
    assert.equal(files.has(first), true, 'the waiting photo is untouched');
  });

  test('hourly upkeep deletes photos nothing points at once they are an hour old, never a waiting one', async () => {
    const waiting = await upload('dishes-day');
    await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: waiting }, SENT);
    const deletedChore = place('dishes-tomorrow', kid.uid, {}, 'DeLeTeD00001');
    await chores().doc('dishes-tomorrow').delete();
    const neverSent = place('bins-day', kid.uid, {}, 'NeVeRsEnT123');
    const fresh = place('bins-day', kid.uid, {}, 'FrEsH0000001');
    const created = new Map<string, string>([
      [waiting, '2026-11-27T18:00:00.000Z'],
      [deletedChore, '2026-11-27T18:00:00.000Z'],
      [neverSent, '2026-11-27T18:00:00.000Z'],
      [fresh, '2026-11-28T11:30:00.000Z'],
    ]);
    // More unused photos than one listing page: the sweep walks every page.
    for (let index = 0; index < 205; index++) {
      const extra = place('dishes-tomorrow', kid.uid, {}, `OlDpHoTo${String(index).padStart(4, '0')}`);
      created.set(extra, '2026-11-27T18:00:00.000Z');
    }
    let pages = 0;
    const sweepBucket: ProofSweepBucket = {
      getFiles: async ({ prefix, maxResults = 1000, pageToken }) => {
        pages++;
        // Listed in name order, continuing after the page token (the last name), as GCS does.
        const names = [...files.keys()].filter(name => name.startsWith(prefix) && (!pageToken || name > pageToken)).sort();
        const page = names.slice(0, maxResults);
        const next = names.length > maxResults ? { prefix, maxResults, pageToken: page[page.length - 1] } : null;
        return [page.map(name => ({
          name,
          metadata: { timeCreated: created.get(name) },
          delete: async () => { deleted.push(name); files.delete(name); },
        })), next];
      },
      file: (name: string) => ({ delete: async () => { deleted.push(name); files.delete(name); } }),
    };
    assert.equal(await sweepOrphanProofPhotos(adminDb, sweepBucket, HOUSE, new Date('2026-11-28T12:00:00Z')), 207);
    assert.ok(pages >= 2, 'more than one page');
    assert.equal(files.has(waiting), true, 'the waiting photo stays');
    assert.equal(files.has(fresh), true, 'a send may still be on its way');
    assert.equal(files.has(deletedChore), false);
    assert.equal(files.has(neverSent), false);
    assert.equal(await sweepOrphanProofPhotos(adminDb, null, HOUSE, new Date('2026-11-28T12:00:00Z')), 0);
  });

  test('HH-12: the bytes are decoded before anyone else may see them; anything else is deleted with its ticket', async () => {
    const tiny = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const png = await sharp({ create: { width: 20, height: 20, channels: 4, background: '#fff' } }).png().toBuffer();
    const cases: [string, Uint8Array][] = [
      ['an 8-byte "PNG" uploaded as a JPEG', tiny],
      ['PNG bytes uploaded as a JPEG', png],
      ['a truncated JPEG', JPEG.slice(0, Math.floor(JPEG.byteLength / 2))],
    ];
    for (const [, bytes] of cases) {
      const path = await upload('dishes-day', { bytes, size: bytes.byteLength });
      assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'photo-invalid' });
      assert.equal(files.has(path), false);
      assert.equal((await tickets().doc(proofTicketId(path)!).get()).exists, false);
    }
    assert.equal((await read('dishes-day')).proof, undefined);
    const good = await upload('dishes-day');
    assert.equal(files.get(good)!.metadata.validated, undefined);
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: good }, SENT)).status, 'pending');
    assert.equal(files.get(good)!.metadata.validated, 'true', 'marked for reviewers only after decoding');
    assert.equal((await tickets().doc(proofTicketId(good)!).get()).exists, false, 'the ticket is used up');
  });

  test('HH-11: a sent photo keeps no download token; reviewers see it only through the server, checked each time', async () => {
    const path = await upload('dishes-day', { metadata: { uploadedByUid: kid.uid, ticket: '', firebaseStorageDownloadTokens: 'tok-123' } });
    files.get(path)!.metadata.ticket = proofTicketId(path)!;
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT)).status, 'pending');
    assert.equal('firebaseStorageDownloadTokens' in files.get(path)!.metadata, false, 'the download token is gone');
    assert.equal(files.get(path)!.metadata.validated, 'true');

    const shown = await viewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', photoPath: path });
    assert.equal(shown.status, 'ok');
    assert.ok(shown.status === 'ok' && shown.dataUrl === `data:image/jpeg;base64,${Buffer.from(JPEG).toString('base64')}`);
    // The kid (no chores.edit), another photo than the waiting one, and a removed reviewer are refused.
    assert.deepEqual(await viewChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }), { choreId: 'dishes-day', status: 'refused', refused: 'forbidden' });
    assert.deepEqual(await viewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', photoPath: path + 'x' }), { choreId: 'dishes-day', status: 'refused', refused: 'changed' });
    assert.deepEqual(await viewChoreProofAs(adminDb, bucket, HOUSE, member, { choreId: 'bins-day', photoPath: path }), { choreId: 'bins-day', status: 'refused', refused: 'not-pending' });
    await house().collection('members').doc(member.uid).delete();
    assert.deepEqual(await viewChoreProofAs(adminDb, bucket, HOUSE, member, { choreId: 'dishes-day', photoPath: path }), { choreId: 'dishes-day', status: 'refused', refused: 'forbidden' });
    // A photo the server has not validated is never handed out (as the Storage rules).
    delete files.get(path)!.metadata.validated;
    assert.deepEqual(await viewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', photoPath: path }), { choreId: 'dishes-day', status: 'refused', refused: 'unavailable' });
    await assert.rejects(viewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day' }), /invalid/);
  });

  test('HH-11 (phase 6): when the token API fails, clearing the field still removes the tokens (production)', async () => {
    const path = await upload('dishes-day');
    files.get(path)!.metadata.firebaseStorageDownloadTokens = 'tok-1,tok-2';
    removerFails = true;
    try {
      assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT)).status, 'pending');
    } finally {
      removerFails = false;
    }
    assert.equal('firebaseStorageDownloadTokens' in files.get(path)!.metadata, false);
  });

  test('HH-11 (phase 6): a photo whose token cannot be removed either way is not sent, nothing is deleted, and a retry sends it', async () => {
    const path = await upload('dishes-day');
    files.get(path)!.metadata.firebaseStorageDownloadTokens = 'tok-1,tok-2';
    removerFails = true;
    tokensStick = true;
    try {
      assert.deepEqual(await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'photo-missing' });
    } finally {
      removerFails = false;
      tokensStick = false;
    }
    // An overlapping send of the same ticket may hold it: nothing is deleted here.
    assert.equal(files.has(path), true);
    assert.equal((await tickets().get()).size, 1);
    assert.equal((await read('dishes-day')).proof, undefined);
    // The retry removes the tokens and sends it.
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT)).status, 'pending');
    assert.equal('firebaseStorageDownloadTokens' in files.get(path)!.metadata, false);
  });

  test('HH-11 (phase 6): against the Storage emulator, the upload\'s download link stops working once the photo is sent', async () => {
    const real = adminStorageBucket();
    assert.ok(real, 'the Storage emulator bucket is configured');
    proofTokens.remover = realRemover;
    try {
      const begun = await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-day', contentType: 'image/jpeg' }, SENT);
      assert.equal(begun.status, 'ready');
      const path = begun.status === 'ready' ? begun.path : '';
      await real!.file(path).save(Buffer.from(JPEG), { contentType: 'image/jpeg', metadata: { metadata: { uploadedByUid: kid.uid, ticket: proofTicketId(path)!, firebaseStorageDownloadTokens: 'kid-copied-link' } } });
      const link = `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${real!.name}/o/${encodeURIComponent(path)}?alt=media&token=kid-copied-link`;
      assert.equal((await fetch(link)).status, 200, 'the link works before sending');
      const sent = await submitChoreProofAs(adminDb, real as unknown as ProofBucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: path }, SENT);
      assert.equal(sent.status, 'pending', JSON.stringify(sent));
      assert.notEqual((await fetch(link)).status, 200, 'the copied link is dead');
      const [meta] = await real!.file(path).getMetadata();
      // The emulator (like Storage) issues a fresh random token when the last one goes; nobody
      // has seen it. Production also drops that one (the null clear); the copied one is gone in both.
      assert.ok(!String(meta.metadata?.firebaseStorageDownloadTokens ?? '').split(',').includes('kid-copied-link'), 'the copied token is gone');
      assert.equal(meta.metadata?.validated, 'true');
      await real!.file(path).delete({ ignoreNotFound: true });
    } finally {
      proofTokens.remover = fakeRemover;
    }
  });

  test('HH-12: the image check itself (format by signature, still image, pixel limits)', async () => {
    assert.deepEqual(await validateProofImage(JPEG, 'image/jpeg'), { ok: true, width: 64, height: 48 });
    assert.deepEqual(await validateProofImage(JPEG, 'image/png'), { ok: false, reason: 'format' });
    assert.deepEqual(await validateProofImage(new Uint8Array(), 'image/jpeg'), { ok: false, reason: 'size' });
    const wide = await sharp({ create: { width: 5000, height: 2, channels: 3, background: '#000' } }).png().toBuffer();
    assert.deepEqual(await validateProofImage(wide, 'image/png'), { ok: false, reason: 'dimensions' });
    const frame = (background: string) => sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();
    const animated = await sharp([await frame('#f00'), await frame('#00f')], { join: { animated: true } }).webp().toBuffer();
    assert.deepEqual(await validateProofImage(animated, 'image/webp'), { ok: false, reason: 'animated' });
    assert.deepEqual(await validateProofImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/png'), { ok: false, reason: 'undecodable' });
  });

  test('HH-12 (phase 6): tickets are budgeted per household too, across kids', async () => {
    // The household budget is full (other kids' tickets this hour): a fresh kid is refused too.
    const householdBudget = { key: `proof-upload:household:${HOUSE}`, limit: PROOF_UPLOAD_BUDGETS.perHousehold, windowMs: PROOF_UPLOAD_BUDGETS.windowMs };
    for (let i = 0; i < PROOF_UPLOAD_BUDGETS.perHousehold; i += 1) {
      // The same clock the ticket uses (the server's, not SENT).
      assert.equal(await takeRateBudgets(adminDb, [householdBudget], Date.now() - 1000 + i), true);
    }
    assert.deepEqual(await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-day', contentType: 'image/png' }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'rate-limited' });
    assert.equal((await tickets().get()).size, 0);
  });

  test('HH-12: tickets are budgeted per kid', async () => {
    const outcomes = [];
    for (let i = 0; i <= PROOF_UPLOAD_BUDGETS.perUploader; i += 1) {
      outcomes.push((await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-day', contentType: 'image/png' }, SENT)).status);
    }
    assert.equal(outcomes.filter((s) => s === 'ready').length, PROOF_UPLOAD_BUDGETS.perUploader);
    assert.deepEqual(await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-day', contentType: 'image/png' }, SENT), { choreId: 'dishes-day', status: 'refused', refused: 'rate-limited' });
    assert.equal((await tickets().get()).size, PROOF_UPLOAD_BUDGETS.perUploader);
  });

  test('HH-12: a ticket says exactly what may be uploaded, and expires', async () => {
    const nowMs = Date.parse('2026-11-27T18:00:00Z');
    const begun = await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-day', contentType: 'image/webp' }, SENT, nowMs);
    assert.equal(begun.status, 'ready');
    if (begun.status !== 'ready') return;
    assert.match(begun.path, new RegExp(`^households/${HOUSE}/chore-proofs/dishes-day/${kid.uid}-[A-Za-z0-9]{32}\\.webp$`));
    const stored = (await tickets().doc(proofTicketId(begun.path)!).get()).data()!;
    assert.equal(stored.uid, kid.uid);
    assert.equal(stored.contentType, 'image/webp');
    assert.equal(stored.maxBytes, 5 * 1024 * 1024);
    assert.equal((stored.expiresAt as Timestamp).toMillis(), nowMs + 10 * 60 * 1000);
  });

  test('HH-12: upkeep removes expired tickets and their uploads, never a waiting photo', async () => {
    const waiting = await upload('dishes-day');
    // Uploaded under a ticket but never sent.
    const abandoned = await upload('dishes-day');
    await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: waiting }, SENT);
    const neverUploaded = await beginChoreProofUploadAs(adminDb, HOUSE, kid, { choreId: 'dishes-day', contentType: 'image/png' }, SENT);
    assert.equal(neverUploaded.status, 'refused', 'a photo is waiting now');
    const sweepBucket: ProofSweepBucket = {
      getFiles: async () => [[], null],
      file: (name: string) => ({ delete: async () => { deleted.push(name); files.delete(name); } }),
    };
    // Not expired yet: nothing goes.
    assert.equal(await sweepExpiredProofUploads(adminDb, sweepBucket, HOUSE, new Date()), 0);
    assert.equal(await sweepExpiredProofUploads(adminDb, sweepBucket, HOUSE, new Date(Date.now() + 11 * 60 * 1000)), 1);
    assert.equal(files.has(abandoned), false);
    assert.equal(files.has(waiting), true);
    assert.equal((await tickets().get()).size, 0);
    assert.equal(await sweepExpiredProofUploads(adminDb, null, HOUSE, new Date()), 0);
  });

  test('HH-12: a late send and the sweep never leave a waiting proof without its photo', async () => {
    const sweepBucket: ProofSweepBucket = {
      getFiles: async () => [[], null],
      file: (name: string) => ({ delete: async () => { deleted.push(name); files.delete(name); } }),
    };
    const later = new Date(Date.now() + 11 * 60 * 1000);
    // The send first: its ticket is used up, so the sweep leaves the photo alone.
    const sentFirst = await upload('dishes-day');
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: sentFirst }, SENT)).status, 'pending');
    assert.equal(await sweepExpiredProofUploads(adminDb, sweepBucket, HOUSE, later), 0);
    assert.equal(files.has(sentFirst), true);
    await reviewChoreProofAs(adminDb, bucket, HOUSE, parent, { choreId: 'dishes-day', approve: false, photoPath: sentFirst });
    // The sweep first: the ticket is claimed, so the late send is refused and nothing waits.
    const sweptFirst = await upload('dishes-day');
    assert.equal(await sweepExpiredProofUploads(adminDb, sweepBucket, HOUSE, later), 1);
    assert.equal(files.has(sweptFirst), false);
    assert.equal((await submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: sweptFirst }, SENT)).status, 'refused');
    assert.notEqual((await read('dishes-day')).proof?.status, 'pending');
    // Both at once, a few times: a waiting proof always has its photo.
    for (let i = 0; i < 4; i += 1) {
      await chores().doc('dishes-day').update({ proof: null });
      const raced = await upload('dishes-day');
      await Promise.all([
        submitChoreProofAs(adminDb, bucket, HOUSE, kid, { choreId: 'dishes-day', photoPath: raced }, SENT).catch(() => null),
        sweepExpiredProofUploads(adminDb, sweepBucket, HOUSE, later),
      ]);
      const proof = (await read('dishes-day')).proof;
      if (proof?.status === 'pending') assert.equal(files.has(proof.photoPath), true, 'the waiting photo is there');
    }
  });
});
