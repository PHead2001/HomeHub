import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CollectionReference, DocumentReference, Query, Timestamp } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { authorizeHouseholdAction, type AuthorizedHouseholdUser } from '../../src/ai/action-auth';
import { aggregateHomeOverviewFacts } from '../../src/ai/overview-facts';
import { DAY_MS, toDate } from '../../src/ai/overview-fact-helpers';

// Audit 3 EH-16: the AI overview reads a bounded window of pet care, never whole histories,
// reads the household document once (authorization's read) and gets the caller's display
// name from authorization. Against the Firestore and Auth emulators, with the clock pinned.
const HOUSEHOLD = 'overview-bounded-house';
const household = adminDb.collection('households').doc(HOUSEHOLD);
const CALLER = { uid: 'overview-bounded-owner', email: 'overview.owner@example.test' };
const NOW = new Date('2026-08-01T12:00:00.000Z');
/** UTC+14: at NOW it is already 2026-08-02 there, so the household day differs from the UTC and default days. */
const ZONE = 'Pacific/Kiritimati';
const SINCE = new Date(NOW.getTime() - 7 * DAY_MS);
const KINDS = ['feeding-logs', 'medication-logs', 'care-logs'] as const;
const PETS = ['pet-a', 'pet-b'];
const OLD_ENTRIES = 120;

const at = (ms: number) => new Date(ms);
const iso = (ms: number) => at(ms).toISOString();

/** A year of history in both date shapes, then the window's edge cases. */
const entriesFor = (): Array<Record<string, unknown>> => {
  const entries: Array<Record<string, unknown>> = [];
  for (let index = 0; index < OLD_ENTRIES; index += 1) {
    const when = NOW.getTime() - (10 + index * 3) * DAY_MS;
    entries.push({ date: index % 2 === 0 ? Timestamp.fromMillis(when) : iso(when), note: 'old' });
  }
  entries.push(
    // Inside the window: six per kind.
    { date: Timestamp.fromMillis(NOW.getTime() - DAY_MS) },
    { date: iso(NOW.getTime() - 2 * DAY_MS) },
    { date: '2026-07-30' },
    { date: '2026-07-26T01:00:00+09:00' }, // 2026-07-25T16:00Z, inside
    { date: Timestamp.fromMillis(SINCE.getTime() + 1000) },
    { date: Timestamp.fromMillis(NOW.getTime() + 2 * DAY_MS) }, // future-dated entries count
    // Outside: just before the window in both shapes, a date-only day at UTC midnight, undated.
    { date: Timestamp.fromMillis(SINCE.getTime() - 1000) },
    { date: iso(SINCE.getTime() - 1000) },
    { date: '2026-07-25' },
    { note: 'no date' },
  );
  return entries;
};
const INSIDE_PER_KIND = 6;

async function idToken() {
  await adminAuth.deleteUser(CALLER.uid).catch(() => undefined);
  await adminAuth.createUser(CALLER);
  const customToken = await adminAuth.createCustomToken(CALLER.uid);
  const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  assert.ok(response.ok, 'emulator sign-in');
  return ((await response.json()) as { idToken: string }).idToken;
}

/** The old aggregation: every log of every pet, filtered to the window in memory. */
async function oracle() {
  let count = 0;
  for (const pet of PETS) {
    for (const kind of KINDS) {
      for (const entry of (await household.collection('pets').doc(pet).collection(kind).get()).docs) {
        const date = toDate(entry.get('date'));
        if (date && NOW.getTime() - date.getTime() <= 7 * DAY_MS) count += 1;
      }
    }
  }
  return count;
}

// Records what the aggregation reads, through the Admin SDK's own classes.
type Read = { path: string; whole: boolean; size: number };
const recording = { on: false, reads: [] as Read[], filters: [] as Array<{ path: string; args: unknown[] }>, docReads: [] as string[] };
const queryPath = new WeakMap<object, string>();
const original = { where: Query.prototype.where, get: Query.prototype.get, docGet: DocumentReference.prototype.get };

const startRecording = () => {
  Query.prototype.where = function (this: Query, ...args: unknown[]) {
    const next = (original.where as (...values: unknown[]) => Query).apply(this, args);
    const path = this instanceof CollectionReference ? this.path : (queryPath.get(this) ?? '?');
    queryPath.set(next, path);
    if (recording.on) recording.filters.push({ path, args });
    return next;
  } as typeof Query.prototype.where;
  Query.prototype.get = async function (this: Query) {
    const snapshot = await original.get.call(this);
    if (recording.on) {
      const whole = this instanceof CollectionReference;
      recording.reads.push({ path: whole ? (this as CollectionReference).path : (queryPath.get(this) ?? '?'), whole, size: snapshot.size });
    }
    return snapshot;
  } as typeof Query.prototype.get;
  DocumentReference.prototype.get = async function (this: DocumentReference) {
    if (recording.on) recording.docReads.push(this.path);
    return original.docGet.call(this);
  } as typeof DocumentReference.prototype.get;
};
const stopRecording = () => {
  Query.prototype.where = original.where;
  Query.prototype.get = original.get;
  DocumentReference.prototype.get = original.docGet;
};

