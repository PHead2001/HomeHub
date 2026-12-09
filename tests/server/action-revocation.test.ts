import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { listChoreSwaps } from '../../src/app/chores/actions';
import { undoMaintenanceLog } from '../../src/app/maintenance/actions';
import { deletePetAction } from '../../src/app/pets/actions';
import { undoTrip } from '../../src/app/shopping/actions';
import { addPantryStockAction, clearPurchasedItemsAction, undoPantryOutOfAction } from '../../src/app/shopping/scanner-actions';
import { getHomeAssistantStatus } from '../../src/app/automation/actions';
import { undoQuickAddChore } from '../../src/app/command/actions';
import { calendarFeedAction } from '../../src/app/calendar/feed-actions';
import { householdServerTimeAction, syncMyMemberProfileAction } from '../../src/app/household/actions';
import { pinStatusAction } from '../../src/app/household/pin-actions';
import { reconcileDeviceSessionsAction } from '../../src/app/household/device-actions';
import { exportMyDataAction } from '../../src/app/profile/account-actions';
import { verifyRecentCaller } from '../../src/lib/server/my-account';
import { categorizeGroceryItem } from '../../src/ai/flows/categorize-grocery-item-flow';

// Phase 6 re-audit HH-04: behaviour tests alongside the textual scan in
// tests/unit/server-action-auth.test.ts. One exported action from each family of personal
// server actions is called, through its export, with a valid, a revoked, a disabled and an
// expired session (against the Auth and Firestore emulators). A revoked, disabled or expired
// session is refused as signed out; a valid one gets past sign-in. Each call is harmless with a
// valid session (a read, or an undo of something that does not exist).
const HOUSE = 'action-revocation-house';
const house = adminDb.collection('households').doc(HOUSE);

const PEOPLE = {
  valid: { uid: 'ar-valid', email: 'ar.valid@example.test' },
  revoked: { uid: 'ar-revoked', email: 'ar.revoked@example.test' },
  disabled: { uid: 'ar-disabled', email: 'ar.disabled@example.test' },
} as const;
type Person = keyof typeof PEOPLE | 'expired';
const tokens = new Map<Person, string>();

async function signIn(uid: string, email: string) {
  await adminAuth.deleteUser(uid).catch(() => undefined);
  await adminAuth.createUser({ uid, email });
  const customToken = await adminAuth.createCustomToken(uid);
  const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  assert.ok(response.ok, `emulator sign-in for ${uid}`);
  return ((await response.json()) as { idToken: string }).idToken;
}

/** The valid person's token with its expiry moved into the past (the emulator's tokens are unsigned). */
const expiredCopy = (idToken: string) => {
  const [header, payload] = idToken.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  const past = Math.floor(Date.now() / 1000) - 7200;
  const changed = Buffer.from(JSON.stringify({ ...claims, iat: past - 3600, auth_time: past - 3600, exp: past })).toString('base64url');
  return `${header}.${changed}.`;
};

/** Whether a result (or a thrown error) says the session was refused as signed out. */
const signedOut = async (call: () => Promise<unknown>) => {
  let outcome: unknown;
  try {
    outcome = await call();
  } catch (error) {
    outcome = { thrown: (error as { code?: unknown })?.code ?? String(error) };
  }
  const text = JSON.stringify(outcome);
  return /"unauthenticated"|sign-in could not be verified|sign-in has expired/i.test(text) ? true : text;
};

const ctx = (person: Person) => ({ idToken: tokens.get(person)!, householdId: HOUSE });

