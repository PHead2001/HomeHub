import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { readTokenKeyring } from '../../src/lib/automation/token-crypto';
import { migrateHaTokens } from '../../scripts/ops/ha-token-migration.mjs';
import { HomeAssistantError } from '../../src/lib/server/home-assistant';
import { changeConfig, deleteCredentials, persistCredentials, readConfig, readConnectedUrl, readCredentials, syncConnectedFlag } from '../../src/lib/server/home-assistant-store';

// Against the Firestore emulator: the write re-checks household and membership.
const HOUSE = 'ha-store-house';
const house = () => adminDb.collection('households').doc(HOUSE);
const creds = () => house().collection('home-automation').doc('credentials');
const data = { url: 'https://ha.example.test', accessToken: 'x'.repeat(40) };
const audits = async () => (await house().collection('auditLogs').get()).docs.map((d) => d.data());

const refused = (promise: Promise<unknown>, pattern: RegExp) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof HomeAssistantError);
  assert.match(error.userMessage, pattern);
  return true;
});

beforeEach(async () => {
  await adminDb.recursiveDelete(house());
  await house().set({ name: 'HA Store' });
  await house().collection('members').doc('owner').set({ uid: 'owner', role: 'owner', status: 'active', displayName: 'Olive' });
  await house().collection('members').doc('member').set({ uid: 'member', role: 'member', status: 'active' });
});

// HH-01: tokens are only stored encrypted, so every test runs with a key unless it removes it.
const KEY_ENV = ['HOMEHUB_HA_TOKEN_KEY', 'HOMEHUB_HA_TOKEN_KEY_CURRENT', 'HOMEHUB_HA_TOKEN_KEY_T1', 'HOMEHUB_HA_TOKEN_KEY_T2'] as const;
const savedEnv = Object.fromEntries(KEY_ENV.map((name) => [name, process.env[name]]));
const b64 = (fill: number) => Buffer.alloc(32, fill).toString('base64');
const setKeyEnv = (env: Partial<Record<(typeof KEY_ENV)[number], string>>) => {
  for (const name of KEY_ENV) delete process.env[name];
  Object.assign(process.env, env);
};

beforeEach(() => setKeyEnv({ HOMEHUB_HA_TOKEN_KEY_CURRENT: 'T1', HOMEHUB_HA_TOKEN_KEY_T1: b64(3) }));

