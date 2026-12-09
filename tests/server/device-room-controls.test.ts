import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import { controlFromTablet, readRoomControlsFromTablet, RoomControlRefusal, NOT_LISTED, type RoomCommandRequest } from '../../src/lib/server/device-automation';
import { controlFromTabletAction, readRoomControlsFromTabletAction } from '../../src/app/automation/device-actions';
import { controlHomeAssistantEntity } from '../../src/app/automation/actions';
import { controlTransport } from '../../src/lib/server/home-assistant-control';
import { forgetSnapshot, snapshotTransport } from '../../src/lib/server/home-assistant-snapshot';
import { persistCredentials } from '../../src/lib/server/home-assistant-store';
import type { FetchOptions } from '../../src/lib/server/home-assistant';
import { removeDevice } from '../../src/lib/server/device-management';
import { deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, type Tablet } from './device-actor-helpers';

// Room controls on a wall tablet (audit 3 AU3-6; owner decision OD-9e), with real ID tokens and a
// fake Home Assistant behind the address-pinned transport's test seams (`snapshotTransport`,
// `controlTransport`): what the tablet lists (its room, then favourites; never a lock, alarm,
// garage door, cover, camera or unsafe scene), the gate (section switch, the person's own
// automation.control at face level, removed tablets, queued and malformed requests), the shared
// control operation (the HH-09 interactive budget per person, HH-02's scene check right before the
// command, HH-03's re-check right before the command), opId replays (never sent twice), and
// parity with the Automation page's personal action (the same Home Assistant request).

const H = 'dev-room-controls';
const owner: Person = { uid: 'rc-owner', email: 'rc.owner@example.test', displayName: 'Olive', role: 'owner' };
const member: Person = { uid: 'rc-member', email: 'rc.member@example.test', displayName: 'Max', role: 'member' };
const switcher: Person = { uid: 'rc-switcher', email: 'rc.switcher@example.test', displayName: 'Sam', role: 'member', permissions: { 'automation.control': true } };
const child: Person = { uid: 'rc-child', email: 'rc.child@example.test', displayName: 'Cleo', role: 'child' };
const created = new Set<string>();
const time = clock(Date.parse('2026-12-08T15:00:00Z'));
let at: Date;
const tablets: Record<'kitchen' | 'off' | 'hall' | 'removed', Tablet> = {} as never;
let ownerToken: string;

type FakeEntity = { entity_id: string; state: string; attributes: Record<string, unknown> };
const initial = (): FakeEntity[] => [
  { entity_id: 'light.main', state: 'off', attributes: { friendly_name: 'Main', supported_color_modes: ['color_temp'], min_color_temp_kelvin: 2700, max_color_temp_kelvin: 6500 } },
  { entity_id: 'light.under', state: 'off', attributes: { friendly_name: 'Under-cabinet', supported_color_modes: ['onoff'] } },
  { entity_id: 'fan.ceiling', state: 'off', attributes: { friendly_name: 'Ceiling', supported_features: 1, percentage: 0, percentage_step: 25 } },
  { entity_id: 'scene.cooking', state: 'x', attributes: { friendly_name: 'Cooking', entity_id: ['light.main', 'light.under'] } },
  { entity_id: 'scene.leaving', state: 'x', attributes: { friendly_name: 'Leaving', entity_id: ['light.main', 'lock.front'] } },
  { entity_id: 'light.bedroom', state: 'off', attributes: { friendly_name: 'Bedroom', supported_color_modes: ['brightness'] } },
  { entity_id: 'light.hall', state: 'on', attributes: { friendly_name: 'Hall', supported_color_modes: ['brightness'], brightness: 255 } },
  { entity_id: 'lock.front', state: 'locked', attributes: { friendly_name: 'Front door' } },
  { entity_id: 'cover.garage', state: 'closed', attributes: { friendly_name: 'Garage door', device_class: 'garage' } },
  { entity_id: 'camera.porch', state: 'idle', attributes: { friendly_name: 'Porch' } },
  { entity_id: 'alarm_control_panel.home', state: 'armed_home', attributes: { friendly_name: 'Alarm' } },
  { entity_id: 'binary_sensor.back_door', state: 'on', attributes: { friendly_name: 'Back door', device_class: 'door' } },
];