let user: AuthorizedHouseholdUser;

before(async () => {
  process.env.HOMEHUB_TEST_NOW = NOW.toISOString();
  await adminDb.recursiveDelete(household);
  await household.set({ name: 'Overview Bounded House', ownerUid: CALLER.uid, timeZone: ZONE });
  // A batch dated the UTC day: already expired in the household's day (UTC+14), not in UTC or the default zone.
  await household.collection('pantry-inventory').doc('batch-1').set({ name: 'Yogurt', expiryDate: '2026-08-01', packages: 1, schemaVersion: 2 });
  await household.collection('members').doc(CALLER.uid).set({ uid: CALLER.uid, email: CALLER.email, displayName: 'Overview Tester', role: 'owner', status: 'active', permissions: {} });
  const writer = adminDb.bulkWriter();
  for (const pet of PETS) {
    const ref = household.collection('pets').doc(pet);
    void writer.set(ref, { name: pet });
    for (const kind of KINDS) {
      entriesFor().forEach((entry, index) => void writer.set(ref.collection(kind).doc(`entry-${index}`), entry));
    }
  }
  await writer.close();
  user = await authorizeHouseholdAction({ idToken: await idToken(), householdId: HOUSEHOLD }, 'household.view');
});

after(async () => {
  stopRecording();
  delete process.env.HOMEHUB_TEST_NOW;
  await adminDb.recursiveDelete(household);
  await adminAuth.deleteUser(CALLER.uid).catch(() => undefined);
});

describe('AI overview reads (EH-16)', () => {
  test('authorization returns the display name and the household time zone it read', () => {
    assert.equal(user.displayName, 'Overview Tester');
    assert.equal(user.timeZone, ZONE);
  });

  test('a long history gives the same pet facts as reading it all, from bounded queries only', async () => {
    const expected = await oracle();
    assert.equal(expected, PETS.length * KINDS.length * INSIDE_PER_KIND, 'the oracle counts the window');

    startRecording();
    recording.on = true;
    let facts;
    try {
      ({ facts } = await aggregateHomeOverviewFacts(user));
    } finally {
      recording.on = false;
      stopRecording();
    }
    assert.deepEqual(facts.pets, { totalPets: PETS.length, recentCareEntries: expected });

    const isLog = (path: string) => KINDS.some(kind => path.endsWith(`/${kind}`));
    const logReads = recording.reads.filter(read => isLog(read.path));
    assert.equal(logReads.filter(read => read.whole).length, 0, 'no pet history is read whole');
    assert.equal(logReads.length, PETS.length * KINDS.length * 2, 'each kind in both date shapes');
    const logFilters = recording.filters.filter(filter => isLog(filter.path));
    assert.equal(logFilters.length, logReads.length);
    for (const { args } of logFilters) {
      assert.equal(args[0], 'date');
      assert.equal(args[1], '>=');
      const bound = args[2];
      if (bound instanceof Timestamp) assert.equal(bound.toMillis(), SINCE.getTime(), 'the Timestamp shape starts at the window');
      else assert.equal(bound, '2026-07-24', 'the string shape starts a day before the window');
    }
    const docsRead = logReads.reduce((sum, read) => sum + read.size, 0);
    const history = PETS.length * KINDS.length * entriesFor().length;
    assert.ok(docsRead < 60, `read ${docsRead} log documents of ${history}`);
  });

  test('the household document is not read again by the aggregation', async () => {
    startRecording();
    recording.on = true;
    recording.docReads = [];
    try {
      await aggregateHomeOverviewFacts(user);
    } finally {
      recording.on = false;
      stopRecording();
    }
    assert.deepEqual(recording.docReads.filter(path => path === household.path), []);
  });

  test("the household's zone still decides household days (taken from authorization)", async () => {
    const { facts } = await aggregateHomeOverviewFacts(user);
    assert.equal(facts.pantry?.expired, 1, 'expired on the household day 2026-08-02');
    assert.equal(facts.pantry?.expiringWithinSevenDays, 0);
  });
});