afterEach(() => {
  for (const name of KEY_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

after(() => adminDb.recursiveDelete(house()));

describe('Home Assistant credential storage', () => {
  test('an automation manager stores credentials', async () => {
    await persistCredentials(HOUSE, 'owner', data);
    assert.equal((await creds().get()).data()?.url, data.url);
  });

  test('a household being deleted, or gone, never gets credentials back', async () => {
    await house().update({ deletingAt: new Date() });
    await refused(persistCredentials(HOUSE, 'owner', data), /no longer available/);
    await adminDb.recursiveDelete(house());
    await refused(persistCredentials(HOUSE, 'owner', data), /no longer available/);
    assert.equal((await creds().get()).exists, false);
  });

  test('a caller who lost the permission or left is refused', async () => {
    await refused(persistCredentials(HOUSE, 'member', data), /no longer have permission/);
    await house().collection('members').doc('owner').update({ status: 'deleting' });
    await refused(persistCredentials(HOUSE, 'owner', data), /no longer have permission/);
    await refused(persistCredentials(HOUSE, 'stranger', data), /no longer have permission/);
    assert.equal((await creds().get()).exists, false);
  });

  test('AU-6, AU-12: connecting sets only a connected flag on the household and logs who did it, never the token', async () => {
    await persistCredentials(HOUSE, 'owner', data);
    assert.deepEqual((await house().get()).get('homeAssistant'), { connected: true }, 'no host: guests can read the household');
    const [entry] = await audits();
    assert.equal(entry.action, 'automation.connected');
    assert.equal(entry.actorUid, 'owner');
    assert.equal(entry.actorName, 'Olive');
    assert.equal(entry.actorEmail, null);
    assert.ok(!JSON.stringify(entry).includes(data.accessToken));
    assert.ok(!JSON.stringify((await house().get()).data()).includes(data.accessToken));
  });

  test('AU-12, HH-01: the token is stored only encrypted under the current key id, and read back', async () => {
    await persistCredentials(HOUSE, 'owner', data);
    const stored = (await creds().get()).data()!;
    assert.equal(stored.accessToken, undefined);
    assert.match(stored.accessTokenEnc, /^v2:T1:/);
    assert.ok(!JSON.stringify(stored).includes(data.accessToken));
    assert.equal((await readCredentials(HOUSE))?.token, data.accessToken);
    // Without the key the encrypted token can't be used, and says so; the address is still known.
    setKeyEnv({});
    await refused(readCredentials(HOUSE), /can no longer be read/);
    assert.equal(await readConnectedUrl(HOUSE), data.url);
  });

  test('HH-01: with no usable key nothing is saved: never a plain token, no flag, no log', async () => {
    for (const env of [{}, { HOMEHUB_HA_TOKEN_KEY_CURRENT: 'T1' }, { HOMEHUB_HA_TOKEN_KEY_CURRENT: 'T1', HOMEHUB_HA_TOKEN_KEY_T1: 'c2hvcnQ=' }, { HOMEHUB_HA_TOKEN_KEY: b64(3) }]) {
      setKeyEnv(env);
      await refused(persistCredentials(HOUSE, 'owner', data), /encryption key isn't set up/);
    }
    assert.equal((await creds().get()).exists, false);
    assert.equal((await house().get()).get('homeAssistant'), undefined);
    assert.deepEqual(await audits(), []);
  });

  test('HH-01: a token copied into another household cannot be read there', async () => {
    await persistCredentials(HOUSE, 'owner', data);
    const OTHER = 'ha-store-other';
    const other = adminDb.collection('households').doc(OTHER);
    await other.collection('home-automation').doc('credentials').set((await creds().get()).data()!);
    try {
      await refused(readCredentials(OTHER), /can no longer be read/);
    } finally {
      await adminDb.recursiveDelete(other);
    }
  });

  test('HH-01: rotation: a token under the old key id is read and re-encrypted under the new one', async () => {
    await persistCredentials(HOUSE, 'owner', data);
    setKeyEnv({ HOMEHUB_HA_TOKEN_KEY_CURRENT: 'T2', HOMEHUB_HA_TOKEN_KEY_T2: b64(4), HOMEHUB_HA_TOKEN_KEY_T1: b64(3) });
    assert.equal((await readCredentials(HOUSE))?.token, data.accessToken);
    assert.match((await creds().get()).get('accessTokenEnc'), /^v2:T2:/);
    // Once nothing uses T1 it can be removed.
    setKeyEnv({ HOMEHUB_HA_TOKEN_KEY_CURRENT: 'T2', HOMEHUB_HA_TOKEN_KEY_T2: b64(4) });
    assert.equal((await readCredentials(HOUSE))?.token, data.accessToken);
  });

  test('HH-01 migration script: counts only on a dry run, re-encrypts on apply, and a re-run changes nothing', async () => {
    await creds().set({ url: data.url, accessToken: data.accessToken });
    const keyring = readTokenKeyring(process.env);
    const deleteField = () => FieldValue.delete();
    const dry = await migrateHaTokens(adminDb, keyring, { deleteField });
    assert.ok(dry.plain >= 1);
    assert.equal(dry.upgraded, 0);
    assert.equal((await creds().get()).get('accessToken'), data.accessToken, 'a dry run writes nothing');
    const applied = await migrateHaTokens(adminDb, keyring, { apply: true, deleteField });
    assert.ok(applied.upgraded >= 1);
    const stored = (await creds().get()).data()!;
    assert.equal(stored.accessToken, undefined);
    assert.match(stored.accessTokenEnc, /^v2:T1:/);
    assert.equal((await readCredentials(HOUSE))?.token, data.accessToken, 'still usable');
    const again = await migrateHaTokens(adminDb, keyring, { apply: true, deleteField });
    assert.equal(again.upgraded, 0);
    assert.equal(again.plain, 0);
    await assert.rejects(migrateHaTokens(adminDb, readTokenKeyring({}), { apply: true, deleteField }), /No current key/);
  });

  test('AU-6: the flag follows the credentials read in the same transaction', async () => {
    await creds().set({ url: data.url, accessToken: data.accessToken });
    assert.equal(await syncConnectedFlag(HOUSE), true, 'a connection from before the flag gets it');
    assert.deepEqual((await house().get()).get('homeAssistant'), { connected: true });
    assert.equal(await syncConnectedFlag(HOUSE), false, 'nothing to change');
    // A disconnect that landed after a status request read the old address: the sync
    // decides from the credentials it reads itself, so the flag is cleared, not kept.
    await creds().delete();
    assert.equal(await syncConnectedFlag(HOUSE), true);
    assert.equal((await house().get()).get('homeAssistant'), undefined);
    assert.equal(await syncConnectedFlag(HOUSE), false, 'never set again without credentials');
    assert.equal((await house().get()).get('homeAssistant'), undefined);
  });

  test('AU-6: a sync racing a disconnect ends with no flag, whichever commits first', async () => {
    await persistCredentials(HOUSE, 'owner', data);
    await Promise.all([deleteCredentials(HOUSE, 'owner'), syncConnectedFlag(HOUSE), syncConnectedFlag(HOUSE)]);
    assert.equal((await creds().get()).exists, false);
    assert.equal((await house().get()).get('homeAssistant'), undefined);
  });

  test('HH-01 transition: a legacy plain token is read and re-encrypted at once; without a key it is refused', async () => {
    await creds().set({ url: data.url, accessToken: data.accessToken });
    setKeyEnv({});
    await refused(readCredentials(HOUSE), /can no longer be read/);
    assert.equal((await creds().get()).get('accessToken'), data.accessToken, 'left as it was');
    setKeyEnv({ HOMEHUB_HA_TOKEN_KEY_CURRENT: 'T1', HOMEHUB_HA_TOKEN_KEY_T1: b64(3) });
    assert.equal((await readCredentials(HOUSE))?.token, data.accessToken);
    const stored = (await creds().get()).data()!;
    assert.equal(stored.accessToken, undefined, 'the plain copy is gone');
    assert.match(stored.accessTokenEnc, /^v2:T1:/);
  });

  test('AU-9: replacing needs the same address still connected, and is logged', async () => {
    await refused(persistCredentials(HOUSE, 'owner', data, { mode: 'replace' }), /disconnected or changed/);
    await persistCredentials(HOUSE, 'owner', data);
    await persistCredentials(HOUSE, 'owner', { url: data.url, accessToken: 'y'.repeat(40) }, { mode: 'replace' });
    assert.equal((await readCredentials(HOUSE))?.token, 'y'.repeat(40));
    await refused(persistCredentials(HOUSE, 'owner', { url: 'https://other.example.test', accessToken: 'z'.repeat(40) }, { mode: 'replace' }), /disconnected or changed/);
    assert.ok((await audits()).some((entry) => entry.action === 'automation.token_replaced'));
  });

  test('disconnecting deletes the credentials, clears the flag and logs it; members cannot', async () => {
    await persistCredentials(HOUSE, 'owner', data);
    await refused(deleteCredentials(HOUSE, 'member'), /no longer have permission/);
    await deleteCredentials(HOUSE, 'owner');
    assert.equal((await creds().get()).exists, false);
    assert.equal((await house().get()).get('homeAssistant'), undefined);
    assert.ok((await audits()).some((entry) => entry.action === 'automation.disconnected'));
  });
});

describe('Home Assistant settings storage', () => {
  test('managers change one setting at a time; members cannot; the privacy choice is logged', async () => {
    await refused(changeConfig(HOUSE, 'member', { kind: 'favorite', entityId: 'light.k', pinned: true }), /no longer have permission/);
    assert.deepEqual(await changeConfig(HOUSE, 'owner', { kind: 'favorite', entityId: 'light.k', pinned: true }), { favorites: ['light.k'], rooms: {}, showSensitiveToMembers: false, alerts: [] });
    await changeConfig(HOUSE, 'owner', { kind: 'showSensitiveToMembers', show: true });
    await changeConfig(HOUSE, 'owner', { kind: 'room', entityId: 'light.k', roomId: 'kitchen' });
    await changeConfig(HOUSE, 'owner', { kind: 'alertAdd', rule: { id: 'g', entityId: 'cover.garage', minutes: 5, from: null, to: null } });
    assert.deepEqual(await readConfig(HOUSE), { favorites: ['light.k'], rooms: { 'light.k': 'kitchen' }, showSensitiveToMembers: true, alerts: [{ id: 'g', entityId: 'cover.garage', minutes: 5, from: null, to: null }] });
    assert.equal((await audits()).filter((e) => e.action === 'automation.settings_changed').length, 2, 'privacy and the new alert are logged');
    const entry = (await audits()).find((e) => e.action === 'automation.settings_changed');
    assert.equal(entry?.details.showSensitiveToMembers, true);
  });

  test('a favourite change never touches the privacy choice another manager made', async () => {
    await changeConfig(HOUSE, 'owner', { kind: 'showSensitiveToMembers', show: true });
    await changeConfig(HOUSE, 'owner', { kind: 'showSensitiveToMembers', show: false });
    // An older page pins a favourite: only the favourite changes.
    await changeConfig(HOUSE, 'owner', { kind: 'favorite', entityId: 'light.k', pinned: true });
    assert.equal((await readConfig(HOUSE)).showSensitiveToMembers, false);
    await changeConfig(HOUSE, 'owner', { kind: 'favorite', entityId: 'light.k', pinned: false });
    assert.deepEqual(await readConfig(HOUSE), { favorites: [], rooms: {}, showSensitiveToMembers: false, alerts: [] });
  });

  test('concurrent changes from two pages both survive', async () => {
    await Promise.all([
      changeConfig(HOUSE, 'owner', { kind: 'favorite', entityId: 'light.a', pinned: true }),
      changeConfig(HOUSE, 'owner', { kind: 'favorite', entityId: 'light.b', pinned: true }),
      changeConfig(HOUSE, 'owner', { kind: 'showSensitiveToMembers', show: true }),
    ]);
    const config = await readConfig(HOUSE);
    assert.deepEqual([...config.favorites].sort(), ['light.a', 'light.b']);
    assert.equal(config.showSensitiveToMembers, true);
  });

  test('a malformed change is refused and nothing is written', async () => {
    await refused(changeConfig(HOUSE, 'owner', { kind: 'favorite', entityId: 'not an id', pinned: true }), /not a Home Assistant device/);
    await refused(changeConfig(HOUSE, 'owner', { kind: 'favorites', favorites: [] }), /could not be read/);
    await refused(changeConfig(HOUSE, 'owner', { kind: 'showSensitiveToMembers', show: 'yes' }), /privacy choice/);
    assert.equal((await house().collection('home-automation').doc('config').get()).exists, false);
  });

  test('no settings stored reads as privacy on', async () => {
    assert.equal((await readConfig(HOUSE)).showSensitiveToMembers, false);
  });
});
