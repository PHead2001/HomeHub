import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  HomeAssistantError,
  callHomeAssistantService,
  fetchHomeAssistantSnapshot,
  fetchHomeAssistantStates,
  isPublicAddress,
  normalizeHomeAssistantUrl,
  pinnedFetch,
  publicOnlyLookup,
  toResponse,
  type Resolver,
  fetchHomeAssistantEntity,
} from '../../src/lib/server/home-assistant';
import { SCENE_NOT_SAFE, SCENE_UNCONFIRMED, confirmSceneSafeNow } from '../../src/lib/server/home-assistant-snapshot';
import { controlEntityAs } from '../../src/lib/server/home-assistant-control';
import { MAX_SCENE_MEMBERS } from '../../src/lib/server/home-assistant';

const publicResolver: Resolver = async () => ['93.184.216.34'];
const resolverFor = (addresses: string[]): Resolver => async () => addresses;

const rejectsWith = (promise: Promise<unknown>, pattern: RegExp) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof HomeAssistantError, String(error));
  assert.match(error.userMessage, pattern);
  return true;
});

describe('Home Assistant address safety', () => {
  test('only public addresses are allowed', () => {
    for (const address of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '172.20.1.1', '192.168.1.10', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:192.168.1.1']) {
      assert.equal(isPublicAddress(address), false, address);
    }
    for (const address of ['93.184.216.34', '8.8.8.8', '2606:4700::1111']) {
      assert.equal(isPublicAddress(address), true, address);
    }
  });

  test('IPv6 forms that embed a private IPv4 address are refused in any notation', async () => {
    for (const address of [
      '::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:7f00:1', '::ffff:127.0.0.1', // IPv4-mapped
      '::7f00:1', '::127.0.0.1', '::', // IPv4-compatible and unspecified
      '64:ff9b::a9fe:a9fe', '64:ff9b::10.0.0.1', // NAT64
      '2002:7f00:1::', '2002:c0a8:101::1', // 6to4
      '2001:0:4136:e378::1', // Teredo
      'fe80::1%eth0', 'ff02::1',
    ]) {
      assert.equal(isPublicAddress(address), false, address);
    }
    for (const address of ['::ffff:5db8:d822', '64:ff9b::808:808', '2002:808:808::1']) {
      assert.equal(isPublicAddress(address), true, address);
    }
    // The URL parser canonicalizes the dotted tail to hex; both forms are refused.
    await rejectsWith(normalizeHomeAssistantUrl('https://[::ffff:127.0.0.1]', publicResolver), /private network/);
    await rejectsWith(normalizeHomeAssistantUrl('https://[::ffff:169.254.169.254]', publicResolver), /private network/);
  });

  test('http, local names, credentials in the URL and private DNS answers are refused', async () => {
    await rejectsWith(normalizeHomeAssistantUrl('http://example.com', publicResolver), /https/);
    await rejectsWith(normalizeHomeAssistantUrl('https://homeassistant.local:8123', publicResolver), /inside your home/);
    await rejectsWith(normalizeHomeAssistantUrl('https://user:pass@example.com', publicResolver), /username and password/);
    await rejectsWith(normalizeHomeAssistantUrl('https://169.254.169.254', publicResolver), /private network/);
    await rejectsWith(normalizeHomeAssistantUrl('https://rebind.example', resolverFor(['93.184.216.34', '10.0.0.1'])), /private network/);
    await rejectsWith(normalizeHomeAssistantUrl('not a url', publicResolver), /starting with https/);
  });

  test('a public https address is normalized without query, hash or trailing slash', async () => {
    assert.equal(await normalizeHomeAssistantUrl(' https://Home.Example.com:8443/?x=1#y ', publicResolver), 'https://home.example.com:8443');
  });

  test('AU-5: a pasted dashboard address keeps only its origin', async () => {
    assert.equal(await normalizeHomeAssistantUrl('https://abc.ui.nabu.casa/lovelace/0', publicResolver), 'https://abc.ui.nabu.casa');
    assert.equal(await normalizeHomeAssistantUrl('https://ha.example.com:8123/config/dashboard?edit=1', publicResolver), 'https://ha.example.com:8123');
  });
});

