import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { ALERT_SWEEP_CURSOR, checkHouseholdAlerts, sweepHomeAssistantAlerts, CHECK_FAILED, TOKEN_UNREADABLE, type AlertCheckDeps } from '../../functions/src/home-assistant-alerts';
import { readTokenKeyring, storedTokenFields } from '../../functions/src/shared/ha-token-crypto';
import { HomeAssistantError, type HomeAssistantSnapshot } from '../../functions/src/shared/ha-transport';
import type { HomeAssistantEntitySummary } from '../../functions/src/shared/ha-entities';

// AU3-10: the scheduled sensor check (functions/src/home-assistant-alerts.ts) against the
// Firestore emulator. Home Assistant itself is faked, except in the test that proves the real
// transport still refuses a private address before any request.
const HOUSE = 'ha-sweep-house';
const OTHER = 'ha-sweep-not-connected';
// Sorted next to each other, after a cursor of 'ha-sweep-r0'.
const ROTATION = ['ha-sweep-r1', 'ha-sweep-r2', 'ha-sweep-r3'];
const cursorRef = adminDb.collection(ALERT_SWEEP_CURSOR.collection).doc(ALERT_SWEEP_CURSOR.doc);
const house = adminDb.collection('households').doc(HOUSE);
const automation = house.collection('home-automation');
const keyring = readTokenKeyring({ HOMEHUB_HA_TOKEN_KEY_CURRENT: 'T1', HOMEHUB_HA_TOKEN_KEY_T1: Buffer.alloc(32, 9).toString('base64') });
const NOW = new Date('2026-12-03T12:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

const entity = (entity_id: string, state: string, attributes: HomeAssistantEntitySummary['attributes'], last_changed?: string): HomeAssistantEntitySummary =>
  ({ entity_id, state, attributes, ...(last_changed ? { last_changed } : {}) });
const SNAPSHOT: HomeAssistantSnapshot = {
  total: 2,
  truncated: false,
  entities: [
    entity('binary_sensor.leak', 'on', { device_class: 'moisture', friendly_name: 'Laundry' }, '2026-12-03T11:58:00Z'),
    entity('sensor.smoke_battery', '8', { device_class: 'battery', friendly_name: 'Smoke detector' }),
  ],
};

let reads: string[] = [];
const fakeRead = (result: HomeAssistantSnapshot | Error = SNAPSHOT): AlertCheckDeps['fetchSnapshot'] => async (url, token) => {
  reads.push(`${url} ${token}`);
  if (result instanceof Error) throw result;
  return result;
};
const deps = (now: Date, fetchSnapshot = fakeRead()): AlertCheckDeps => ({ db: adminDb as never, Timestamp, keyring, now, fetchSnapshot });
const connect = (url = 'https://ha.example.test', updatedAt = '2026-12-01T00:00:00.000Z') => Promise.all([
  automation.doc('credentials').set({ url, ...storedTokenFields('long-lived-token-for-tests', keyring, HOUSE), updatedAt }),
  house.update({ homeAssistant: { connected: true } }),
]);
const notices = async () => (await house.collection('notifications').get()).docs.map((d) => d.id).sort();
const status = async () => (await automation.doc('alert-check').get()).data();

const clean = async () => {
  await adminDb.recursiveDelete(house);
  await adminDb.recursiveDelete(adminDb.collection('households').doc(OTHER));
  for (const id of [HOUSE, OTHER, ...ROTATION]) {
    await adminDb.collection('rateBudgets').doc(`ha-alert-check-${id}`).delete();
    await adminDb.recursiveDelete(adminDb.collection('households').doc(id));
  }
  await cursorRef.delete();
};

beforeEach(async () => {
  reads = [];
  await clean();
  await house.set({ name: 'Sweep', ownerUid: 'o1', timeZone: 'America/Chicago', memberEmails: [] });
  await automation.doc('config').set({ favorites: [], rooms: {}, showSensitiveToMembers: false, alerts: [] });
});

after(clean);

describe('AU3-10: sensor alerts checked on a schedule, with no screen open', () => {
  test('reads states with the stored token, writes the notices once and records the success', async () => {
    await connect();
    assert.deepEqual(await checkHouseholdAlerts(deps(NOW), HOUSE), { status: 'checked', created: 2, entities: 2 });
    assert.deepEqual(reads, ['https://ha.example.test long-lived-token-for-tests']);
    assert.deepEqual(await notices(), [`ha-battery-sensor_smoke_battery-2026-12`, `ha-leak-binary_sensor_leak-${Date.parse('2026-12-03T11:58:00Z')}`]);
    assert.deepEqual(await status(), { lastAttemptAt: NOW.toISOString(), lastSuccessAt: NOW.toISOString(), lastFailure: null, entityCount: 2 });
  });

  test('a second run inside the interval does not ask Home Assistant again; a later one never notifies twice', async () => {
    await connect();
    await checkHouseholdAlerts(deps(NOW), HOUSE);
    assert.deepEqual(await checkHouseholdAlerts(deps(later(1)), HOUSE), { status: 'skipped', reason: 'busy' });
    assert.equal(reads.length, 1);
    assert.deepEqual(await checkHouseholdAlerts(deps(later(5)), HOUSE), { status: 'checked', created: 0, entities: 2 });
    assert.equal((await notices()).length, 2);
  });

  test('a failure is recorded with its reason and keeps the last success', async () => {
    await connect();
    await checkHouseholdAlerts(deps(NOW), HOUSE);
    const answer = new HomeAssistantError('Home Assistant rejected the access token. Create a new long-lived token and try again.');
    assert.equal((await checkHouseholdAlerts(deps(later(5), fakeRead(answer)), HOUSE)).status, 'failed');
    const recorded = await status();
    assert.equal(recorded?.lastFailure, answer.userMessage);
    assert.equal(recorded?.lastSuccessAt, NOW.toISOString());
    assert.equal(recorded?.lastAttemptAt, later(5).toISOString());
    assert.equal((await checkHouseholdAlerts(deps(later(10), fakeRead(new Error('socket hang up'))), HOUSE)).status, 'failed');
    assert.equal((await status())?.lastFailure, CHECK_FAILED, 'other errors are never shown as they are');
  });

  test('the real transport still refuses a private address, before any request', async () => {
    await connect('https://192.168.1.10:8123');
    const outcome = await checkHouseholdAlerts({ ...deps(NOW), fetchSnapshot: undefined }, HOUSE);
    assert.equal(outcome.status, 'failed');
    assert.match((await status())?.lastFailure, /private network/);
  });

  test('an unreadable token is a recorded failure; Home Assistant is never asked', async () => {
    await connect();
    await automation.doc('credentials').update({ accessTokenEnc: 'v2:T9:aaaa:bbbb:cccc' });
    assert.deepEqual(await checkHouseholdAlerts(deps(NOW), HOUSE), { status: 'failed', message: TOKEN_UNREADABLE });
    assert.equal(reads.length, 0);
  });

  test('a disconnect or new token during the read writes nothing', async () => {
    await connect();
    const replacing: AlertCheckDeps['fetchSnapshot'] = async () => {
      await automation.doc('credentials').update({ updatedAt: '2026-12-03T12:00:01.000Z' });
      return SNAPSHOT;
    };
    assert.deepEqual(await checkHouseholdAlerts(deps(NOW, replacing), HOUSE), { status: 'skipped', reason: 'changed' });
    assert.deepEqual(await notices(), []);
    assert.equal(await status(), undefined);
  });

  test('a failure from a token replaced during the read is not shown on the new connection', async () => {
    await connect();
    const replacedThenRejected: AlertCheckDeps['fetchSnapshot'] = async () => {
      // An owner saves a new, tested token (which clears the status) while the old one is in flight.
      await automation.doc('credentials').update({ updatedAt: '2026-12-03T12:00:01.000Z' });
      throw new HomeAssistantError('Home Assistant rejected the access token. Create a new long-lived token and try again.');
    };
    assert.equal((await checkHouseholdAlerts(deps(NOW, replacedThenRejected), HOUSE)).status, 'failed');
    assert.equal(await status(), undefined);
    await automation.doc('credentials').delete();
    await checkHouseholdAlerts(deps(later(5), fakeRead(new Error('x'))), HOUSE);
    assert.equal(await status(), undefined, 'a disconnect is never undone');
  });

  test('a household being deleted, or with no credentials, is skipped without a request', async () => {
    await connect();
    await house.update({ deletingAt: Timestamp.fromDate(NOW) });
    assert.deepEqual(await checkHouseholdAlerts(deps(NOW), HOUSE), { status: 'skipped', reason: 'gone' });
    await house.update({ deletingAt: null });
    await automation.doc('credentials').delete();
    assert.deepEqual(await checkHouseholdAlerts(deps(NOW), HOUSE), { status: 'skipped', reason: 'not-connected' });
    assert.equal(reads.length, 0);
  });

  test('the sweep visits connected households only', async () => {
    await connect();
    await adminDb.collection('households').doc(OTHER).set({ name: 'Other', ownerUid: 'o2', memberEmails: [] });
    // Another file's household may still be connected: it gets an empty answer, so no notices.
    const ours: AlertCheckDeps['fetchSnapshot'] = async (url, token) => {
      reads.push(`${url} ${token}`);
      return url === 'https://ha.example.test' ? SNAPSHOT : { entities: [], total: 0, truncated: false };
    };
    const totals = await sweepHomeAssistantAlerts(deps(NOW, ours));
    assert.ok(totals.households >= 1);
    assert.ok(totals.checked >= 1);
    assert.ok(reads.includes('https://ha.example.test long-lived-token-for-tests'));
    assert.equal((await notices()).length, 2);
    assert.equal((await adminDb.collection('households').doc(OTHER).collection('home-automation').doc('alert-check').get()).exists, false);
  });

  test('alerts are judged at the moment the states were read, not when the sweep began', async () => {
    await connect();
    // Garage open since 11:55; an alert after 10 minutes, only until 12:07 UTC.
    await automation.doc('config').set({ favorites: [], rooms: {}, showSensitiveToMembers: false,
      alerts: [{ id: 'garage', entityId: 'cover.garage', minutes: 10, from: '06:00', to: '12:07' }] });
    await house.update({ timeZone: 'UTC' });
    const garage: HomeAssistantSnapshot = { total: 1, truncated: false,
      entities: [entity('cover.garage', 'open', { device_class: 'garage', friendly_name: 'Garage' }, '2026-12-03T11:55:00Z')] };
    // The sweep began at 12:00 (5 min open: too early by the stale clock); this household's
    // states arrive at 12:06 (11 min: due, still inside the window).
    const times = [NOW, later(6)];
    const clock = () => times.shift() ?? later(6);
    const outcome = await checkHouseholdAlerts({ ...deps(NOW, fakeRead(garage)), clock }, HOUSE);
    assert.deepEqual(outcome, { status: 'checked', created: 1, entities: 1 });
    const [notice] = (await house.collection('notifications').get()).docs.map((d) => d.data());
    assert.match(String(notice.message), /open for 11 min/);
    assert.equal(notice.createdAt.toDate().toISOString(), later(6).toISOString());
    assert.equal((await status())?.lastSuccessAt, later(6).toISOString());

    // A sweep that began at 12:06 (inside the window) but read these states at 12:08 (after
    // it): nothing is sent, where the sweep's start time would still have sent it.
    await house.collection('notifications').doc(`ha-rule-garage-${Date.parse('2026-12-03T11:55:00Z')}`).delete();
    await adminDb.collection('rateBudgets').doc(`ha-alert-check-${HOUSE}`).delete();
    const late = [later(6), later(8)];
    const outcomeLate = await checkHouseholdAlerts({ ...deps(later(6), fakeRead(garage)), clock: () => late.shift() ?? later(8) }, HOUSE);
    assert.deepEqual(outcomeLate, { status: 'checked', created: 0, entities: 1 });
  });

  test('a run cut short by its time budget carries on where it stopped next time', async () => {
    for (const id of ROTATION) {
      const ref = adminDb.collection('households').doc(id);
      await ref.set({ name: id, ownerUid: 'o1', timeZone: 'UTC', memberEmails: [], homeAssistant: { connected: true } });
      await ref.collection('home-automation').doc('credentials').set({
        url: 'https://ha.example.test', ...storedTokenFields('long-lived-token-for-tests', keyring, id), updatedAt: 'v1',
      });
    }
    await cursorRef.set({ lastStarted: 'ha-sweep-r0' });
    const visited: string[] = [];
    for (let run = 0; run < 3; run++) {
      // A budget of 0: each run starts only its first household, as if the others would not fit.
      const totals = await sweepHomeAssistantAlerts({ ...deps(later(run * 5)), budgetMs: 0, nowMs: () => 0 });
      assert.equal(totals.started, 1);
      visited.push(String((await cursorRef.get()).get('lastStarted')));
    }
    assert.deepEqual(visited, ROTATION, 'each run picked up the next household, never the first again');
    for (const id of ROTATION) {
      const check = await adminDb.collection('households').doc(id).collection('home-automation').doc('alert-check').get();
      assert.ok(check.get('lastSuccessAt'), `${id} was checked`);
    }
  });
});
