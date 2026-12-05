import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import { FieldValue, Timestamp, type DocumentReference } from 'firebase-admin/firestore';
import { adminDb, adminStorageBucket } from '../../src/lib/server/firebase-admin';
import { leaveHousehold, removeMember } from '../../src/lib/server/household-membership';
import { sweepEndedGuestPasses } from '../../functions/src/guest-pass-sweep';
import { LINK_ROTATION_PATH, linkRepairDue, linkRotationDue, repairHouseholdLinks, rotateHouseholdLinks, type RotationBucket } from '../../functions/src/shared/link-rotation';
import { seedHousehold, type Person } from './device-test-helpers';
import { house } from './device-actor-helpers';

// Audit 3 HH-11 (second half): download links to household files stop working after someone
// leaves. Against the Firestore and Storage emulators: a departure requests a rotation, the
// rotation gives every household file a new token, points every stored URL at it (copies
// included) and drops the old token, so a link the departed person copied no longer opens.

const H = 'link-rotation-house';
const owner: Person = { uid: 'lr-owner', email: 'lr.owner@example.test', displayName: 'Olive', role: 'owner' };
const member: Person = { uid: 'lr-member', email: 'lr.member@example.test', displayName: 'Max', role: 'member' };
const leaver: Person = { uid: 'lr-leaver', email: 'lr.leaver@example.test', displayName: 'Lee', role: 'member' };

const bucket = () => adminStorageBucket()!;
const rotationBucket = () => bucket() as unknown as RotationBucket;
const job = () => house(H).collection(LINK_ROTATION_PATH[0]).doc(LINK_ROTATION_PATH[1]);
const urlOf = (path: string, token: string) =>
  `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${bucket().name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
const opens = async (url: string) => (await fetch(url)).status === 200;
const tokensOf = async (path: string) => String((await bucket().file(path).getMetadata())[0].metadata?.firebaseStorageDownloadTokens ?? '');

const FILES = {
  pet: `households/${H}/pets/rex/photo.jpg`,
  product: `households/${H}/barcode-library/0012345678905.jpg`,
  kid: `households/${H}/members/kid_aaaaaaaaaaaaaaaaaaaa/avatar/photo.jpg`,
  receipt: `households/${H}/maintenance/home_asset/boiler/receipt.pdf`,
  thumb: `households/${H}/maintenance/home_asset/boiler/receipt-thumb.jpg`,
} as const;
const OLD = 'old-token';
/** A link planted on another host that names a household file. */
const planted = () => `https://attacker.example/v0/b/${bucket().name}/o/${encodeURIComponent(FILES.pet)}?alt=media&token=${OLD}`;

/** Every string in every document under the household, at any depth. */
async function allStrings(ref: DocumentReference): Promise<string[]> {
  const out: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) Object.values(value).forEach(walk);
  };
  const snap = await ref.get();
  if (snap.exists) walk(snap.data());
  for (const sub of await ref.listCollections()) {
    for (const doc of await sub.listDocuments()) out.push(...await allStrings(doc));
  }
  return out;
}