let states = new Map<string, FakeEntity>();
let posts: Array<{ url: string; body: Record<string, unknown> }> = [];
let onEntityGet: ((entityId: string) => Promise<void>) | null = null;
let failPosts = 0;
/** A device that takes a while: the command is accepted but the state read still shows the old state. */
let lagging = false;

const fake: FetchOptions = {
  resolve: async () => ['93.184.216.34'],
  fetchImpl: (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (failPosts > 0) {
        failPosts -= 1;
        return new Response('{}', { status: 500 });
      }
      posts.push({ url: url.pathname, body });
      const entity = states.get(String(body.entity_id));
      if (entity && !lagging && !url.pathname.includes('/scene/')) entity.state = url.pathname.endsWith('/turn_on') ? 'on' : 'off';
      return new Response('[]', { status: 200 });
    }
    if (url.pathname === '/api/states') return new Response(JSON.stringify([...states.values()]), { status: 200 });
    const id = decodeURIComponent(url.pathname.replace('/api/states/', ''));
    if (onEntityGet) await onEntityGet(id);
    const entity = states.get(id);
    return entity ? new Response(JSON.stringify(entity), { status: 200 }) : new Response('{}', { status: 404 });
  }) as unknown as typeof fetch,
};

const opts = () => ({ clock: () => at, control: { transport: fake } });

