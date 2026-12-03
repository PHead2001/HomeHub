import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { AuthorizationError, authorizeMember, verifyPersonIdToken, type IdTokenVerifier } from '../../src/lib/server/auth';
import { authorizeHouseholdAction } from '../../src/ai/action-auth';
import { HomeHubAiError } from '../../src/ai/errors';
import { deleteShoppingList } from '../../src/app/shopping/actions';

// Audit 3 HH-04 / EH-10: every personal server action verifies the ID token with
// revocation checked, against the Auth and Firestore emulators. Revoked, disabled and
// deleted accounts are refused as unauthenticated; an expired or malformed token too; a
// verifier outage is "unavailable", never a refusal; a valid member passes.
const HOUSE = 'personal-auth-house';
const house = adminDb.collection('households').doc(HOUSE);

const PEOPLE = {
  valid: { uid: 'pa-valid', email: 'pa.valid@example.test', role: 'member' },
  revoked: { uid: 'pa-revoked', email: 'pa.revoked@example.test', role: 'member' },
  disabled: { uid: 'pa-disabled', email: 'pa.disabled@example.test', role: 'member' },
  deleted: { uid: 'pa-deleted', email: 'pa.deleted@example.test', role: 'member' },
  shopper: { uid: 'pa-shopper', email: 'pa.shopper@example.test', role: 'admin' },
  admin: { uid: 'pa-admin', email: 'pa.admin@example.test', role: 'admin' },
} as const;
type Person = keyof typeof PEOPLE;
const tokens = new Map<Person, string>();

async function signIn(person: Person) {
  const { uid, email } = PEOPLE[person];
  await adminAuth.deleteUser(uid).catch(() => undefined);
  await adminAuth.createUser({ uid, email });
  const customToken = await adminAuth.createCustomToken(uid);
  const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  assert.ok(response.ok, `emulator sign-in for ${person}`);
  return ((await response.json()) as { idToken: string }).idToken;
}

const context = (person: Person) => ({ idToken: tokens.get(person)!, householdId: HOUSE });

const refusedWith = async (promise: Promise<unknown>, code: string) => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AuthorizationError || error instanceof HomeHubAiError, String(error));
    assert.equal((error as { code: string }).code, code);
    return true;
  });
};

before(async () => {
  await house.set({ name: 'Personal Auth House', ownerUid: 'pa-owner' });
  for (const [person, { uid, email, role }] of Object.entries(PEOPLE)) {
    await house.collection('members').doc(uid).set({
      uid, email, role, status: 'active', displayName: person,
      // An admin override for an owner-only permission is never honored (firestore.rules).
      permissions: person === 'admin' ? { 'household.delete': true, 'household.transferOwnership': true } : {},
    });
    tokens.set(person as Person, await signIn(person as Person));
  }
  // Revocation compares whole seconds (auth_time vs tokensValidAfterTime): revoke more than
  // a second after the token was minted so the token is unambiguously older.
  await new Promise(resolve => setTimeout(resolve, 1_100));
  await adminAuth.revokeRefreshTokens(PEOPLE.revoked.uid);
  await adminAuth.updateUser(PEOPLE.disabled.uid, { disabled: true });
  await adminAuth.deleteUser(PEOPLE.deleted.uid);
  await house.collection('shopping-lists').doc('keep-me').set({ name: 'Keep me' });
});

after(async () => {
  await adminDb.recursiveDelete(house);
  await Promise.all(Object.values(PEOPLE).map(({ uid }) => adminAuth.deleteUser(uid).catch(() => undefined)));
});

describe('authorizeMember (HH-04, EH-10)', () => {
  test('a valid, current member passes, with the permission', async () => {
    const member = await authorizeMember(context('valid'), 'shopping.view');
    assert.equal(member.uid, PEOPLE.valid.uid);
    assert.equal(member.householdId, HOUSE);
  });

  test('a revoked session is refused as unauthenticated', async () => {
    await refusedWith(authorizeMember(context('revoked'), 'shopping.view'), 'unauthenticated');
  });

  test('a disabled account is refused as unauthenticated', async () => {
    await refusedWith(authorizeMember(context('disabled'), 'shopping.view'), 'unauthenticated');
  });

  test('a deleted account is refused as unauthenticated', async () => {
    await refusedWith(authorizeMember(context('deleted'), 'shopping.view'), 'unauthenticated');
  });

  test('an expired or malformed token is refused as unauthenticated', async () => {
    const expired: IdTokenVerifier = async () => { throw Object.assign(new Error('expired'), { code: 'auth/id-token-expired' }); };
    await refusedWith(authorizeMember(context('valid'), 'shopping.view', { verify: expired }), 'unauthenticated');
    await refusedWith(authorizeMember({ idToken: 'not-a-token', householdId: HOUSE }, 'shopping.view'), 'unauthenticated');
    await refusedWith(authorizeMember({ idToken: '', householdId: HOUSE }), 'unauthenticated');
  });

  test('a verifier outage is unavailable, never a refusal', async () => {
    const outage: IdTokenVerifier = async () => { throw Object.assign(new Error('down'), { code: 'auth/internal-error' }); };
    await refusedWith(authorizeMember(context('valid'), 'shopping.view', { verify: outage }), 'unavailable');
    const noCode: IdTokenVerifier = async () => { throw new Error('socket hang up'); };
    await refusedWith(verifyPersonIdToken(tokens.get('valid'), noCode), 'unavailable');
  });

  test('revocation is checked on every call (the verifier is asked to check it)', async () => {
    const seen: boolean[] = [];
    const spy: IdTokenVerifier = (token, checkRevoked) => { seen.push(checkRevoked); return adminAuth.verifyIdToken(token, checkRevoked); };
    await authorizeMember(context('valid'), undefined, { verify: spy });
    assert.deepEqual(seen, [true]);
  });

  test('owner-only permissions are never granted through an override', async () => {
    await refusedWith(authorizeMember(context('admin'), 'household.delete'), 'forbidden');
    await refusedWith(authorizeMember(context('admin'), 'household.transferOwnership'), 'forbidden');
  });

  test('a household path cannot be smuggled through the id', async () => {
    await refusedWith(authorizeMember({ idToken: tokens.get('valid'), householdId: `${HOUSE}/members/x` }), 'unauthenticated');
  });
});

describe('feature actions refuse revoked sessions (HH-04)', () => {
  test('authorizeHouseholdAction reports the same codes as HomeHubAiError', async () => {
    await refusedWith(authorizeHouseholdAction(context('revoked'), 'shopping.view'), 'unauthenticated');
    await refusedWith(authorizeHouseholdAction(context('disabled'), 'shopping.view'), 'unauthenticated');
    const member = await authorizeHouseholdAction(context('valid'), 'shopping.view');
    assert.equal(member.uid, PEOPLE.valid.uid);
  });

  test('deleting a shopping list with a revoked token is refused and deletes nothing', async () => {
    // Revoke the shopper now: their token was minted over a second ago (before()).
    await adminAuth.revokeRefreshTokens(PEOPLE.shopper.uid);
    const result = await deleteShoppingList({ ...context('shopper'), listId: 'keep-me' });
    assert.equal(result.ok, false);
    assert.equal(result.ok ? null : result.code, 'unauthenticated');
    assert.equal((await house.collection('shopping-lists').doc('keep-me').get()).exists, true);
  });
});