describe('Home Assistant state fetch', () => {
  const response = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  test('returns trimmed summaries and never forwards unexpected attributes', async () => {
    let requested = '';
    const fetchImpl = (async (url: string, init: RequestInit) => {
      requested = url;
      assert.equal(init.redirect, 'manual');
      assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer token-1234567890abcdefghij');
      return response(200, [
        { entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen', secret_url: 'http://internal' } },
        { entity_id: 'sensor.temp', state: 21.5, attributes: { unit_of_measurement: '°C' } },
        { nonsense: true },
      ]);
    }) as unknown as typeof fetch;
    const entities = await fetchHomeAssistantStates('https://home.example.com', 'token-1234567890abcdefghij', { fetchImpl, resolve: publicResolver });
    assert.equal(requested, 'https://home.example.com/api/states');
    assert.deepEqual(entities, [
      { entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen', unit_of_measurement: undefined, device_class: undefined } },
      { entity_id: 'sensor.temp', state: '21.5', attributes: { friendly_name: undefined, unit_of_measurement: '°C', device_class: undefined } },
    ]);
  });

  test('stored legacy URLs are re-validated before any request', async () => {
    let called = false;
    const fetchImpl = (async () => { called = true; return response(200, []); }) as unknown as typeof fetch;
    await rejectsWith(fetchHomeAssistantStates('http://homeassistant.local:8123', 't'.repeat(30), { fetchImpl, resolve: publicResolver }), /https/);
    assert.equal(called, false);
  });

  test('redirects, rejected tokens and non-Home-Assistant answers get clear messages', async () => {
    const answer = (status: number, body: unknown) => (async () => response(status, body)) as unknown as typeof fetch;
    const opts = (fetchImpl: typeof fetch) => ({ fetchImpl, resolve: publicResolver });
    await rejectsWith(fetchHomeAssistantStates('https://h.example.com', 't'.repeat(30), opts(answer(302, {}))), /redirected/);
    await rejectsWith(fetchHomeAssistantStates('https://h.example.com', 't'.repeat(30), opts(answer(401, {}))), /rejected the access token/);
    await rejectsWith(fetchHomeAssistantStates('https://h.example.com', 't'.repeat(30), opts(answer(200, { ok: true }))), /did not respond like Home Assistant/);
    await rejectsWith(fetchHomeAssistantStates('https://h.example.com', 't'.repeat(30), opts(answer(404, {}))), /isn't a Home Assistant server. Use the base address/);
    const failing = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    await rejectsWith(fetchHomeAssistantStates('https://h.example.com', 't'.repeat(30), opts(failing)), /did not answer/);
  });
});

describe('AU-3, AU-2: the snapshot', () => {
  const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  test('keeps the change time and a thermostat reading, and says when the list was cut off', async () => {
    const many = Array.from({ length: 1005 }, (_, i) => ({ entity_id: `sensor.s${i}`, state: '1', attributes: {} }));
    many[1] = { entity_id: 'scene.movie', state: 'scening', attributes: { entity_id: ['light.a', 'lock.front'] } } as never;
    many[2] = { entity_id: 'scene.garbled', state: 'scening', attributes: { entity_id: ['light.a', 7] } } as never;
    many[0] = { entity_id: 'climate.home', state: 'heat', attributes: { current_temperature: 21.5, hvac_modes: ['heat'] }, last_changed: '2026-11-27T10:00:00+00:00' } as never;
    const fetchImpl = (async () => response(many)) as unknown as typeof fetch;
    const snapshot = await fetchHomeAssistantSnapshot('https://h.example.com', 't'.repeat(30), { fetchImpl, resolve: publicResolver });
    assert.equal(snapshot.total, 1005);
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.entities.length, 1000);
    assert.deepEqual(snapshot.entities[1].attributes.entity_id, ['light.a', 'lock.front'], 'a scene keeps its members so unsafe scenes can be refused');
    assert.equal(snapshot.entities[2].attributes.entity_id, undefined, 'a member list with anything but ids is not kept (phase 6, HH-02)');
    assert.deepEqual(snapshot.entities[0], {
      entity_id: 'climate.home', state: 'heat', last_changed: '2026-11-27T10:00:00+00:00',
      attributes: { friendly_name: undefined, unit_of_measurement: undefined, device_class: undefined, current_temperature: 21.5 },
    });
  });
});

describe('AU-14: service calls', () => {
  test('posts the fixed service for one safe entity through the same safe transport', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response('[]', { status: 200 }); }) as unknown as typeof fetch;
    await callHomeAssistantService('https://h.example.com/lovelace/0', 't'.repeat(30), { domain: 'light', service: 'turn_on', entityId: 'light.kitchen' }, { fetchImpl, resolve: publicResolver });
    assert.equal(seen!.url, 'https://h.example.com/api/services/light/turn_on');
    assert.equal(seen!.init.method, 'POST');
    assert.equal(seen!.init.redirect, 'manual');
    assert.equal(seen!.init.body, JSON.stringify({ entity_id: 'light.kitchen' }));
  });

  test('AU3-6: a light\'s brightness and colour temperature and a fan\'s speed go as service data; nothing else ever does', async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return new Response('[]', { status: 200 }); }) as unknown as typeof fetch;
    await callHomeAssistantService('https://h.example.com', 't'.repeat(30), { domain: 'light', service: 'turn_on', entityId: 'light.k', data: { brightness_pct: 40, color_temp_kelvin: 3000 } }, { fetchImpl, resolve: publicResolver });
    await callHomeAssistantService('https://h.example.com', 't'.repeat(30), { domain: 'fan', service: 'turn_on', entityId: 'fan.k', data: { percentage: 50 } }, { fetchImpl, resolve: publicResolver });
    assert.deepEqual(bodies, [{ entity_id: 'light.k', brightness_pct: 40, color_temp_kelvin: 3000 }, { entity_id: 'fan.k', percentage: 50 }]);
    for (const call of [
      { domain: 'light', service: 'turn_off', entityId: 'light.k', data: { brightness_pct: 40 } },
      { domain: 'light', service: 'turn_on', entityId: 'light.k', data: { percentage: 40 } },
      { domain: 'fan', service: 'turn_on', entityId: 'fan.k', data: { brightness_pct: 40 } },
      { domain: 'scene', service: 'turn_on', entityId: 'scene.k', data: { brightness_pct: 40 } },
      { domain: 'light', service: 'turn_on', entityId: 'light.k', data: { brightness_pct: 400 } },
      { domain: 'light', service: 'turn_on', entityId: 'light.k', data: { entity_id: 'lock.front' } },
      { domain: 'light', service: 'turn_on', entityId: 'light.k', data: {} },
      { domain: 'light', service: 'turn_on', entityId: 'light.k', data: ['x'] },
    ]) {
      await rejectsWith(callHomeAssistantService('https://h.example.com', 't'.repeat(30), call as never, { fetchImpl, resolve: publicResolver }), /only switch lights, fans and scenes/);
    }
    assert.equal(bodies.length, 2);
  });

  test('AU3-6: the state read keeps what a light or fan control needs, only for lights and fans', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify([
      { entity_id: 'light.k', state: 'on', attributes: { brightness: 128, supported_color_modes: ['color_temp'], color_temp_kelvin: 3000, min_color_temp_kelvin: 2700, max_color_temp_kelvin: 6500, rgb_color: [1, 2, 3] } },
      { entity_id: 'fan.k', state: 'on', attributes: { percentage: 50, percentage_step: 25, supported_features: 1, preset_mode: 'x' } },
      { entity_id: 'sensor.k', state: '1', attributes: { brightness: 9, percentage: 9 } },
    ]), { status: 200 })) as unknown as typeof fetch;
    const snapshot = await fetchHomeAssistantSnapshot('https://h.example.com', 't'.repeat(30), { fetchImpl, resolve: publicResolver });
    const [light, fan, sensor] = snapshot.entities;
    assert.deepEqual([light.attributes.brightness, light.attributes.supported_color_modes, light.attributes.color_temp_kelvin, light.attributes.min_color_temp_kelvin, light.attributes.max_color_temp_kelvin], [128, ['color_temp'], 3000, 2700, 6500]);
    assert.equal((light.attributes as Record<string, unknown>).rgb_color, undefined);
    assert.deepEqual([fan.attributes.percentage, fan.attributes.percentage_step, fan.attributes.supported_features], [50, 25, 1]);
    assert.equal((fan.attributes as Record<string, unknown>).preset_mode, undefined);
    assert.equal(sensor.attributes.brightness, undefined);
    assert.equal(sensor.attributes.percentage, undefined);
  });

  test('refuses anything but lights, fans and scenes before any request', async () => {
    let called = false;
    const fetchImpl = (async () => { called = true; return new Response('[]'); }) as unknown as typeof fetch;
    for (const call of [
      { domain: 'lock', service: 'turn_off', entityId: 'lock.front' },
      { domain: 'light', service: 'turn_on', entityId: 'lock.front' },
      { domain: 'light', service: 'toggle', entityId: 'light.k' },
      { domain: 'homeassistant', service: 'turn_on', entityId: 'light.k' },
    ]) {
      await rejectsWith(callHomeAssistantService('https://h.example.com', 't'.repeat(30), call as never, { fetchImpl, resolve: publicResolver }), /only switch lights, fans and scenes/);
    }
    assert.equal(called, false);
  });

  test('a rejected token or a missing service says so', async () => {
    const answer = (status: number) => (async () => new Response('{}', { status })) as unknown as typeof fetch;
    const call = { domain: 'fan', service: 'turn_off', entityId: 'fan.bed' } as const;
    await rejectsWith(callHomeAssistantService('https://h.example.com', 't'.repeat(30), call, { fetchImpl: answer(401), resolve: publicResolver }), /rejected the access token/);
    await rejectsWith(callHomeAssistantService('https://h.example.com', 't'.repeat(30), call, { fetchImpl: answer(500), resolve: publicResolver }), /error \(500\)/);
  });
});

