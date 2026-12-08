import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { Timestamp } from 'firebase-admin/firestore';
import { adminAuth, adminDb, adminStorageBucket } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import { OperationError } from '../../src/lib/server/operation-errors';
import { removeDevice } from '../../src/lib/server/device-management';
import { discardLibraryPhotoFromTablet, uploadLibraryPhotoFromTablet } from '../../src/lib/server/device-library-photo';
import { putInPantryFromTablet, undoPantryRestockFromTablet } from '../../src/lib/server/device-pantry';
import { addShoppingItemsFromTablet, undoShoppingAddFromTablet } from '../../src/lib/server/device-shopping';
import { putInPantryForMember, undoPantryRestockForMember } from '../../src/lib/server/personal-scanner';
import { LIBRARY_PHOTO_UPLOAD_BUDGETS, TABLET_PHOTO_MAX_BYTES, libraryPhotos, type LibraryPhotoBucket } from '../../src/lib/server/library-photo-uploads';
import { LINK_ROTATION_PATH, firebaseTokenRemover, rotateHouseholdLinks, type RotationBucket } from '../../functions/src/shared/link-rotation';
import { photoPathAcceptedOnCreate, photoUrlAcceptedOnCreate } from '../../src/lib/barcode/library-writes';
import { sweepExpiredLibraryPhotoUploads } from '../../functions/src/library-photo-sweep';
import { deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { house, opId, pairTablet, type Tablet } from './device-actor-helpers';

// The library half of a card action's answer (absent on the answers that save nothing).
const lib = (result: object) =>
  (result as { library?: { status: string; productId: string; photo?: string } }).library;

// SH3-23: the scan card's optional product photo on the wall tablet. A registered device has no
// Storage access: the photo's bytes go to a device action (`library.photo`, face level, the
// person's shopping.edit, the Shopping section) that checks them by decoding, re-encodes them,
// writes them with the Admin SDK at a path the server chooses and records an upload ticket. The
// card's Put in pantry or Add to list names the upload (`remember.photoUpload`) and the product
// takes it in the action's own transaction; Skip, an action that does not take it, an Undo of the
// product and the hourly sweep remove it. Against the Firestore, Auth and Storage emulators.

const H = 'tablet-photo-house';
const H2 = 'tablet-photo-other';
const owner: Person = { uid: 'tp-owner', email: 'tp.owner@example.test', displayName: 'Olive Stone', role: 'owner' };
const sam: Person = { uid: 'tp-sam', email: 'tp.sam@example.test', displayName: 'Sam', role: 'member' };
const viewer: Person = { uid: 'tp-viewer', email: 'tp.viewer@example.test', displayName: 'Vic', role: 'member', permissions: { 'shopping.edit': false } };
const otherOwner: Person = { uid: 'tp-other-owner', email: 'tp.other@example.test', displayName: 'Ola', role: 'owner' };
const LIST = 'groceries';
const EAN = '4006381333931';
const UPC_ID = '0036000291452';
const created = new Set<string>();
let tablet: Tablet;
let hall: Tablet;
let samToken: string;

const bucket = () => adminStorageBucket()!;
const tickets = () => house(H).collection('library-photo-uploads');
const ticket = (id: string) => tickets().doc(id);
const product = (id: string) => house(H).collection('barcode-library').doc(id);
const pantry = () => house(H).collection('pantry-inventory');
const list = () => house(H).collection('shopping-lists').doc(LIST);
const exists = async (path: string) => (await bucket().file(path).exists())[0];
// Each upload's object path, as the server chose it (a fresh UUID, never the upload id), read
// from its ticket when the upload answered.
const paths = new Map<string, string>();
const photoPath = (uploadId: string) => {
  const path = paths.get(uploadId);
  assert.ok(path, 'an upload made by this test');
  return path;
};
const TABLET_PATH = new RegExp(`^households/${H}/barcode-library/tablet-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](png|jpg|webp)$`);

const request = (who: Person = sam, on: Tablet = tablet, householdId = H) => ({ idToken: on.idToken, householdId, actorUid: who.uid });

let png: Buffer;
let jpegWithExif: Buffer;
before(async () => {
  await seedHousehold(H, [owner, sam, viewer], { timeZone: 'America/Chicago' });
  await seedHousehold(H2, [otherOwner], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  hall = await pairTablet(H, owner, created, 'Hall tablet');
  samToken = await personToken(sam);
  png = await sharp({ create: { width: 48, height: 32, channels: 3, background: '#c03030' } }).png().toBuffer();
  jpegWithExif = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3060c0' } })
    .jpeg().withMetadata({ exif: { IFD0: { Copyright: 'camera', Artist: 'someone' } } }).toBuffer();
});

beforeEach(async () => {
  await adminDb.recursiveDelete(tickets());
  await adminDb.recursiveDelete(pantry());
  await adminDb.recursiveDelete(list());
  await adminDb.recursiveDelete(house(H).collection('barcode-library'));
  await list().set({ name: 'Groceries', type: 'Grocery' });
  await bucket().deleteFiles({ prefix: `households/${H}/barcode-library/` }).catch(() => undefined);
});

after(async () => {
  await deleteDeviceUsers([...created]);
  await bucket().deleteFiles({ prefix: `households/${H}/` }).catch(() => undefined);
  await adminDb.recursiveDelete(house(H));
  await adminDb.recursiveDelete(house(H2));
  const budgets = await adminDb.collection('rateBudgets').get();
  await Promise.all(budgets.docs.filter((d) => d.id.includes(H)).map((d) => d.ref.delete()));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
  await adminAuth.deleteUser(sam.uid).catch(() => undefined);
});

const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
  assert.equal(error.code, code);
  return true;
});

