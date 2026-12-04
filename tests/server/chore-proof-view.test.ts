import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { adminAuth, adminDb, adminStorageBucket } from '../../src/lib/server/firebase-admin';
import { viewChoreProof } from '../../src/app/chores/actions';

// Audit 3 HH-11: the reviewer's photo view through the real server action, against the Auth,
// Firestore and Storage emulators: the ID token is verified, the caller's authority is
// re-checked inside the read-only transaction (recheck), and the photo comes back as a data URL.
const HOUSE = 'proof-view-house';
const house = adminDb.collection('households').doc(HOUSE);
const PATH = `households/${HOUSE}/chore-proofs/dishes-day/pv-kid-AbCdEf123456.png`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const CALLERS = {
  parent: { uid: 'pv-parent', email: 'pv.parent@example.test' },
  member: { uid: 'pv-member', email: 'pv.member@example.test' },
} as const;
type Caller = keyof typeof CALLERS;
const tokens = new Map<Caller, string>();

async function idTokenFor(caller: Caller) {
  const { uid, email } = CALLERS[caller];
  await adminAuth.deleteUser(uid).catch(() => undefined);
  await adminAuth.createUser({ uid, email });
  const customToken = await adminAuth.createCustomToken(uid);
  const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  assert.ok(response.ok, `emulator sign-in for ${caller}`);
  return ((await response.json()) as { idToken: string }).idToken;
}

before(async () => {
  for (const caller of Object.keys(CALLERS) as Caller[]) tokens.set(caller, await idTokenFor(caller));
});

beforeEach(async () => {
  await adminDb.recursiveDelete(house);
  await house.set({ name: 'Proof View', ownerUid: CALLERS.parent.uid, timeZone: 'America/Chicago' });
  await house.collection('members').doc(CALLERS.parent.uid).set({ ...CALLERS.parent, role: 'owner', status: 'active', permissions: {} });
  await house.collection('members').doc(CALLERS.member.uid).set({ ...CALLERS.member, role: 'member', status: 'active', permissions: { 'chores.edit': false } });
  await house.collection('chores').doc('dishes-day').set({
    task: 'Dishes', isCompleted: false, assignedToUid: 'pv-kid',
    proof: { status: 'pending', photoPath: PATH, submittedByUid: 'pv-kid', submittedByName: 'Kid', submittedAt: '2026-11-27T18:00:00.000Z' },
  });
  const bucket = adminStorageBucket();
  assert.ok(bucket, 'storage emulator bucket');
  await bucket!.file(PATH).save(PNG, { contentType: 'image/png', metadata: { metadata: { uploadedByUid: 'pv-kid', ticket: 'pv-kid-AbCdEf123456', validated: 'true' } } });
});

after(async () => {
  await adminDb.recursiveDelete(house);
  await adminStorageBucket()?.file(PATH).delete({ ignoreNotFound: true });
});

describe('viewChoreProof (audit 3 HH-11)', () => {
  test('a reviewer gets the waiting photo as a data URL, with authority re-checked in the transaction', async () => {
    const result = await viewChoreProof({ idToken: tokens.get('parent')!, householdId: HOUSE, choreId: 'dishes-day', photoPath: PATH });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.ok && result.data.status, 'ok');
    assert.ok(result.ok && result.data.status === 'ok' && result.data.dataUrl === `data:image/png;base64,${PNG.toString('base64')}`);
  });

  test('without chores.edit, removed, or with a bad token: nothing is handed out', async () => {
    const noEdit = await viewChoreProof({ idToken: tokens.get('member')!, householdId: HOUSE, choreId: 'dishes-day', photoPath: PATH });
    assert.equal(noEdit.ok, false);
    await house.collection('members').doc(CALLERS.parent.uid).delete();
    const removed = await viewChoreProof({ idToken: tokens.get('parent')!, householdId: HOUSE, choreId: 'dishes-day', photoPath: PATH });
    assert.equal(removed.ok && removed.data.status === 'ok', false);
    const forged = await viewChoreProof({ idToken: 'not-a-token', householdId: HOUSE, choreId: 'dishes-day', photoPath: PATH });
    assert.equal(forged.ok, false);
  });
});