describe('connect-time address pinning (DNS rebinding, CodeQL js/request-forgery)', () => {
  const lookupOnce = (resolve: Resolver, all = false) => new Promise<{ error: NodeJS.ErrnoException | null; address: unknown }>((done) => {
    publicOnlyLookup(resolve)('ha.example.com', { all }, (error, address) => done({ error, address }));
  });

  test('the socket lookup refuses private, mixed and empty answers', async () => {
    for (const answer of [['10.0.0.1'], ['93.184.216.34', '169.254.169.254'], ['::1'], []]) {
      const { error } = await lookupOnce(resolverFor(answer));
      assert.equal(error?.code, 'EHOMEHUBPRIVATE', `expected refusal for ${JSON.stringify(answer)}`);
    }
  });

  test('the socket lookup passes public addresses through, single and all', async () => {
    const single = await lookupOnce(resolverFor(['93.184.216.34']));
    assert.equal(single.error, null);
    assert.equal(single.address, '93.184.216.34');
    const all = await lookupOnce(resolverFor(['93.184.216.34', '2606:4700::1111']), true);
    assert.equal(all.error, null);
    assert.deepEqual(all.address, [{ address: '93.184.216.34', family: 4 }, { address: '2606:4700::1111', family: 6 }]);
  });

  test('a rebinding answer at connect time is refused before any request is sent', async () => {
    // First lookup (validation in normalizeHomeAssistantUrl) sees a public address;
    // the second (the socket's own lookup) is rebound to the metadata server.
    let calls = 0;
    const rebinding: Resolver = async () => (calls++ === 0 ? ['93.184.216.34'] : ['169.254.169.254']);
    await rejectsWith(fetchHomeAssistantStates('https://rebind.example.com', 't'.repeat(30), { resolve: rebinding }), /private network/);
    assert.equal(calls, 2, 'the socket resolved the host itself instead of trusting the first answer');
  });

  test('pinnedFetch only speaks https', async () => {
    await assert.rejects(pinnedFetch(publicResolver)('http://ha.example.com/api/states'), (error: unknown) => error instanceof HomeAssistantError);
  });
});