const upload = async (bytes: Buffer = png, contentType = 'image/png', on: Tablet = tablet, who: Person = sam) => {
  const uploadId = randomUUID();
  const answer = await uploadLibraryPhotoFromTablet({ ...request(who, on), uploadId, contentType, data: bytes.toString('base64') });
  assert.deepEqual(answer, { uploadId, status: 'ready' });
  paths.set(uploadId, (await ticket(uploadId).get()).get('path'));
  return uploadId;
};

const putWithPhoto = (uploadId: string, extra: Record<string, unknown> = {}, op = opId(), on: Tablet = tablet) =>
  putInPantryFromTablet({ ...request(sam, on), opId: op, barcode: EAN, name: 'Oat Milk', remember: { location: 'Fridge', photoUpload: uploadId }, ...extra } as never);

describe('library.photo: the upload', () => {
  test('a valid photo is checked, re-encoded without its metadata and stored at the path the server chooses; a retry answers the same', async () => {
    const uploadId = await upload(jpegWithExif, 'image/jpeg');
    const path = photoPath(uploadId);
    assert.match(path, TABLET_PATH);
    assert.ok(path.endsWith('.jpg'));
    assert.ok(!path.includes(uploadId), 'the object is named by the server, never by the upload id');
    assert.ok(await exists(path), 'stored at households/{h}/barcode-library/tablet-{objectId}.jpg');
    assert.ok(photoPathAcceptedOnCreate(H, path));
    const stored = (await ticket(uploadId).get()).data()!;
    assert.equal(stored.state, 'ready');
    assert.equal(stored.deviceId, tablet.deviceId);
    assert.equal(stored.actorUid, sam.uid);
    assert.equal(stored.path, path);
    assert.ok(photoUrlAcceptedOnCreate(H, stored.imageUrl), 'a download URL the library rules accept');
    assert.ok(stored.expiresAt.toMillis() > Date.now() + 14 * 60_000);
    // The link works and serves a decodable JPEG with no EXIF left.
    const response = await fetch(stored.imageUrl);
    assert.equal(response.status, 200);
    const served = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    assert.equal(served.format, 'jpeg');
    assert.equal(served.exif, undefined, 'metadata stripped');
    // The same upload id again (a retry after a lost answer): the same ticket, nothing rewritten.
    const again = await uploadLibraryPhotoFromTablet({ ...request(), uploadId, contentType: 'image/jpeg', data: jpegWithExif.toString('base64') });
    assert.deepEqual(again, { uploadId, status: 'ready' });
    assert.equal((await tickets().get()).size, 1);
  });

  test('wrong type, oversize, undecodable, a mismatched signature and a malformed request are refused and write nothing', async () => {
    const big = Buffer.alloc(TABLET_PHOTO_MAX_BYTES + 3, 1);
    const cases: Array<Record<string, unknown>> = [
      { contentType: 'image/gif', data: png.toString('base64') },
      { contentType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
      { contentType: 'image/png', data: big.toString('base64') },
      { contentType: 'image/png', data: Buffer.from('not an image at all, honestly').toString('base64') },
      { contentType: 'image/jpeg', data: png.toString('base64') },
      { contentType: 'image/png', data: png.subarray(0, png.length - 20).toString('base64') },
      { contentType: 'image/png', data: 'not base64!' },
      { contentType: 'image/png', data: '' },
      { contentType: 'image/png' },
    ];
    for (const input of cases) {
      await refused(uploadLibraryPhotoFromTablet({ ...request(), uploadId: randomUUID(), ...input }), 'invalid_input');
    }
    await refused(uploadLibraryPhotoFromTablet({ ...request(), uploadId: 'photo-1', contentType: 'image/png', data: png.toString('base64') }), 'invalid_input');
    await refused(uploadLibraryPhotoFromTablet({ ...request(), uploadId: randomUUID(), contentType: 'image/png', data: png.toString('base64'), queued: { createdAt: new Date().toISOString() } }), 'invalid_input');
    assert.equal((await tickets().get()).size, 0, 'no ticket');
    const [files] = await bucket().getFiles({ prefix: `households/${H}/barcode-library/` });
    assert.equal(files.length, 0, 'no photo');
  });

  test('refused for another household, a person without shopping.edit, a personal token and a removed tablet', async () => {
    const body = () => ({ uploadId: randomUUID(), contentType: 'image/png', data: png.toString('base64') });
    await refused(uploadLibraryPhotoFromTablet({ ...request(sam, tablet, H2), ...body() }), 'wrong_household');
    await refused(uploadLibraryPhotoFromTablet({ ...request(viewer), ...body() }), 'forbidden');
    await refused(uploadLibraryPhotoFromTablet({ ...request(), idToken: samToken, ...body() }), 'not_a_device');
    const spare = await pairTablet(H, owner, created, 'Spare tablet');
    await removeDevice(owner, { householdId: H, deviceId: spare.deviceId });
    await refused(uploadLibraryPhotoFromTablet({ ...request(sam, spare), ...body() }), 'device_revoked');
    assert.equal((await tickets().get()).size, 0);
  });
});

describe('the card action takes the upload in its own transaction', () => {
  test('Put in pantry with a valid photo reference: the library product is created with that photo and the ticket is used up', async () => {
    const uploadId = await upload();
    const answer = await putWithPhoto(uploadId);
    assert.ok(answer.result.status === 'restocked');
    assert.deepEqual(lib(answer.result), { status: 'saved', productId: EAN, photo: 'saved' });
    const saved = (await product(EAN).get()).data()!;
    assert.equal(saved.imagePath, photoPath(uploadId));
    assert.ok(photoUrlAcceptedOnCreate(H, saved.imageUrl));
    assert.ok(saved.imageUrl.includes(encodeURIComponent(photoPath(uploadId))));
    assert.equal(saved.createdByUid, sam.uid);
    assert.equal(saved.location, 'Fridge');
    assert.equal('deviceId' in saved || 'photoUpload' in saved, false, 'no device field on the product');
    assert.equal((await ticket(uploadId).get()).exists, false, 'the ticket is used up');
    assert.ok(await exists(photoPath(uploadId)), 'the photo stays: the product holds it');
  });

  test('Add to list with Remember and a photo: the same', async () => {
    const uploadId = await upload();
    const answer = await addShoppingItemsFromTablet({
      ...request(), opId: opId(), listId: LIST, entries: [{ name: 'Cola', quantity: 1 }], barcode: UPC_ID, remember: { category: 'Drinks', photoUpload: uploadId },
    });
    assert.ok(answer.result.status === 'added');
    assert.deepEqual(lib(answer.result), { status: 'saved', productId: UPC_ID, photo: 'saved' });
    assert.equal((await product(UPC_ID).get()).get('imagePath'), photoPath(uploadId));
    assert.equal((await ticket(uploadId).get()).exists, false);
  });

  test('a forged reference (no such upload) saves the product without a photo; another tablet\'s upload is refused and left alone', async () => {
    const forged = await putWithPhoto(randomUUID());
    assert.deepEqual(lib(forged.result), { status: 'saved', productId: EAN, photo: 'dropped' });
    assert.equal((await product(EAN).get()).get('imageUrl'), '');
    assert.equal((await product(EAN).get()).get('imagePath'), undefined);
    await product(EAN).delete();
    const theirs = await upload(png, 'image/png', hall);
    await refused(putWithPhoto(theirs), 'invalid_input');
    assert.equal((await product(EAN).get()).exists, false, 'nothing written');
    assert.equal((await pantry().get()).size, 1, 'only the first put');
    assert.equal((await ticket(theirs).get()).get('state'), 'ready', 'the other tablet\'s upload is untouched');
    assert.ok(await exists(photoPath(theirs)));
  });

  test('a client-named photo is refused on the tablet path (a Storage URL or path, a malformed upload id); a personal client cannot name an upload', async () => {
    const uploadId = await upload();
    const url = (await ticket(uploadId).get()).get('imageUrl');
    for (const remember of [
      { imageUrl: url },
      { imagePath: photoPath(uploadId) },
      { photoUpload: 'not-a-uuid' },
      { photoUpload: uploadId, imageUrl: 'https://images.openfoodfacts.org/images/products/1/front.jpg' },
    ]) {
      await refused(putInPantryFromTablet({ ...request(), opId: opId(), barcode: EAN, name: 'Oat Milk', remember } as never), 'invalid_input');
    }
    await assert.rejects(
      putInPantryForMember({ idToken: samToken, householdId: H, uid: sam.uid, opId: opId(), barcode: EAN, name: 'Oat Milk', remember: { photoUpload: uploadId } }),
      (error: unknown) => error instanceof OperationError && error.code === 'invalid',
    );
    assert.equal((await product(EAN).get()).exists, false);
    // An Open Food Facts photo (the card's lookup prefill) is still accepted.
    const off = await putInPantryFromTablet({ ...request(), opId: opId(), barcode: EAN, name: 'Oat Milk', remember: { imageUrl: 'https://images.openfoodfacts.org/images/products/1/front.jpg' } } as never);
    assert.equal(lib(off.result)?.status, 'saved');
  });

  test('a replay of the same opId answers the same and keeps the photo; an expired upload is left out and removed', async () => {
    const uploadId = await upload();
    const op = opId();
    const first = await putWithPhoto(uploadId, {}, op);
    const replay = await putWithPhoto(uploadId, {}, op);
    assert.deepEqual(replay.result, first.result);
    assert.ok(await exists(photoPath(uploadId)), 'a replay never discards the photo the product holds');
    assert.equal((await product(EAN).get()).get('imagePath'), photoPath(uploadId));

    const late = await upload();
    await ticket(late).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const answer = await putInPantryFromTablet({ ...request(), opId: opId(), barcode: '0012345678905', name: 'Beans', remember: { photoUpload: late } } as never);
    assert.deepEqual(lib(answer.result), { status: 'saved', productId: '0012345678905', photo: 'dropped' });
    assert.equal((await product('0012345678905').get()).get('imageUrl'), '');
    assert.equal((await ticket(late).get()).exists, false, 'the expired upload is removed');
    assert.equal(await exists(photoPath(late)), false);
  });
});

describe('an upload nobody takes is removed', () => {
  test('Skip (library.photo.discard) removes the ticket and the photo; another tablet cannot discard it', async () => {
    const uploadId = await upload();
    assert.deepEqual(await discardLibraryPhotoFromTablet({ ...request(sam, hall), uploadId }), { status: 'gone' });
    assert.ok((await ticket(uploadId).get()).exists, 'another tablet cannot remove it');
    assert.deepEqual(await discardLibraryPhotoFromTablet({ ...request(), uploadId }), { status: 'discarded' });
    assert.equal((await ticket(uploadId).get()).exists, false);
    assert.equal(await exists(photoPath(uploadId)), false);
    assert.deepEqual(await discardLibraryPhotoFromTablet({ ...request(), uploadId }), { status: 'gone' });
    // A discarded upload can no longer be taken: the product is saved without it.
    const answer = await putWithPhoto(uploadId);
    assert.equal(lib(answer.result)?.photo, 'dropped');
  });

  test('an action that fails, or finds the product saved already, removes the upload', async () => {
    const failing = await upload();
    await refused(putWithPhoto(failing, { packages: 0 }), 'invalid_input');
    assert.equal((await ticket(failing).get()).exists, false);
    assert.equal(await exists(photoPath(failing)), false);

    await product(EAN).set({ name: 'Oat Milk', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: owner.uid });
    const unused = await upload();
    const answer = await putWithPhoto(unused);
    assert.deepEqual(lib(answer.result), { status: 'exists', productId: EAN, photo: 'dropped' });
    assert.equal((await product(EAN).get()).get('imageUrl'), '', 'a saved product is never changed');
    assert.equal((await ticket(unused).get()).exists, false);
    assert.equal(await exists(photoPath(unused)), false);

    // A list that was deleted meanwhile: the add writes nothing, so nothing takes the photo.
    const gone = await upload();
    await list().delete();
    const add = await addShoppingItemsFromTablet({ ...request(), opId: opId(), listId: LIST, entries: [{ name: 'Cola', quantity: 1 }], barcode: UPC_ID, remember: { photoUpload: gone } });
    assert.equal(add.result.status, 'gone');
    assert.equal((await ticket(gone).get()).exists, false);
    assert.equal(await exists(photoPath(gone)), false);
  });

  test('the hourly sweep removes an expired upload and its photo, never one a product holds or one still in time', async () => {
    const expired = await upload();
    const held = await upload();
    const fresh = await upload();
    await ticket(expired).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    // A ticket a product holds the photo of (written by hand: the card action would have deleted it).
    await product(UPC_ID).set({ name: 'Cola', imageUrl: '', imagePath: photoPath(held), createdAt: new Date().toISOString(), createdByUid: sam.uid });
    await ticket(held).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const removed = await sweepExpiredLibraryPhotoUploads(adminDb, bucket(), H, new Date());
    assert.equal(removed, 2);
    assert.equal(await exists(photoPath(expired)), false);
    assert.equal((await ticket(expired).get()).exists, false);
    assert.ok(await exists(photoPath(held)), 'a photo a product holds stays');
    assert.ok((await ticket(fresh).get()).exists);
    assert.ok(await exists(photoPath(fresh)));
  });
});

describe('Undo of a remembered product removes its photo', () => {
  test('tablet: Put in pantry with a photo, then Undo: the stock, the product and the photo are gone', async () => {
    const uploadId = await upload();
    const op = opId();
    await putWithPhoto(uploadId, {}, op);
    const undone = await undoPantryRestockFromTablet({ ...request(), opId: op });
    assert.deepEqual(undone, { status: 'undone', library: 'removed' });
    assert.equal((await product(EAN).get()).exists, false);
    assert.equal(await exists(photoPath(uploadId)), false);
  });

  test('tablet: Add to list with a photo, then Undo: the photo is gone too', async () => {
    const uploadId = await upload();
    const op = opId();
    await addShoppingItemsFromTablet({ ...request(), opId: op, listId: LIST, entries: [{ name: 'Cola', quantity: 1 }], barcode: UPC_ID, remember: { photoUpload: uploadId } });
    const undone = await undoShoppingAddFromTablet({ ...request(), opId: op });
    assert.deepEqual(undone, { status: 'undone', library: 'removed' });
    assert.equal(await exists(photoPath(uploadId)), false);
  });

  test('a product used since is kept with its photo', async () => {
    const uploadId = await upload();
    const op = opId();
    await putWithPhoto(uploadId, {}, op);
    await product(EAN).update({ brand: 'Oatly' });
    const undone = await undoPantryRestockFromTablet({ ...request(), opId: op });
    assert.deepEqual(undone, { status: 'undone', library: 'kept' });
    assert.ok(await exists(photoPath(uploadId)));
  });

  test('phone: the Undo removes a photo the person uploaded, never someone else\'s', async () => {
    const mine = `households/${H}/barcode-library/${randomUUID()}.png`;
    const theirs = `households/${H}/barcode-library/${randomUUID()}.png`;
    await bucket().file(mine).save(png, { contentType: 'image/png', metadata: { metadata: { uploadedByUid: sam.uid, firebaseStorageDownloadTokens: 't1' } } });
    await bucket().file(theirs).save(png, { contentType: 'image/png', metadata: { metadata: { uploadedByUid: owner.uid, firebaseStorageDownloadTokens: 't2' } } });
    const urlOf = (path: string, token: string) => `http://127.0.0.1:9199/v0/b/${bucket().name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
    const base = { idToken: samToken, householdId: H, uid: sam.uid };
    const op1 = opId();
    await putInPantryForMember({ ...base, opId: op1, barcode: EAN, name: 'Oat Milk', remember: { imageUrl: urlOf(mine, 't1'), imagePath: mine } });
    assert.deepEqual(await undoPantryRestockForMember({ ...base, opId: op1 }), { status: 'undone', library: 'removed' });
    assert.equal(await exists(mine), false, 'their own upload is removed with the product');
    const op2 = opId();
    await putInPantryForMember({ ...base, opId: op2, barcode: UPC_ID, name: 'Cola', remember: { imageUrl: urlOf(theirs, 't2'), imagePath: theirs } });
    assert.deepEqual(await undoPantryRestockForMember({ ...base, opId: op2 }), { status: 'undone', library: 'removed' });
    assert.ok(await exists(theirs), 'someone else\'s photo is never deleted by this Undo');
  });
});

describe('rate limits', () => {
  test('uploads past the tablet\'s hourly budget are refused without a ticket or a photo', async () => {
    // A tablet of its own, so the gate's per-minute budget (60) is not what refuses.
    const garage = await pairTablet(H, owner, created, 'Garage tablet');
    let refusedAt = -1;
    for (let attempt = 0; attempt <= LIBRARY_PHOTO_UPLOAD_BUDGETS.devicePerHour; attempt += 1) {
      const uploadId = randomUUID();
      try {
        await uploadLibraryPhotoFromTablet({ ...request(sam, garage), uploadId, contentType: 'image/png', data: png.toString('base64') });
      } catch (error) {
        assert.ok(error instanceof DeviceActionError && error.code === 'rate_limited', String(error));
        assert.equal((await ticket(uploadId).get()).exists, false);
        const [stored] = await bucket().getFiles({ prefix: `households/${H}/barcode-library/` });
        assert.equal(stored.length, attempt, 'no photo for the refused upload');
        refusedAt = attempt;
        break;
      }
    }
    assert.equal(refusedAt, LIBRARY_PHOTO_UPLOAD_BUDGETS.devicePerHour, 'refused exactly past the hourly budget');
  });
});

describe('library.photo: a used upload id and link rotation (#342 review)', () => {
  const bytesOf = async (url: string) => {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };

  test('an upload id sent again after a card took its photo makes a new object; the product\'s photo and link are untouched', async () => {
    const uploadId = await upload();
    await putWithPhoto(uploadId);
    const saved = (await product(EAN).get()).data()!;
    const before = await bytesOf(saved.imageUrl);
    // The id is no secret once used (the ticket is gone). Another tablet, then the same one, send it again.
    for (const on of [hall, tablet]) {
      const again = await uploadLibraryPhotoFromTablet({ ...request(sam, on), uploadId, contentType: 'image/jpeg', data: jpegWithExif.toString('base64') });
      assert.deepEqual(again, { uploadId, status: 'ready' });
      const fresh = (await ticket(uploadId).get()).data()!;
      assert.equal(fresh.deviceId, on.deviceId);
      assert.match(fresh.path, TABLET_PATH);
      assert.notEqual(fresh.path, saved.imagePath, 'a new object, never the product\'s');
      assert.equal((await discardLibraryPhotoFromTablet({ ...request(sam, on), uploadId })).status, 'discarded');
      assert.equal(await exists(fresh.path), false);
    }
    const after = (await product(EAN).get()).data()!;
    assert.equal(after.imagePath, saved.imagePath);
    assert.equal(after.imageUrl, saved.imageUrl, 'the stored link is unchanged');
    assert.ok(before.equals(await bytesOf(after.imageUrl)), 'the same photo, still served by its link');
  });

  test('the photo is written create-only (the request fails rather than replace an object at its path)', async () => {
    // The Storage emulator does not enforce generation preconditions on uploads, so this checks the
    // condition sent with the write; production Cloud Storage refuses it with 412 when the object exists.
    const real = libraryPhotos.bucket;
    const saves: unknown[] = [];
    libraryPhotos.bucket = () => {
      const inner = real()!;
      return { name: inner.name, file: (path: string) => {
        const target = inner.file(path);
        return { save: (data, options) => { saves.push(options.preconditionOpts); return target.save(data, options); },
          getMetadata: () => target.getMetadata(), delete: (options) => target.delete(options) };
      } } as LibraryPhotoBucket;
    };
    let uploadId: string;
    try {
      uploadId = await upload();
    } finally {
      libraryPhotos.bucket = real;
    }
    assert.deepEqual(saves, [{ ifGenerationMatch: 0 }]);
    assert.ok(await exists(photoPath(uploadId)));
  });

  test('a rotation of the household\'s links while an upload waits for its card: the ticket gets the new token and the product a working link', async () => {
    const uploadId = await upload();
    const oldUrl = (await ticket(uploadId).get()).get('imageUrl');
    await house(H).collection(LINK_ROTATION_PATH[0]).doc(LINK_ROTATION_PATH[1]).set({ requests: 1 });
    const removeToken = firebaseTokenRemover(`http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}`, async () => 'owner');
    try {
      const outcome = await rotateHouseholdLinks(adminDb, bucket() as unknown as RotationBucket, H, new Date(), Timestamp, { removeToken, settleMs: 0 });
      assert.equal(outcome.status, 'done');
      const rotated = (await ticket(uploadId).get()).get('imageUrl');
      assert.notEqual(rotated, oldUrl, 'the ticket points at the new token');
      assert.notEqual((await fetch(oldUrl)).status, 200, 'the old link no longer opens');
      assert.ok(photoUrlAcceptedOnCreate(H, rotated));
      const answer = await putWithPhoto(uploadId);
      assert.deepEqual(lib(answer.result), { status: 'saved', productId: EAN, photo: 'saved' });
      const saved = (await product(EAN).get()).data()!;
      assert.equal(saved.imageUrl, rotated);
      assert.equal((await fetch(saved.imageUrl)).status, 200, 'the product\'s photo opens');
    } finally {
      await adminDb.recursiveDelete(house(H).collection(LINK_ROTATION_PATH[0]));
    }
  });
});
