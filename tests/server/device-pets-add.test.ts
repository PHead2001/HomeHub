import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import sharp from 'sharp';
import { Timestamp } from 'firebase-admin/firestore';
import { doc, serverTimestamp, writeBatch, type DocumentData, type Firestore as ClientFirestore } from 'firebase/firestore';
import { adminAuth, adminDb, adminStorageBucket } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import { createPetFromTablet, feedPetFromTablet, addCareFromTablet } from '../../src/lib/server/device-pets';
import { PET_PHOTO_UPLOAD_BUDGETS, setPetPhotoFromTablet } from '../../src/lib/server/device-pet-photo';
import { createPetFromTabletAction, setPetPhotoFromTabletAction } from '../../src/app/pets/device-actions';
import { setMyPin, verifyDevicePin } from '../../src/lib/server/pins';
import { EMPTY_PET_FORM, petFieldsFromForm } from '../../src/lib/pets/pet-draft';
import { newPetDocument } from '../../src/lib/pets/new-pet';
import { TABLET_PHOTO_MAX_BYTES } from '../../src/lib/barcode/tablet-photo';
import { storagePathOfUrl } from '../../src/lib/pets/profile';
import { clientSession, deleteDeviceUsers, seedHousehold, type Person } from './device-test-helpers';
import { house, opId, pairTablet, type Tablet } from './device-actor-helpers';

// PE3-8 (OD-9d): Add pet and a pet's photo from a wall tablet, PIN level, with real ID tokens
// against the Firestore, Auth and Storage emulators. `pets.pet.create` checks the personal
// form's values with the form's own checks and writes the personal Add dialog's document (the
// rules replay it as the person); `pets.photo.upload` takes the photo's bytes through the
// product photos' pipeline (decoded, re-encoded upright at most 1024 px without metadata,
// stored by the Admin SDK in the pet's own folder) and deletes the photo it replaced only when it
// is the pet's own. Without a PIN both are refused and nothing is written; a retry with the same
// opId answers as the first (one pet, one stored photo); feeding and care stay face level.

const H = 'dev-pets-add-house';
const TZ = 'America/Chicago';
const owner: Person = { uid: 'pa-owner', email: 'pa.owner@example.test', displayName: 'Olive', role: 'owner' };
const member: Person = { uid: 'pa-member', email: 'pa.member@example.test', displayName: 'Max', role: 'member' };
const created = new Set<string>();
let tablet: Tablet;
let other: Tablet;
let ownerDb: ClientFirestore;
const closers: Array<() => Promise<void>> = [];