const refused = async (promise: Promise<unknown>, code: string, message?: RegExp) => {
  await assert.rejects(promise, (error: unknown) => {
    if (error instanceof RoomControlRefusal) {
      assert.equal(error.code, code, error.userMessage);
      if (message) assert.match(error.userMessage, message);
      return true;
    }
    assert.ok(error instanceof DeviceActionError, `expected ${code}, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
};

const command = (t: Tablet, actor: Person, entityId: string, desired: 'on' | 'off', extra: Partial<RoomCommandRequest> = {}): RoomCommandRequest =>
  ({ idToken: t.idToken, householdId: H, actorUid: actor.uid, opId: opId(), entityId, desired, ...extra });

const budgetHits = async (key: string) => ((await adminDb.collection('rateBudgets').doc(key).get()).get('hits') as number[] | undefined)?.length ?? 0;
const setSection = (t: Tablet, on: boolean) => house(H).collection('devices').doc(t.deviceId).update({ 'sections.controls': on });

before(async () => {
  await seedHousehold(H, [owner, member, switcher, child], { timeZone: 'UTC' });
  await house(H).collection('rooms').doc('kitchen').set({ name: 'Kitchen' });
  await house(H).collection('rooms').doc('bedroom').set({ name: 'Bedroom' });
  tablets.kitchen = await pairTablet(H, owner, created, 'Kitchen tablet');
  tablets.off = await pairTablet(H, owner, created, 'Second kitchen tablet');
  tablets.hall = await pairTablet(H, owner, created, 'Hall tablet');
  tablets.removed = await pairTablet(H, owner, created, 'Removed tablet');
  await house(H).collection('devices').doc(tablets.hall.deviceId).update({ room: 'Hallway' });
  for (const t of [tablets.kitchen, tablets.hall, tablets.removed]) await setSection(t, true);
  ownerToken = await personToken(owner);
  await persistCredentials(H, owner.uid, { url: 'https://ha.example.com', accessToken: 'test-token-0123456789abcdef' });
  await house(H).collection('home-automation').doc('config').set({
    favorites: ['light.hall', 'lock.front', 'camera.porch'],
    rooms: { 'light.main': 'kitchen', 'light.under': 'kitchen', 'fan.ceiling': 'kitchen', 'scene.cooking': 'kitchen', 'scene.leaving': 'kitchen', 'lock.front': 'kitchen', 'cover.garage': 'kitchen', 'binary_sensor.back_door': 'kitchen', 'light.bedroom': 'bedroom' },
    showSensitiveToMembers: true,
    alerts: [],
  });
  snapshotTransport.options = fake;
  controlTransport.options = fake;
});

beforeEach(async () => {
  at = time.advance(61_000);
  states = new Map(initial().map((entity) => [entity.entity_id, entity]));
  posts = [];
  onEntityGet = null;
  failPosts = 0;
  lagging = false;
  forgetSnapshot(H);
  const budgets = await adminDb.collection('rateBudgets').listDocuments();
  await Promise.all(budgets.filter((ref) => ref.id.includes(H)).map((ref) => ref.delete()));
});

afterEach(async () => {
  await house(H).collection('members').doc(switcher.uid).set({ uid: switcher.uid, role: 'member', status: 'active', displayName: 'Sam', permissions: { 'automation.control': true } });
});

after(async () => {
  snapshotTransport.options = undefined;
  controlTransport.options = undefined;
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
});

describe('controls.read: what a room\'s tablet lists', () => {
  test('its room first (lights, fans, safe scenes), then favourites; never a lock, alarm, garage door, camera or unsafe scene', async () => {
    const view = await readRoomControlsFromTablet({ idToken: tablets.kitchen.idToken, householdId: H }, opts());
    assert.equal(view.connected, true);
    if (!view.connected) return;
    assert.deepEqual(view.room, { id: 'kitchen', name: 'Kitchen' });
    assert.deepEqual(view.controls.map((c) => [c.entityId, c.group]), [
      ['light.main', 'room'], ['light.under', 'room'], ['fan.ceiling', 'room'], ['scene.cooking', 'room'], ['light.hall', 'favorite'],
    ]);
    const text = JSON.stringify(view.controls);
    for (const restricted of ['lock.front', 'cover.garage', 'camera.porch', 'alarm_control_panel', 'scene.leaving']) assert.ok(!text.includes(restricted), restricted);
    assert.equal(view.controls.find((c) => c.entityId === 'light.under')?.light?.dimmable, false, 'an on/off bulb gets no slider');
    assert.deepEqual(view.controls.find((c) => c.entityId === 'light.main')?.light?.colorTemp, { min: 2700, max: 6500 });
    assert.deepEqual(view.controls.find((c) => c.entityId === 'fan.ceiling')?.fan, { speeds: true, step: 25 });
    // The house marks for the tablet's Home view: the open back door in the kitchen; no lock or cover garage mark leaks a sensitive id.
    assert.equal(view.house.kitchen?.open, 1);
    assert.ok(!JSON.stringify(view.house).includes('Front door'));
    // Nothing secret goes to the tablet.
    assert.ok(!JSON.stringify(view).includes('test-token'));
    // Every word of the view, split at anything a host name cannot hold, compared exactly: the address never appears.
    const words = JSON.stringify(view).split(/[^A-Za-z0-9.-]+/);
    assert.ok(!words.some((word) => word === 'ha.example.com' || word.endsWith('.ha.example.com')));
  });

  test('a tablet whose room matches no chore room lists the favourites only', async () => {
    const view = await readRoomControlsFromTablet({ idToken: tablets.hall.idToken, householdId: H }, opts());
    assert.ok(view.connected);
    if (!view.connected) return;
    assert.equal(view.room, null);
    assert.deepEqual(view.controls.map((c) => c.entityId), ['light.hall']);
  });

  test('only with the section on; never for a personal account, a removed tablet or a queued replay', async () => {
    await refused(readRoomControlsFromTablet({ idToken: tablets.off.idToken, householdId: H }, opts()), 'section_off');
    await refused(readRoomControlsFromTablet({ idToken: ownerToken, householdId: H }, opts()), 'not_a_device');
    await refused(readRoomControlsFromTablet({ idToken: tablets.kitchen.idToken, householdId: H, queued: { createdAt: at.toISOString(), generation: 1 } }, opts()), 'invalid_input');
    await refused(readRoomControlsFromTablet({ idToken: tablets.kitchen.idToken, householdId: 'another-house' }, opts()), 'wrong_household');
  });

  test('Home Assistant failing is a problem to show, never a crash; no credentials is "not connected"', async () => {
    const saved = snapshotTransport.options;
    snapshotTransport.options = { resolve: fake.resolve, fetchImpl: (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch };
    try {
      const view = await readRoomControlsFromTablet({ idToken: tablets.kitchen.idToken, householdId: H }, opts());
      assert.ok(view.connected && view.problem && /rejected the access token/.test(view.problem));
    } finally {
      snapshotTransport.options = saved;
      forgetSnapshot(H);
    }
    await house(H).collection('home-automation').doc('credentials').delete();
    try {
      assert.deepEqual(await readRoomControlsFromTablet({ idToken: tablets.kitchen.idToken, householdId: H }, opts()), { connected: false });
    } finally {
      await persistCredentials(H, owner.uid, { url: 'https://ha.example.com', accessToken: 'test-token-0123456789abcdef' });
    }
  });

  test('the server action answers with data, and with a code for a refusal', async () => {
    const ok = await readRoomControlsFromTabletAction({ idToken: tablets.kitchen.idToken, householdId: H });
    assert.equal(ok.ok, true);
    const off = await readRoomControlsFromTabletAction({ idToken: tablets.off.idToken, householdId: H });
    assert.deepEqual(off, { ok: false, code: 'section_off' });
  });
});

describe('controls.switch and controls.scene: one command for the person chosen', () => {
  test('at face level with the person\'s own automation.control: the light goes on with its brightness, recorded in the op ledger', async () => {
    const op = opId();
    const result = await controlFromTablet(command(tablets.kitchen, switcher, 'light.main', 'on', { opId: op, settings: { brightnessPct: 40, colorTempKelvin: 3000 } }), opts());
    assert.equal(result.level, 'face');
    assert.equal(result.entityId, 'light.main');
    assert.equal(result.desired, 'on');
    assert.deepEqual(posts, [{ url: '/api/services/light/turn_on', body: { entity_id: 'light.main', brightness_pct: 40, color_temp_kelvin: 3000 } }]);
    const ledger = (await house(H).collection('devices').doc(tablets.kitchen.deviceId).collection('ops').doc(op).get()).data()!;
    assert.equal(ledger.capability, 'controls.switch');
    assert.equal(ledger.actorUid, switcher.uid);
    assert.equal(ledger.state, 'applied');
    // The person's interactive budget (HH-09), the same budget the Automation page charges.
    assert.equal(await budgetHits(`ha-control:interactive:actor:${H}:${switcher.uid}`), 1);
    assert.equal(await budgetHits(`ha-control:automated:actor:${H}:${switcher.uid}`), 0);
  });

  test('a retry with the same opId is answered from the ledger and never sent twice', async () => {
    const request = command(tablets.kitchen, switcher, 'light.under', 'on');
    await controlFromTablet(request, opts());
    at = time.advance(1_000);
    const again = await controlFromTablet(request, opts());
    assert.equal(again.replayed, true);
    assert.equal(posts.length, 1);
    // The same opId for another device or person is a conflict, not a second command.
    await refused(controlFromTablet({ ...request, actorUid: owner.uid }, opts()), 'conflict');
    assert.equal(posts.length, 1);
  });

  test('confirm reads are never the shared 15-second read: a light still changing is seen to finish (Codex review of #360)', async () => {
    const read = (extra: Record<string, unknown> = {}) => readRoomControlsFromTablet({ idToken: tablets.kitchen.idToken, householdId: H, ...extra }, opts());
    const under = async (view: Awaited<ReturnType<typeof read>>) => (view.connected ? view.controls.find((c) => c.entityId === 'light.under')?.on : undefined);
    lagging = true;
    await controlFromTablet(command(tablets.kitchen, switcher, 'light.under', 'on'), opts());
    assert.equal(await under(await read({ confirm: true })), false, 'the first confirm read catches the light still off');
    // The light finishes switching.
    lagging = false;
    states.get('light.under')!.state = 'on';
    assert.equal(await under(await read()), false, 'an ordinary read still gets the shared read (AU-10)');
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(await under(await read({ confirm: true })), true, 'a confirm read a second later asks Home Assistant again');
    await refused(read({ confirm: 'yes' }), 'invalid_input');
  });

  test('a fan\'s speed and a safe scene; the scene is checked with Home Assistant right before it runs', async () => {
    await controlFromTablet(command(tablets.kitchen, switcher, 'fan.ceiling', 'on', { settings: { percentage: 75 } }), opts());
    const checked: string[] = [];
    onEntityGet = async (id) => { checked.push(id); };
    await controlFromTablet(command(tablets.kitchen, switcher, 'scene.cooking', 'on'), opts());
    assert.deepEqual(checked, ['scene.cooking']);
    assert.deepEqual(posts.map((p) => p.url), ['/api/services/fan/turn_on', '/api/services/scene/turn_on']);
    assert.deepEqual(posts[0].body, { entity_id: 'fan.ceiling', percentage: 75 });
    const ledger = await house(H).collection('devices').doc(tablets.kitchen.deviceId).collection('ops').where('capability', '==', 'controls.scene').get();
    assert.equal(ledger.size, 1);
  });

  test('HH-02: a scene edited in Home Assistant to add a lock is refused even while the list still shows it safe', async () => {
    await readRoomControlsFromTablet({ idToken: tablets.kitchen.idToken, householdId: H }, opts());
    onEntityGet = async (id) => {
      if (id === 'scene.cooking') states.get('scene.cooking')!.attributes.entity_id = ['light.main', 'lock.front'];
    };
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'scene.cooking', 'on'), opts()), 'failed', /only runs scenes made of lights and fans/);
    assert.equal(posts.length, 0);
  });

  test('HH-03: the person\'s permission removed while the scene is checked stops the command', async () => {
    onEntityGet = async () => {
      await house(H).collection('members').doc(switcher.uid).update({ permissions: {} });
    };
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'scene.cooking', 'on'), opts()), 'forbidden');
    assert.equal(posts.length, 0);
  });

  test('HH-03: the tablet removed while the scene is checked stops the command', async () => {
    onEntityGet = async () => {
      await removeDevice(owner, { householdId: H, deviceId: tablets.removed.deviceId });
    };
    await refused(controlFromTablet(command(tablets.removed, switcher, 'scene.cooking', 'on'), opts()), 'device_revoked');
    assert.equal(posts.length, 0);
  });

  test('a person without automation.control is refused (a face is attribution, not identity); a child too', async () => {
    await refused(controlFromTablet(command(tablets.kitchen, member, 'light.main', 'on'), opts()), 'forbidden');
    await refused(controlFromTablet(command(tablets.kitchen, child, 'light.main', 'on'), opts()), 'forbidden');
    assert.equal(posts.length, 0);
  });

  test('only what this tablet lists, with settings the device supports', async () => {
    // A lock, a garage door, an alarm, a camera: refused before anything is read.
    for (const entityId of ['lock.front', 'cover.garage', 'alarm_control_panel.home', 'camera.porch', 'switch.heater', 'script.open']) {
      await refused(controlFromTablet(command(tablets.kitchen, switcher, entityId, 'on'), opts()), 'invalid_input');
    }
    // A scene that also unlocks the door, another room's light, brightness on an on/off bulb, colour outside the bulb's range.
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'scene.leaving', 'on'), opts()), 'invalid_input', new RegExp(NOT_LISTED.slice(0, 20)));
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.bedroom', 'on'), opts()), 'invalid_input');
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.under', 'on', { settings: { brightnessPct: 50 } }), opts()), 'invalid_input');
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.main', 'on', { settings: { colorTempKelvin: 2000 } }), opts()), 'invalid_input');
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.main', 'on', { settings: { rgb: [1, 2, 3] } as never }), opts()), 'invalid_input');
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.main', 'off', { settings: { brightnessPct: 10 } }), opts()), 'invalid_input');
    assert.equal(posts.length, 0);
  });

  test('never queued, never without an opId, never with the section off', async () => {
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.main', 'on', { queued: { createdAt: at.toISOString(), generation: 1 } }), opts()), 'invalid_input');
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.main', 'on', { opId: undefined }), opts()), 'invalid_input');
    await refused(controlFromTablet(command(tablets.off, switcher, 'light.main', 'on'), opts()), 'section_off');
    await refused(controlFromTablet({ ...command(tablets.kitchen, switcher, 'light.main', 'on'), idToken: ownerToken }, opts()), 'not_a_device');
    await refused(controlFromTablet({ ...command(tablets.kitchen, switcher, 'light.main', 'on'), actorUid: undefined }, opts()), 'actor_required');
    assert.equal(posts.length, 0);
  });

  test('Home Assistant refusing the command says so, and a retry with the same opId sends it', async () => {
    failPosts = 1;
    const request = command(tablets.kitchen, switcher, 'light.under', 'on');
    await refused(controlFromTablet(request, opts()), 'failed', /error \(500\)/);
    at = time.advance(1_000);
    const retried = await controlFromTablet(request, opts());
    assert.equal(retried.replayed, undefined);
    assert.equal(posts.length, 1);
  });

  test('the shared interactive budget: a spent person\'s budget refuses with words and sends nothing', async () => {
    const control = { ...opts().control, takeBudgets: async () => false };
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.under', 'on'), { ...opts(), control }), 'rate_limited', /Too many switches/);
    const unchecked = { ...opts().control, takeBudgets: async () => { throw new Error('down'); } };
    await refused(controlFromTablet(command(tablets.kitchen, switcher, 'light.under', 'on'), { ...opts(), control: unchecked }), 'unavailable', /could not check/);
    assert.equal(posts.length, 0);
  });

  test('the server action carries Home Assistant\'s words to the tablet', async () => {
    const reply = await controlFromTabletAction({ idToken: tablets.kitchen.idToken, householdId: H, actorUid: switcher.uid, opId: opId(), entityId: 'scene.leaving', desired: 'on' });
    assert.deepEqual(reply, { ok: false, code: 'invalid_input', message: NOT_LISTED });
  });
});

describe('parity with the Automation page (personal action)', () => {
  test('the same switch sends the same Home Assistant request from a phone and from the tablet', async () => {
    const personal = await controlHomeAssistantEntity({ idToken: ownerToken, householdId: H }, { entityId: 'light.under', desired: 'on' });
    assert.deepEqual(personal, { ok: true, data: null });
    forgetSnapshot(H);
    await controlFromTablet(command(tablets.kitchen, owner, 'light.under', 'off'), opts());
    await controlFromTablet(command(tablets.kitchen, owner, 'light.under', 'on'), opts());
    assert.deepEqual(posts[0], posts[2]);
    assert.deepEqual(posts[0], { url: '/api/services/light/turn_on', body: { entity_id: 'light.under' } });
    // Both charge the owner's one interactive budget.
    assert.equal(await budgetHits(`ha-control:interactive:actor:${H}:${owner.uid}`), 3);
  });

  test('both refuse the restricted classes; the personal page refuses a tablet\'s token', async () => {
    for (const entityId of ['lock.front', 'cover.garage']) {
      const personal = await controlHomeAssistantEntity({ idToken: ownerToken, householdId: H }, { entityId, desired: 'on' });
      assert.equal(personal.ok, false);
      await refused(controlFromTablet(command(tablets.kitchen, owner, entityId, 'on'), opts()), 'invalid_input');
    }
    const fromTablet = await controlHomeAssistantEntity({ idToken: tablets.kitchen.idToken, householdId: H }, { entityId: 'light.under', desired: 'on' });
    assert.equal(fromTablet.ok, false);
    assert.equal(posts.length, 0);
  });
});