describe('pinned response building (hostile status codes)', () => {
  const body = [Buffer.from('ignored body')];

  test('null-body statuses never throw, even when the server sends a body (205 Reset Content)', async () => {
    for (const status of [204, 205, 304]) {
      const response = toResponse(status, body);
      assert.equal(response.status, status);
      assert.equal(await response.text(), '');
    }
  });

  test('ordinary statuses keep their body', async () => {
    const response = toResponse(200, [Buffer.from('[]')]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
    assert.equal(toResponse(undefined, []).status, 502);
  });

  test('statuses Response cannot represent throw, so the listener rejects instead of crashing', () => {
    for (const status of [600, 999, 0]) assert.throws(() => toResponse(status, body));
  });
});

describe('scene commands are checked against Home Assistant now (audit 3 HH-02)', () => {
  const credentials = { url: 'https://h.example.com', token: 't'.repeat(30) };
  const scene = (members: unknown) => ({ entity_id: 'scene.evening', state: 'scening', attributes: { entity_id: members } });

  test('reads the one entity, uncached, through the same safe transport', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify(scene(['light.lamp'])), { status: 200 });
    }) as unknown as typeof fetch;
    const entity = await fetchHomeAssistantEntity(credentials.url, credentials.token, 'scene.evening', { fetchImpl, resolve: publicResolver });
    assert.equal(seen!.url, 'https://h.example.com/api/states/scene.evening');
    assert.equal(seen!.init.method, 'GET');
    assert.equal(seen!.init.cache, 'no-store');
    assert.deepEqual(entity?.attributes.entity_id, ['light.lamp']);
  });

  test('a missing entity is null; an odd id is refused before any request', async () => {
    const missing = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
    assert.equal(await fetchHomeAssistantEntity(credentials.url, credentials.token, 'scene.gone', { fetchImpl: missing, resolve: publicResolver }), null);
    let called = false;
    const fetchImpl = (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch;
    await rejectsWith(fetchHomeAssistantEntity(credentials.url, credentials.token, 'scene.x/../../api/config', { fetchImpl, resolve: publicResolver }), /not a Home Assistant entity/);
    assert.equal(called, false);
  });

  test('a scene of lights and fans runs', async () => {
    await confirmSceneSafeNow(credentials, 'scene.evening', async () => scene(['light.lamp', 'fan.ceiling']) as never);
  });

  test('a scene edited to add a lock is refused, whatever an earlier snapshot showed', async () => {
    // The cached snapshot would still list the old, lights-only scene; the check never uses it.
    await rejectsWith(confirmSceneSafeNow(credentials, 'scene.evening', async () => scene(['light.lamp', 'lock.front_door']) as never), new RegExp(SCENE_NOT_SAFE));
  });

  test('fails closed: no member list, an empty one, a missing scene or no answer is refused', async () => {
    await rejectsWith(confirmSceneSafeNow(credentials, 'scene.evening', async () => scene(undefined) as never), new RegExp(SCENE_NOT_SAFE));
    await rejectsWith(confirmSceneSafeNow(credentials, 'scene.evening', async () => scene([]) as never), new RegExp(SCENE_NOT_SAFE));
    await rejectsWith(confirmSceneSafeNow(credentials, 'scene.evening', async () => null), new RegExp(SCENE_NOT_SAFE));
    await rejectsWith(confirmSceneSafeNow(credentials, 'scene.evening', async () => { throw new Error('timeout'); }), /could not check this scene/);
    assert.ok(SCENE_UNCONFIRMED.includes('did not run it'));
  });

  // Phase 6 re-audit: a list past the cut-off once kept its first 200 members, hiding a lock.
  const lights = (n: number) => Array.from({ length: n }, (_, i) => `light.l${i}`);
  const controlWith = async (members: unknown) => {
    const calls: Array<{ url: string; method?: string }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method });
      return url.includes('/api/states/') ? new Response(JSON.stringify(scene(members)), { status: 200 }) : new Response('[]', { status: 200 });
    }) as unknown as typeof fetch;
    const run = controlEntityAs({ householdId: 'h', actorKey: 'a', channel: 'interactive', entityId: 'scene.evening', desired: 'on' }, {
      takeBudgets: async () => true,
      readCredentials: async () => credentials as never,
      transport: { fetchImpl, resolve: publicResolver },
    });
    return { run, calls };
  };
  const dispatches = (calls: Array<{ url: string }>) => calls.filter((call) => call.url.includes('/api/services/')).length;

  test('a scene with more members than HomeHub reads, a lock past the cut-off, is refused and nothing is sent', async () => {
    const entity = await fetchHomeAssistantEntity(credentials.url, credentials.token, 'scene.evening', {
      fetchImpl: (async () => new Response(JSON.stringify(scene([...lights(MAX_SCENE_MEMBERS), 'lock.front_door'])), { status: 200 })) as unknown as typeof fetch,
      resolve: publicResolver,
    });
    assert.equal(entity?.attributes.entity_id, undefined, 'the list is not kept, not cut');
    const { run, calls } = await controlWith([...lights(MAX_SCENE_MEMBERS), 'lock.front_door']);
    await rejectsWith(run, new RegExp(SCENE_NOT_SAFE));
    assert.equal(dispatches(calls), 0, 'no command reached Home Assistant');
  });

  test('a garbled member list is refused and nothing is sent', async () => {
    for (const members of [['light.lamp', 7], ['light.lamp', null], ['light.lamp', { id: 'lock.front' }], 'light.lamp']) {
      const { run, calls } = await controlWith(members);
      await rejectsWith(run, new RegExp(SCENE_NOT_SAFE));
      assert.equal(dispatches(calls), 0, JSON.stringify(members));
    }
  });

  test('a lights-only scene within the limit runs: one command', async () => {
    const { run, calls } = await controlWith(lights(MAX_SCENE_MEMBERS));
    await run;
    assert.equal(dispatches(calls), 1);
  });

  // Phase 6 re-audit HH-03: the permission is checked again after the slow steps, right before
  // the command is sent.
  test('a permission removed while the scene is being checked stops the command', async () => {
    let revoked = false;
    const calls: Array<{ url: string }> = [];
    const fetchImpl = (async (url: string) => {
      calls.push({ url });
      // The scene check is in flight when the permission is removed.
      if (url.includes('/api/states/')) revoked = true;
      return url.includes('/api/states/') ? new Response(JSON.stringify(scene(['light.lamp'])), { status: 200 }) : new Response('[]', { status: 200 });
    }) as unknown as typeof fetch;
    const recheck = async () => { if (revoked) throw new HomeAssistantError('forbidden'); };
    const deps = { takeBudgets: async () => true, readCredentials: async () => credentials as never, transport: { fetchImpl, resolve: publicResolver } };
    await rejectsWith(controlEntityAs({ householdId: 'h', actorKey: 'a', channel: 'interactive', entityId: 'scene.evening', desired: 'on', recheck }, deps), /forbidden/);
    assert.equal(dispatches(calls), 0, 'no command reached Home Assistant');
    // A light (no scene check) with the permission still held is sent once.
    revoked = false;
    await controlEntityAs({ householdId: 'h', actorKey: 'a', channel: 'interactive', entityId: 'light.lamp', desired: 'on', recheck }, deps);
    assert.equal(dispatches(calls), 1);
  });
});