const pet = (id: string) => house(H).collection('pets').doc(id);
const bucket = () => adminStorageBucket()!;
const folder = (petId: string) => `households/${H}/pets/${petId}/`;
const objects = async (petId: string) => (await bucket().getFiles({ prefix: folder(petId) }))[0].map((f) => f.name).sort();
const exists = async (path: string) => (await bucket().file(path).exists())[0];
const newId = () => `pet-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
// One PIN session per tablet and person (PIN checks have their own per-tablet budget); each use slides it.
const sessions = new Map<string, string>();
const pinOf = async (t: Tablet, person: Person) => {
  const key = `${t.idToken}|${person.uid}`;
  if (!sessions.has(key)) sessions.set(key, (await verifyDevicePin({ idToken: t.idToken, householdId: H, actorUid: person.uid, pin: '2580' })).pinSessionId);
  return sessions.get(key)!;
};
const pinBase = (t: Tablet, actorUid: string, pinSessionId: string, op = opId()) => ({ idToken: t.idToken, householdId: H, actorUid, pinSessionId, opId: op });
const activity = async (capability: string) =>
  (await house(H).collection('auditLogs').where('action', '==', 'device.action').get()).docs.map((d) => d.data()).filter((entry) => entry.details?.capability === capability);
const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
  assert.equal(error.code, code);
  return true;
});

const values = (extra: Record<string, unknown> = {}) => ({
  ...EMPTY_PET_FORM,
  name: 'Maple',
  type: 'Cat',
  foodSchedule: 'Wet food at dinner',
  meals: [
    { id: 'slot-breakfast', name: 'Breakfast', time: '07:30', amount: '0.5', unit: 'Cups', offDays: [] },
    { id: 'slot-dinner', name: 'Dinner', time: '18:00', amount: '0.5', unit: 'Cups', offDays: [] },
  ],
  vetName: 'Dr. Lee',
  vetPhone: '555 0100',
  weightUnit: 'lb',
  ...extra,
});

let png: Buffer;
let bigJpeg: Buffer;
let jpegWithExif: Buffer;
before(async () => {
  await seedHousehold(H, [owner, member], { timeZone: TZ });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  other = await pairTablet(H, owner, created, 'Hall tablet');
  for (const person of [owner, member]) {
    await adminAuth.deleteUser(person.uid).catch(() => undefined);
    await adminAuth.createUser({ uid: person.uid, email: person.email });
  }
  const ownerSession = await clientSession(await adminAuth.createCustomToken(owner.uid));
  ownerDb = ownerSession.db;
  closers.push(ownerSession.close);
  await setMyPin(owner, { householdId: H, pin: '2580' });
  await setMyPin(member, { householdId: H, pin: '2580' });
  png = await sharp({ create: { width: 48, height: 32, channels: 3, background: '#c03030' } }).png().toBuffer();
  bigJpeg = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#30c060' } }).jpeg({ quality: 60 }).toBuffer();
  jpegWithExif = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3060c0' } })
    .jpeg().withMetadata({ exif: { IFD0: { Copyright: 'camera', Artist: 'someone' } } }).toBuffer();
});

after(async () => {
  for (const close of closers) await close();
  await deleteDeviceUsers([...created]);
  await bucket().deleteFiles({ prefix: `households/${H}/` }).catch(() => undefined);
  await adminDb.recursiveDelete(house(H));
  const budgets = await adminDb.collection('rateBudgets').get();
  await Promise.all(budgets.docs.filter((d) => d.id.includes(H)).map((d) => d.ref.delete()));
  for (const person of [owner, member]) await adminAuth.deleteUser(person.uid).catch(() => undefined);
});

describe('pets.pet.create (PIN level)', () => {
  test('refused without a PIN, or for a person without pets.editProfiles; nothing is written', async () => {
    const petId = newId();
    await refused(createPetFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: owner.uid, opId: opId(), petId, values: values() }), 'pin_required');
    await refused(createPetFromTablet({ ...pinBase(tablet, member.uid, await pinOf(tablet, member)), petId, values: values() }), 'forbidden');
    // The Server Action answers the refusal code (the tablet words it).
    assert.deepEqual(await createPetFromTabletAction({ idToken: tablet.idToken, householdId: H, actorUid: owner.uid, opId: opId(), petId, values: values() }), { ok: false, code: 'pin_required' });
    assert.equal((await pet(petId).get()).exists, false);
  });

  test('creates the personal Add dialog\'s document under the form\'s id, with the plan confirmed by the person at server time; a retry is one pet', async () => {
    const petId = newId();
    const op = opId();
    const pin = await pinOf(tablet, owner);
    const before = new Date();
    assert.deepEqual(await createPetFromTablet({ ...pinBase(tablet, owner.uid, pin, op), petId, values: values() }), { status: 'saved', petId });
    const stored = (await pet(petId).get()).data()!;
    // The same document the personal create builds from the same form (stamps and the device attribution aside).
    const expected = newPetDocument(petFieldsFromForm(values() as never), '', { uid: owner.uid, name: 'Olive', timeZone: TZ }, before, 'STAMP') as Record<string, unknown> & { mealPlan: Record<string, unknown> };
    const { mealPlan, ...rest } = stored;
    const { confirmedAt, ...plan } = mealPlan as Record<string, unknown>;
    assert.ok(confirmedAt instanceof Timestamp);
    const { mealPlan: expectedPlan, ...expectedRest } = expected;
    const { confirmedAt: _stamp, ...expectedPlanFields } = expectedPlan;
    void _stamp;
    assert.deepEqual(rest, expectedRest);
    assert.deepEqual(plan, expectedPlanFields);
    assert.equal(stored.photoUrl, '');
    assert.equal(stored.dataAiHint, 'cat');
    // Exactly the personal document: no fields of the tablet's own (the activity entry names it).
    assert.equal('deviceAttribution' in stored, false);
    // One activity entry naming the pet, for the PIN-level actor.
    const entries = (await activity('pets.pet.create')).filter((entry) => entry.targetName === 'Maple');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].actorUid, owner.uid);
    // A retry of the same press: the stored answer, one pet.
    assert.deepEqual(await createPetFromTablet({ ...pinBase(tablet, owner.uid, pin, op), petId, values: values() }), { status: 'saved', petId, replayed: true });
    // The same opId for another pet, or another press for the same id: a conflict.
    await refused(createPetFromTablet({ ...pinBase(tablet, owner.uid, pin, op), petId: newId(), values: values() }), 'conflict');
    await refused(createPetFromTablet({ ...pinBase(tablet, owner.uid, pin), petId, values: values({ name: 'Other' }) }), 'conflict');
    assert.equal((await house(H).collection('pets').where('name', '==', 'Maple').get()).size, 1);
  });

  test('the form\'s own checks: a name in use (any case), missing or invalid fields, a malformed request', async () => {
    const pin = await pinOf(other, owner);
    await pet('pa-biscuit').set({ name: 'Biscuit', type: 'Dog', foodSchedule: '1 cup', photoUrl: '' });
    const taken = newId();
    assert.deepEqual(await createPetFromTablet({ ...pinBase(other, owner.uid, pin), petId: taken, values: values({ name: ' biscuit ' }) }), { status: 'refused', reason: 'duplicate-name' });
    const empty = await createPetFromTablet({ ...pinBase(other, owner.uid, pin), petId: taken, values: { ...EMPTY_PET_FORM } });
    assert.equal(empty.status, 'refused');
    assert.equal((empty as { reason: string }).reason, 'invalid');
    assert.ok((empty as { errors: Record<string, string> }).errors.name);
    const badTime = await createPetFromTablet({ ...pinBase(other, owner.uid, pin), petId: taken, values: values({ meals: [{ id: 'x', name: 'Breakfast', time: '7', amount: '1', unit: 'Cups', offDays: [] }] }) });
    assert.ok((badTime as { errors: Record<string, string> }).errors['meals.0.time']);
    const badPhone = await createPetFromTablet({ ...pinBase(other, owner.uid, pin), petId: taken, values: values({ vetPhone: 'call me' }) });
    assert.ok((badPhone as { errors: Record<string, string> }).errors.vetPhone);
    await refused(createPetFromTablet({ ...pinBase(other, owner.uid, pin), petId: taken, values: values({ type: 'Dragon' }) }), 'invalid_input');
    await refused(createPetFromTablet({ ...pinBase(other, owner.uid, pin), petId: taken, values: values({ name: 42 }) }), 'invalid_input');
    await refused(createPetFromTablet({ ...pinBase(other, owner.uid, pin), petId: 'Biscuit', values: values({ name: 'Rex' }) }), 'invalid_input');
    assert.equal((await pet(taken).get()).exists, false);
  });

  test('the server\'s document is one the rules let the person write from a phone', async () => {
    const petId = newId();
    assert.equal((await createPetFromTablet({ ...pinBase(other, owner.uid, await pinOf(other, owner)), petId, values: values({ name: 'Parity' }) })).status, 'saved');
    const data = (await pet(petId).get()).data()!;
    await pet(petId).delete();
    const batch = writeBatch(ownerDb);
    batch.set(doc(ownerDb, pet(petId).path), { ...data, mealPlan: { ...(data.mealPlan as DocumentData), confirmedAt: serverTimestamp() } });
    await batch.commit();
  });

  test('feeding and care stay face level: no PIN asked', async () => {
    const petId = newId();
    assert.equal((await createPetFromTablet({ ...pinBase(other, owner.uid, await pinOf(other, owner)), petId, values: values({ name: 'Faceonly' }) })).status, 'saved');
    const fed = await feedPetFromTablet({ idToken: other.idToken, householdId: H, actorUid: member.uid, opId: opId(), petId, portion: { amount: 0.5, unit: 'Cups' }, food: 'Dry' });
    assert.equal(fed.level, 'face');
    const cared = await addCareFromTablet({ idToken: other.idToken, householdId: H, actorUid: member.uid, opId: opId(), petId, activity: 'Brushing', notes: '' });
    assert.equal(cared.status, 'added');
  });
});

describe('pets.photo.upload (PIN level)', () => {
  const photoRequest = (t: Tablet, petId: string, bytes: Buffer, contentType: string, pin: string, op = opId()) => ({ ...pinBase(t, owner.uid, pin, op), petId, contentType, data: bytes.toString('base64') });
  const newPet = async (name: string) => {
    const petId = newId();
    assert.equal((await createPetFromTablet({ ...pinBase(tablet, owner.uid, await pinOf(tablet, owner)), petId, values: values({ name }) })).status, 'saved');
    return petId;
  };

  test('refused without a PIN, for a person without pets.editProfiles, or queued; nothing is stored', async () => {
    const petId = await newPet('Nopin');
    await refused(setPetPhotoFromTablet({ idToken: tablet.idToken, householdId: H, actorUid: owner.uid, opId: opId(), petId, contentType: 'image/png', data: png.toString('base64') }), 'pin_required');
    await refused(setPetPhotoFromTablet({ ...pinBase(tablet, member.uid, await pinOf(tablet, member)), petId, contentType: 'image/png', data: png.toString('base64') }), 'forbidden');
    await refused(setPetPhotoFromTablet({ ...photoRequest(tablet, petId, png, 'image/png', await pinOf(tablet, owner)), queued: { createdAt: new Date().toISOString(), generation: 1 } }), 'invalid_input');
    assert.deepEqual(await setPetPhotoFromTabletAction({ idToken: tablet.idToken, householdId: H, actorUid: owner.uid, opId: opId(), petId, contentType: 'image/png', data: png.toString('base64') }), { ok: false, code: 'pin_required' });
    assert.deepEqual(await objects(petId), []);
    assert.equal((await pet(petId).get()).get('photoUrl'), '');
  });

  test('a photo is checked, re-encoded upright at most 1024 px without its metadata, stored in the pet\'s folder and set; a retry stores nothing more', async () => {
    const petId = await newPet('Photo');
    const pin = await pinOf(tablet, owner);
    const op = opId();
    assert.deepEqual(await setPetPhotoFromTablet(photoRequest(tablet, petId, jpegWithExif, 'image/jpeg', pin, op)), { status: 'saved', petId });
    const url = (await pet(petId).get()).get('photoUrl') as string;
    const path = storagePathOfUrl(url, bucket().name)!;
    assert.match(path, new RegExp(`^${folder(petId)}[0-9a-f-]{36}[.]jpg$`));
    assert.match(url, /[?&]token=/);
    const [bytes] = await bucket().file(path).download();
    const meta = await sharp(bytes).metadata();
    assert.equal(meta.exif, undefined);
    assert.equal(meta.format, 'jpeg');
    assert.deepEqual(await objects(petId), [path]);
    assert.equal((await activity('pets.photo.upload')).length >= 1, true);
    // The same press again: the stored answer, no second object.
    assert.deepEqual(await setPetPhotoFromTablet(photoRequest(tablet, petId, jpegWithExif, 'image/jpeg', pin, op)), { status: 'saved', petId, replayed: true });
    assert.deepEqual(await objects(petId), [path]);
    // A large photo is shrunk to 1024 px on its longest side.
    assert.equal((await setPetPhotoFromTablet(photoRequest(tablet, petId, bigJpeg, 'image/jpeg', pin))).status, 'saved');
    const bigPath = storagePathOfUrl((await pet(petId).get()).get('photoUrl'), bucket().name)!;
    const bigMeta = await sharp((await bucket().file(bigPath).download())[0]).metadata();
    assert.equal(Math.max(bigMeta.width ?? 0, bigMeta.height ?? 0), 1024);
    // The photo it replaced was the pet's own: deleted.
    assert.equal(await exists(path), false);
    assert.deepEqual(await objects(petId), [bigPath]);
  });

  test('bytes that are not the image they claim, too large, or malformed are refused and leave nothing', async () => {
    const petId = await newPet('Badbytes');
    const pin = await pinOf(tablet, owner);
    await refused(setPetPhotoFromTablet(photoRequest(tablet, petId, png, 'image/jpeg', pin)), 'invalid_input');
    await refused(setPetPhotoFromTablet(photoRequest(tablet, petId, Buffer.from('not an image at all'), 'image/png', pin)), 'invalid_input');
    await refused(setPetPhotoFromTablet(photoRequest(tablet, petId, Buffer.alloc(TABLET_PHOTO_MAX_BYTES + 3, 1), 'image/png', pin)), 'invalid_input');
    await refused(setPetPhotoFromTablet(photoRequest(tablet, petId, png, 'image/gif', pin)), 'invalid_input');
    await refused(setPetPhotoFromTablet({ ...pinBase(tablet, owner.uid, pin), petId, contentType: 'image/png', data: '***' }), 'invalid_input');
    await refused(setPetPhotoFromTablet({ ...photoRequest(tablet, petId, png, 'image/png', pin), petId: 'a/b' }), 'invalid_input');
    // A pet that is not there: the stored photo is removed again.
    await refused(setPetPhotoFromTablet(photoRequest(tablet, 'pet-missing0000000000', png, 'image/png', pin)), 'invalid_input');
    assert.deepEqual(await objects('pet-missing0000000000'), []);
    assert.deepEqual(await objects(petId), []);
    assert.equal((await pet(petId).get()).get('photoUrl'), '');
  });

  test('the upload budget: the 21st photo from one tablet within the hour is refused and stores nothing', async () => {
    const rate = await pairTablet(H, owner, created, 'Rate tablet');
    const petId = await newPet('Budget');
    const pin = await pinOf(rate, owner);
    for (let index = 0; index < PET_PHOTO_UPLOAD_BUDGETS.devicePerHour; index += 1) {
      assert.equal((await setPetPhotoFromTablet(photoRequest(rate, petId, png, 'image/png', pin))).status, 'saved');
    }
    const stored = await objects(petId);
    const url = (await pet(petId).get()).get('photoUrl');
    await refused(setPetPhotoFromTablet(photoRequest(rate, petId, png, 'image/png', pin)), 'rate_limited');
    assert.deepEqual(await objects(petId), stored);
    assert.equal((await pet(petId).get()).get('photoUrl'), url);
  });

  test('remove deletes the pet\'s own photo; a legacy photo another pet uses is kept', async () => {
    const petId = await newPet('Remove');
    const pin = await pinOf(other, owner);
    assert.equal((await setPetPhotoFromTablet(photoRequest(other, petId, png, 'image/png', pin))).status, 'saved');
    const path = storagePathOfUrl((await pet(petId).get()).get('photoUrl'), bucket().name)!;
    assert.deepEqual(await setPetPhotoFromTablet({ ...pinBase(other, owner.uid, pin), petId, remove: true }), { status: 'saved', petId });
    assert.equal((await pet(petId).get()).get('photoUrl'), '');
    assert.equal(await exists(path), false);
    assert.deepEqual(await setPetPhotoFromTablet({ ...pinBase(other, owner.uid, pin), petId, remove: true }), { status: 'already', petId });
    // A legacy photo directly in the household's pets folder, also another pet's: replaced, never deleted.
    const legacy = `households/${H}/pets/legacy-${randomUUID()}.png`;
    const token = randomUUID();
    await bucket().file(legacy).save(png, { resumable: false, contentType: 'image/png', metadata: { contentType: 'image/png', metadata: { firebaseStorageDownloadTokens: token } } });
    const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST ? `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}` : 'https://firebasestorage.googleapis.com';
    const legacyUrl = `${host}/v0/b/${bucket().name}/o/${encodeURIComponent(legacy)}?alt=media&token=${token}`;
    await pet(petId).update({ photoUrl: legacyUrl });
    await pet('pa-biscuit').set({ name: 'Biscuit', type: 'Dog', foodSchedule: '1 cup', photoUrl: legacyUrl });
    assert.equal((await setPetPhotoFromTablet(photoRequest(other, petId, png, 'image/png', pin))).status, 'saved');
    assert.equal(await exists(legacy), true);
  });
});