async function seedFiles() {
  for (const path of Object.values(FILES)) {
    await bucket().file(path).save(Buffer.from('file'), { contentType: path.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg', metadata: { metadata: { firebaseStorageDownloadTokens: OLD } } });
  }
  // A file nobody made a link for: nothing to rotate.
  await bucket().file(`households/${H}/pets/rex/no-link.jpg`).save(Buffer.from('file'), { contentType: 'image/jpeg' });
  const h = house(H);
  await h.collection('pets').doc('rex').set({ name: 'Rex', photoUrl: urlOf(FILES.pet, OLD) });
  await h.collection('barcode-library').doc('0012345678905').set({ name: 'Paper towels', imageUrl: urlOf(FILES.product, OLD) });
  // A copy of the product image on a shopping item, and on a notice.
  await h.collection('shopping-lists').doc('weekly').set({ name: 'Weekly' });
  await h.collection('shopping-lists').doc('weekly').collection('items').doc('i1').set({ name: 'Paper towels', imageUrl: urlOf(FILES.product, OLD) });
  await h.collection('notifications').doc('n1').set({ title: 'Added', imageUrl: urlOf(FILES.product, OLD), createdAt: Timestamp.now() });
  await h.collection('members').doc('kid_aaaaaaaaaaaaaaaaaaaa').set({ uid: 'kid_aaaaaaaaaaaaaaaaaaaa', kind: 'identity', role: 'child', status: 'active', displayName: 'Mia', avatarUrl: urlOf(FILES.kid, OLD) });
  await h.collection('maintenance').doc('boiler').set({
    name: 'Boiler',
    attachments: [{ name: 'Receipt', downloadUrl: urlOf(FILES.receipt, OLD), thumbnailUrl: urlOf(FILES.thumb, OLD), uploadedAt: Timestamp.now() }],
    // Not household files: left alone.
    manualUrl: 'https://example.com/manual.pdf?token=abc',
    // A link planted on another host that names a household file: never given the new token.
    planted: planted(),
    profilePhoto: urlOf('users/lr-owner/avatars/me.jpg', OLD),
  });
}

beforeEach(async () => {
  await adminDb.recursiveDelete(house(H));
  await bucket().deleteFiles({ prefix: `households/${H}/` }).catch(() => undefined);
  await seedHousehold(H, [owner, member, leaver]);
  for (const person of [owner, member, leaver]) {
    await house(H).collection('members').doc(person.uid).collection('private').doc('contact').set({ email: person.email, updatedAt: '2026-11-01T00:00:00.000Z' });
  }
  await seedFiles();
});

after(async () => {
  await adminDb.recursiveDelete(house(H));
  await bucket().deleteFiles({ prefix: `households/${H}/` }).catch(() => undefined);
});

describe('download link rotation (HH-11)', () => {
  test('a removed member\'s copied links stop working; everyone else\'s stored links keep working', async () => {
    // Before: the links the member could copy open without signing in.
    for (const path of Object.values(FILES)) assert.equal(await opens(urlOf(path, OLD)), true, path);
    // The emulator checks tokens, so this test can prove the fix.
    assert.equal(await opens(urlOf(FILES.pet, 'a-made-up-token')), false);

    await removeMember(owner, H, leaver.uid);
    assert.equal(linkRotationDue((await job().get()).data()), true, 'the removal requests a rotation');

    const outcome = await rotateHouseholdLinks(adminDb, rotationBucket(), H, new Date(), Timestamp);
    assert.equal(outcome.status, 'done');
    assert.equal(outcome.status === 'done' && outcome.files, Object.keys(FILES).length);

    for (const path of Object.values(FILES)) {
      const tokens = await tokensOf(path);
      assert.ok(tokens && !tokens.includes(',') && tokens !== OLD, `${path}: one new token (${tokens})`);
      assert.equal(await opens(urlOf(path, OLD)), false, `${path}: the old link is dead`);
      assert.equal(await opens(urlOf(path, tokens)), true, `${path}: the new link opens`);
    }
    // Every stored copy points at the new token; no stored string still carries the old one
    // for a household file.
    const strings = await allStrings(house(H));
    const stale = strings.filter((value) => value.includes(`token=${OLD}`) && value.includes(encodeURIComponent(`households/${H}/`)) && value !== planted());
    assert.deepEqual(stale, []);
    const pet = (await house(H).collection('pets').doc('rex').get()).data()!;
    assert.equal(pet.photoUrl, urlOf(FILES.pet, await tokensOf(FILES.pet)));
    const item = (await house(H).collection('shopping-lists').doc('weekly').collection('items').doc('i1').get()).data()!;
    assert.equal(item.imageUrl, urlOf(FILES.product, await tokensOf(FILES.product)));
    const boiler = (await house(H).collection('maintenance').doc('boiler').get()).data()!;
    assert.equal(boiler.attachments[0].downloadUrl, urlOf(FILES.receipt, await tokensOf(FILES.receipt)));
    assert.ok(boiler.attachments[0].uploadedAt instanceof Timestamp, 'other values keep their type');
    assert.equal(boiler.manualUrl, 'https://example.com/manual.pdf?token=abc');
    assert.equal(boiler.planted, planted(), 'a foreign host never receives the new token');
    assert.equal(boiler.profilePhoto, urlOf('users/lr-owner/avatars/me.jpg', OLD), 'profile photos are not household files');
    assert.equal(await tokensOf(`households/${H}/pets/rex/no-link.jpg`), '', 'a file without a link gets none');

    const done = (await job().get()).data();
    assert.equal(linkRotationDue(done), false);
    assert.equal(done?.leaseUntil, null);
    assert.equal(linkRepairDue(done, new Date()), true, 'stored links are repaired for a day');
    // Nothing more to do.
    assert.deepEqual(await rotateHouseholdLinks(adminDb, rotationBucket(), H, new Date(), Timestamp), { status: 'idle' });
  });

  test('leaving and an ended account guest pass request a rotation too', async () => {
    await leaveHousehold(leaver, H);
    assert.equal(linkRotationDue((await job().get()).data()), true, 'leaving');
    await job().delete();
    await house(H).collection('members').doc(member.uid).update({ role: 'guest', accessUntil: Timestamp.fromMillis(Date.now() - 60_000) });
    assert.equal(await sweepEndedGuestPasses(adminDb, H, new Date(), { Timestamp, FieldValue }), 1);
    assert.equal(linkRotationDue((await job().get()).data()), true, 'guest pass ended');
  });

  test('a run interrupted after adding new tokens finishes with one fresh token per file, and a live lease is respected', async () => {
    await removeMember(owner, H, leaver.uid);
    // An earlier attempt added a token to the pet photo and pointed the record at it, then stopped.
    // (A token anyone put on the file, through metadata a client may write, is treated the same.)
    await bucket().file(FILES.pet).setMetadata({ metadata: { firebaseStorageDownloadTokens: `${OLD},half-done`, homehubLinkRotation: '1' } });
    await house(H).collection('pets').doc('rex').update({ photoUrl: urlOf(FILES.pet, 'half-done') });
    await job().set({ leaseUntil: Timestamp.fromMillis(Date.now() + 60_000), runId: 'other' }, { merge: true });
    assert.deepEqual(await rotateHouseholdLinks(adminDb, rotationBucket(), H, new Date(), Timestamp), { status: 'busy' });
    // The lease passes.
    await job().set({ leaseUntil: Timestamp.fromMillis(Date.now() - 1) }, { merge: true });
    const outcome = await rotateHouseholdLinks(adminDb, rotationBucket(), H, new Date(), Timestamp);
    assert.equal(outcome.status, 'done');
    const fresh = await tokensOf(FILES.pet);
    assert.ok(fresh && !fresh.includes(',') && fresh !== 'half-done' && fresh !== OLD, `one fresh token (${fresh})`);
    assert.equal((await house(H).collection('pets').doc('rex').get()).get('photoUrl'), urlOf(FILES.pet, fresh));
    assert.equal(await opens(urlOf(FILES.pet, OLD)), false);
    assert.equal(await opens(urlOf(FILES.pet, 'half-done')), false, 'no token known before the run survives');
  });

  test('a departure that commits while a rotation runs is due again afterwards', async () => {
    await removeMember(owner, H, leaver.uid);
    // A second departure commits while the run is listing files.
    let departed = false;
    const racing: RotationBucket = {
      name: bucket().name,
      getFiles: async (query) => {
        if (!departed) {
          departed = true;
          await removeMember(owner, H, member.uid);
        }
        return rotationBucket().getFiles(query);
      },
    };
    assert.equal((await rotateHouseholdLinks(adminDb, racing, H, new Date(), Timestamp)).status, 'done');
    assert.equal(linkRotationDue((await job().get()).data()), true, 'the later departure still gets its own rotation');
    const before = await tokensOf(FILES.pet);
    assert.equal((await rotateHouseholdLinks(adminDb, rotationBucket(), H, new Date(), Timestamp)).status, 'done');
    assert.notEqual(await tokensOf(FILES.pet), before, 'rotated again');
    assert.equal(linkRotationDue((await job().get()).data()), false);
  });

  test('a link written with a dropped token after a rotation (a save in flight) is repaired', async () => {
    await removeMember(owner, H, leaver.uid);
    await rotateHouseholdLinks(adminDb, rotationBucket(), H, new Date(), Timestamp);
    // A pet save that started before the rotation writes the old link afterwards.
    await house(H).collection('pets').doc('rex').update({ photoUrl: urlOf(FILES.pet, OLD) });
    assert.equal(await repairHouseholdLinks(adminDb, rotationBucket(), H), 1);
    assert.equal((await house(H).collection('pets').doc('rex').get()).get('photoUrl'), urlOf(FILES.pet, await tokensOf(FILES.pet)));
    assert.equal(await repairHouseholdLinks(adminDb, rotationBucket(), H), 0, 'nothing left to repair');
  });

  test('an applicant\'s or an ended guest pass\'s own record never receives a fresh token', async () => {
    // A removed person rejoins as an applicant and puts an old household link in their record.
    await house(H).collection('members').doc('lr-applicant').set({ uid: 'lr-applicant', role: 'newuser', status: 'active', displayName: 'Ann', avatarUrl: urlOf(FILES.pet, OLD) });
    await removeMember(owner, H, leaver.uid);
    await rotateHouseholdLinks(adminDb, rotationBucket(), H, new Date(), Timestamp);
    assert.equal((await house(H).collection('members').doc('lr-applicant').get()).get('avatarUrl'), urlOf(FILES.pet, OLD));
    assert.equal(await repairHouseholdLinks(adminDb, rotationBucket(), H), 0);
    assert.equal((await house(H).collection('members').doc('lr-applicant').get()).get('avatarUrl'), urlOf(FILES.pet, OLD));
    // A guest pass that has ended but is not swept yet: also left alone.
    await house(H).collection('members').doc('lr-ended').set({ uid: 'lr-ended', role: 'guest', status: 'active', accessUntil: Timestamp.fromMillis(Date.now() - 60_000), avatarUrl: urlOf(FILES.pet, await tokensOf(FILES.pet) + 'x') });
    const endedBefore = (await house(H).collection('members').doc('lr-ended').get()).get('avatarUrl');
    await repairHouseholdLinks(adminDb, rotationBucket(), H);
    assert.equal((await house(H).collection('members').doc('lr-ended').get()).get('avatarUrl'), endedBefore);
    // An approved kid record is rewritten as usual.
    assert.equal((await house(H).collection('members').doc('kid_aaaaaaaaaaaaaaaaaaaa').get()).get('avatarUrl'), urlOf(FILES.kid, await tokensOf(FILES.kid)));
  });

  test('a household being deleted is not rotated (its files are being removed)', async () => {
    await removeMember(owner, H, leaver.uid);
    await house(H).update({ deletingAt: Timestamp.now() });
    const outcome = await rotateHouseholdLinks(adminDb, rotationBucket(), H, new Date(), Timestamp);
    assert.deepEqual(outcome, { status: 'done', files: 0, documents: 0 });
    assert.equal(await tokensOf(FILES.pet), OLD);
  });
});