/** One exported action per family; each takes a person and calls the action as them. */
const FAMILIES: Record<string, (person: Person) => Promise<unknown>> = {
  'chores (authorizeMember)': (p) => listChoreSwaps(ctx(p)),
  'maintenance (authorizeMember)': (p) => undoMaintenanceLog({ ...ctx(p), opId: 'no-such-op' }),
  'pets (authorizeMember)': (p) => deletePetAction({ ...ctx(p), petId: 'no-such-pet' }),
  'shopping (authorizeMember)': (p) => undoTrip({ ...ctx(p), tripId: 'no-such-trip' }),
  // SH3-1: the pantry actions on a chosen batch (an Undo of something that never happened).
  'pantry (authorizeMember)': (p) => undoPantryOutOfAction({ ...ctx(p), uid: PEOPLE[p === 'expired' ? 'valid' : p].uid, opId: '00000000-0000-4000-8000-000000000001' }),
  // EH-23: the Pantry page's add (out of shape, so nothing is written) and Clear purchased (a list that does not exist).
  'pantry add (authorizeMember)': (p) => addPantryStockAction({ ...ctx(p), uid: PEOPLE[p === 'expired' ? 'valid' : p].uid, opId: '00000000-0000-4000-8000-000000000002', name: 'Beans', location: 'Pantry', unit: 'cans', packages: 0 }),
  'clear purchased (authorizeMember)': (p) => clearPurchasedItemsAction({ ...ctx(p), uid: PEOPLE[p === 'expired' ? 'valid' : p].uid, opId: '00000000-0000-4000-8000-000000000003', listId: 'no-such-list', itemIds: ['no-such-item'] }),
  'automation (authorizeMember)': (p) => getHomeAssistantStatus(ctx(p)),
  'quick add (authorizeMember)': (p) => undoQuickAddChore({ ...ctx(p), choreId: 'no-such-chore' }),
  'AI flows (authorizeMember)': (p) => categorizeGroceryItem({ itemName: 'milk' } as never, ctx(p)),
  'household (verifyCaller)': (p) => syncMyMemberProfileAction(ctx(p)),
  'server time (verifyCaller)': (p) => householdServerTimeAction({ idToken: tokens.get(p)! }),
  'calendar feed (verifyCaller)': (p) => calendarFeedAction({ ...ctx(p), action: 'read' }),
  'PINs (verifyCaller)': (p) => pinStatusAction(ctx(p)),
  'tablets (verifyCaller)': (p) => reconcileDeviceSessionsAction(ctx(p)),
  'data export (verifyCaller)': (p) => exportMyDataAction({ idToken: tokens.get(p)! }),
  // Account deletion checks its typed confirmation before the session, and a valid call would
  // delete the account, so its sign-in check (`deleteMyAccountAction` calls it) is called directly.
  'account deletion (verifyRecentCaller)': (p) => verifyRecentCaller(tokens.get(p)!),
};

// The Auth emulator checks revocation and disabled accounts on every verification, even when the
// caller does not ask it to; production only checks when asked (`verifyIdToken(token, true)`).
// So that a family that stopped asking fails here, verification without the check behaves as
// production does: a well-formed, unexpired token is accepted whatever has happened to its account.
const emulatorVerify = adminAuth.verifyIdToken.bind(adminAuth);
const asProduction = async (idToken: string, checkRevoked?: boolean) => {
  if (checkRevoked) return emulatorVerify(idToken, true);
  const claims = JSON.parse(Buffer.from(String(idToken).split('.')[1] ?? '', 'base64url').toString('utf8') || '{}');
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) {
    throw Object.assign(new Error('Firebase ID token has expired.'), { code: 'auth/id-token-expired' });
  }
  return { ...claims, uid: claims.sub };
};

before(async () => {
  adminAuth.verifyIdToken = asProduction as typeof adminAuth.verifyIdToken;
  await house.set({ name: 'Action Revocation', ownerUid: PEOPLE.valid.uid, timeZone: 'UTC' });
  for (const { uid, email } of Object.values(PEOPLE)) {
    // Everyone is the owner of their own membership record, so only the session differs.
    await house.collection('members').doc(uid).set({ uid, email, role: uid === PEOPLE.valid.uid ? 'owner' : 'admin', status: 'active', displayName: uid, permissions: {} });
  }
  for (const [person, { uid, email }] of Object.entries(PEOPLE)) tokens.set(person as Person, await signIn(uid, email));
  tokens.set('expired', expiredCopy(tokens.get('valid')!));
  // Revocation compares whole seconds: revoke more than a second after the tokens were minted.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  await adminAuth.revokeRefreshTokens(PEOPLE.revoked.uid);
  await adminAuth.updateUser(PEOPLE.disabled.uid, { disabled: true });
});

after(async () => {
  adminAuth.verifyIdToken = emulatorVerify;
  await adminDb.recursiveDelete(house);
  await Promise.all(Object.values(PEOPLE).map(({ uid }) => adminAuth.deleteUser(uid).catch(() => undefined)));
});

describe('phase 6 HH-04: every server-action family refuses revoked, disabled and expired sessions', () => {
  for (const [family, call] of Object.entries(FAMILIES)) {
    test(family, async () => {
      assert.notEqual(await signedOut(() => call('valid')), true, 'a valid session gets past sign-in');
      for (const person of ['revoked', 'disabled', 'expired'] as const) {
        assert.equal(await signedOut(() => call(person)), true, `${person} session`);
      }
    });
  }
});
