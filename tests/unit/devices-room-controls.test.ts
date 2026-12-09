import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { HomeAssistantEntitySummary } from '../../src/lib/automation/entities';
import { controlService, fanFeatures, lightFeatures, settingsFit } from '../../src/lib/automation/controls';
import { mayPlaceInRoom, mayPlaceOnHouse, readAutomationConfig, validateAutomationConfig } from '../../src/lib/automation/config';
import { houseDevices } from '../../src/lib/automation/home-status';
import {
  CONFIRM_DELAYS_MS,
  catalogueEntry,
  confirmCommand,
  commandAllowed,
  CONFIRM_READ_MAX_AGE_MS,
  createKeyedSerializer,
  createLatestSender,
  createSliderEdit,
  keepLastGoodRead,
  roomControlCatalogue,
  settleCommand,
  shownState,
  snapPercentage,
  type PendingCommand,
} from '../../src/lib/devices/room-controls';
import { SNAPSHOT_TTL_MS, SnapshotCache } from '../../src/lib/automation/snapshot-cache';
import { tabletNavItems } from '../../src/lib/devices/start-page';
import { defaultSections } from '../../src/lib/devices/settings';

// Audit 3 AU3-6 (owner decision OD-9e): Room controls on a wall tablet. The safe list, what a
// room's tablet lists, the settings each device supports, and the tablet's pending, sent and
// confirmed states.

const entity = (entity_id: string, state: string, attributes: HomeAssistantEntitySummary['attributes'] = {}): HomeAssistantEntitySummary =>
  ({ entity_id, state, attributes: { friendly_name: entity_id.split('.')[1], ...attributes } });

const ENTITIES = [
  entity('light.main', 'on', { friendly_name: 'Main', supported_color_modes: ['color_temp'], brightness: 128, color_temp_kelvin: 3000, min_color_temp_kelvin: 2700, max_color_temp_kelvin: 6500 }),
  entity('light.under', 'off', { friendly_name: 'Under-cabinet', supported_color_modes: ['onoff'] }),
  entity('fan.ceiling', 'on', { friendly_name: 'Ceiling', supported_features: 1, percentage: 50, percentage_step: 25 }),
  entity('fan.vent', 'off', { friendly_name: 'Vent', supported_features: 0 }),
  entity('scene.cooking', 'x', { friendly_name: 'Cooking', entity_id: ['light.main', 'light.under'] }),
  entity('scene.leaving', 'x', { friendly_name: 'Leaving', entity_id: ['light.main', 'lock.front'] }),
  entity('scene.vague', 'x', { friendly_name: 'Vague' }),
  entity('light.broken', 'unavailable'),
  entity('lock.front', 'locked'),
  entity('cover.garage', 'closed', { device_class: 'garage' }),
  entity('camera.porch', 'idle'),
  entity('alarm_control_panel.home', 'armed_home'),
  entity('switch.heater', 'off'),
  entity('light.hall', 'off', { friendly_name: 'Hall', supported_color_modes: ['brightness'] }),
];

const CONFIG = {
  favorites: ['light.hall', 'lock.front', 'camera.porch', 'light.main'],
  rooms: {
    'light.main': 'kitchen', 'light.under': 'kitchen', 'fan.ceiling': 'kitchen', 'fan.vent': 'kitchen', 'scene.cooking': 'kitchen',
    'scene.leaving': 'kitchen', 'scene.vague': 'kitchen', 'light.broken': 'kitchen', 'lock.front': 'kitchen', 'cover.garage': 'kitchen',
    'camera.porch': 'kitchen', 'alarm_control_panel.home': 'kitchen', 'switch.heater': 'kitchen',
  },
};

describe('AU3-6: the safe control path with settings', () => {
  it('"on" may carry a light\'s brightness and colour temperature or a fan\'s speed; nothing else', () => {
    assert.deepEqual(controlService('light.main', 'on', { brightnessPct: 40 }), { domain: 'light', service: 'turn_on', entityId: 'light.main', data: { brightness_pct: 40 } });
    assert.deepEqual(controlService('light.main', 'on', { colorTempKelvin: 3000 }), { domain: 'light', service: 'turn_on', entityId: 'light.main', data: { color_temp_kelvin: 3000 } });
    assert.deepEqual(controlService('fan.ceiling', 'on', { percentage: 75 }), { domain: 'fan', service: 'turn_on', entityId: 'fan.ceiling', data: { percentage: 75 } });
    // Without settings, the AU-14 shape exactly (no data key).
    assert.deepEqual(controlService('light.main', 'on'), { domain: 'light', service: 'turn_on', entityId: 'light.main' });
    for (const [id, desired, settings] of [
      ['light.main', 'off', { brightnessPct: 40 }], ['scene.cooking', 'on', { brightnessPct: 40 }], ['fan.ceiling', 'on', { brightnessPct: 40 }],
      ['light.main', 'on', { percentage: 40 }], ['light.main', 'on', { brightnessPct: 0 }], ['light.main', 'on', { brightnessPct: 101 }],
      ['light.main', 'on', { brightnessPct: 40.5 }], ['light.main', 'on', { colorTempKelvin: 999 }], ['light.main', 'on', { rgb_color: [1, 2, 3] }],
      ['light.main', 'on', {}], ['light.main', 'on', null], ['light.main', 'on', [40]], ['lock.front', 'on', { brightnessPct: 40 }],
      ['fan.ceiling', 'on', { percentage: 0 }],
    ] as const) {
      assert.equal(controlService(id, desired, settings), null, `${id} ${desired} ${JSON.stringify(settings)}`);
    }
  });

  it('what a device supports decides the controls: no slider without a dimmable bulb, on/off for a fan without speeds', () => {
    assert.deepEqual(lightFeatures(ENTITIES[0]), { dimmable: true, colorTemp: { min: 2700, max: 6500 } });
    assert.deepEqual(lightFeatures(ENTITIES[1]), { dimmable: false, colorTemp: null });
    assert.deepEqual(lightFeatures(entity('light.silent', 'on')), { dimmable: false, colorTemp: null }, 'a light that says nothing is on and off only');
    assert.deepEqual(lightFeatures(entity('light.odd', 'on', { supported_color_modes: ['color_temp'], min_color_temp_kelvin: 6500, max_color_temp_kelvin: 2700 })).colorTemp, null);
    assert.deepEqual(fanFeatures(ENTITIES[2]), { speeds: true, step: 25 });
    assert.deepEqual(fanFeatures(ENTITIES[3]).speeds, false);
    assert.equal(settingsFit(ENTITIES[1], { brightnessPct: 50 }), false);
    assert.equal(settingsFit(ENTITIES[0], { colorTempKelvin: 2000 }), false, 'outside the bulb\'s range');
    assert.equal(settingsFit(ENTITIES[0], { colorTempKelvin: 4000, brightnessPct: 30 }), true);
    assert.equal(settingsFit(ENTITIES[3], { percentage: 50 }), false);
    assert.equal(settingsFit(ENTITIES[2], { percentage: 50 }), true);
  });
});

describe('AU3-6: what a room\'s tablet lists', () => {
  it('the room\'s lights, fans and safe scenes first, then favourites; restricted classes never', () => {
    const list = roomControlCatalogue(ENTITIES, CONFIG, 'kitchen');
    assert.deepEqual(list.map((c) => [c.entityId, c.group]), [
      ['light.main', 'room'], ['light.under', 'room'], ['fan.ceiling', 'room'], ['fan.vent', 'room'], ['scene.cooking', 'room'],
      ['light.hall', 'favorite'],
    ]);
    for (const id of ['lock.front', 'cover.garage', 'camera.porch', 'alarm_control_panel.home', 'switch.heater', 'scene.leaving', 'scene.vague', 'light.broken']) {
      assert.equal(catalogueEntry(list, id), null, id);
    }
    const main = catalogueEntry(list, 'light.main')!;
    assert.equal(main.brightnessPct, 50);
    assert.equal(main.colorTempKelvin, 3000);
    assert.equal(catalogueEntry(list, 'light.under')!.light?.dimmable, false);
    assert.equal(catalogueEntry(list, 'fan.ceiling')!.percentage, 50);
    assert.equal(catalogueEntry(list, 'fan.vent')!.fan?.speeds, false);
  });

  it('a tablet whose room matches no chore room lists favourites only', () => {
    assert.deepEqual(roomControlCatalogue(ENTITIES, CONFIG, null).map((c) => c.entityId), ['light.hall', 'light.main']);
    assert.deepEqual(roomControlCatalogue(ENTITIES, CONFIG, 'bedroom').map((c) => c.entityId), ['light.hall', 'light.main']);
  });

  it('a command must name a listed device, through the matching capability, with settings it supports', () => {
    const list = roomControlCatalogue(ENTITIES, CONFIG, 'kitchen');
    const byId = (id: string) => ENTITIES.find((e) => e.entity_id === id);
    assert.equal(commandAllowed(list, byId('light.main'), { capability: 'controls.switch', entityId: 'light.main', settings: { brightnessPct: 20 } }), true);
    assert.equal(commandAllowed(list, byId('scene.cooking'), { capability: 'controls.scene', entityId: 'scene.cooking' }), true);
    assert.equal(commandAllowed(list, byId('scene.cooking'), { capability: 'controls.switch', entityId: 'scene.cooking' }), false);
    assert.equal(commandAllowed(list, byId('light.main'), { capability: 'controls.scene', entityId: 'light.main' }), false);
    assert.equal(commandAllowed(list, byId('light.under'), { capability: 'controls.switch', entityId: 'light.under', settings: { brightnessPct: 20 } }), false);
    assert.equal(commandAllowed(list, byId('fan.vent'), { capability: 'controls.switch', entityId: 'fan.vent', settings: { percentage: 50 } }), false);
    assert.equal(commandAllowed(list, byId('scene.leaving'), { capability: 'controls.scene', entityId: 'scene.leaving' }), false);
    assert.equal(commandAllowed(list, byId('lock.front'), { capability: 'controls.switch', entityId: 'lock.front' }), false);
    // Listed in another room's tablet, not this one.
    assert.equal(commandAllowed(roomControlCatalogue(ENTITIES, CONFIG, null), byId('fan.ceiling'), { capability: 'controls.switch', entityId: 'fan.ceiling' }), false);
  });

  it('fans and scenes can be placed in a room (for its tablet) but are never drawn on the house', () => {
    assert.equal(mayPlaceInRoom('fan.ceiling'), true);
    assert.equal(mayPlaceInRoom('scene.cooking'), true);
    assert.equal(mayPlaceOnHouse('fan.ceiling'), false);
    for (const id of ['lock.front', 'camera.porch', 'switch.heater', 'alarm_control_panel.home']) assert.equal(mayPlaceInRoom(id), false, id);
    const config = readAutomationConfig({ favorites: [], rooms: { 'fan.ceiling': 'kitchen', 'scene.cooking': 'kitchen', 'lock.front': 'kitchen' }, showSensitiveToMembers: false, alerts: [] });
    assert.deepEqual(config.rooms, { 'fan.ceiling': 'kitchen', 'scene.cooking': 'kitchen' });
    const refused = validateAutomationConfig({ favorites: [], rooms: { 'switch.heater': 'kitchen' }, showSensitiveToMembers: false, alerts: [] });
    assert.equal(refused.ok, false);
    assert.deepEqual(houseDevices(ENTITIES, { 'fan.ceiling': 'kitchen', 'scene.cooking': 'kitchen' }), {});
  });

  it('Room controls sits on the rail next to Home only when the section is on', () => {
    assert.equal(tabletNavItems(defaultSections()).rail.some((item) => item.key === 'controls'), false);
    const rail = tabletNavItems({ ...defaultSections(), controls: true }).rail;
    assert.deepEqual(rail.slice(0, 2).map((item) => [item.key, item.label, item.path]), [['home', 'Home', '/'], ['controls', 'Room controls', '/automation']]);
  });
});

describe('AU3-6: pending, sent and confirmed on the tablet', () => {
  const list = roomControlCatalogue(ENTITIES, CONFIG, 'kitchen');
  const under = catalogueEntry(list, 'light.under')!;
  const command = (patch: Partial<PendingCommand> = {}): PendingCommand => ({ entityId: 'light.under', desired: 'on', phase: 'sent', sentAt: 1_000, startedAt: 900, ...patch });

  it('only a read taken after the command answered can confirm or refute it', () => {
    const onNow = { ...under, on: true };
    assert.equal(settleCommand(command(), onNow, 999), 'unknown', 'a read from before the command (another server\'s cache)');
    assert.equal(settleCommand(command({ phase: 'pending', sentAt: null }), onNow, 5_000), 'unknown');
    assert.equal(settleCommand(command(), onNow, 1_000), 'confirmed');
    assert.equal(settleCommand(command(), under, 1_500), 'refuted');
    assert.equal(settleCommand(command(), undefined, 1_500), 'refuted');
  });

  it('a changed setting confirms only when the read shows it (Codex review of #360)', () => {
    const main = catalogueEntry(list, 'light.main')!; // on, 50 %, 3000 K
    const asked = (settings: PendingCommand['settings']) => command({ entityId: 'light.main', settings });
    assert.equal(settleCommand(asked({ brightnessPct: 80 }), main, 1_500), 'refuted', 'still at 50 %: the change has not happened');
    assert.equal(settleCommand(asked({ brightnessPct: 80 }), { ...main, brightnessPct: 79 }, 1_500), 'confirmed', 'within the 0-255 rounding');
    assert.equal(settleCommand(asked({ colorTempKelvin: 4000 }), main, 1_500), 'refuted');
    assert.equal(settleCommand(asked({ colorTempKelvin: 4000 }), { ...main, colorTempKelvin: 4050 }, 1_500), 'confirmed', 'the bulb\'s nearest');
    assert.equal(settleCommand(asked({ brightnessPct: 80, colorTempKelvin: 4000 }), { ...main, brightnessPct: 80 }, 1_500), 'refuted', 'every setting sent must show');
    assert.equal(settleCommand(asked({ brightnessPct: 80 }), { ...main, brightnessPct: null }, 1_500), 'unknown', 'no value to compare');
    const fan = catalogueEntry(list, 'fan.ceiling')!;
    const speed = command({ entityId: 'fan.ceiling', settings: { percentage: 75 } });
    assert.equal(settleCommand(speed, { ...fan, on: true, percentage: 25 }, 1_500), 'refuted');
    assert.equal(settleCommand(speed, { ...fan, on: true, percentage: 75 }, 1_500), 'confirmed');
    assert.equal(settleCommand(command({ entityId: 'light.main', desired: 'off' }), { ...main, on: false, brightnessPct: null }, 1_500), 'confirmed');
  });

  it('a failed Home Assistant read keeps the last good list and shows the problem (Codex review of #360)', () => {
    type Read = { connected: false } | { connected: true; problem: string | null; fetchedAt: number | null; controls: readonly unknown[]; house: Record<string, unknown> };
    const good: Read = { connected: true, problem: null, fetchedAt: 1_000, controls: list, house: { kitchen: { lightsOn: 1 } } };
    const failed: Read = { connected: true, problem: "Home Assistant didn't answer.", fetchedAt: null, controls: [], house: {} };
    const kept = keepLastGoodRead<Read>(good, failed);
    assert.ok(kept.connected);
    assert.equal(kept.controls, list);
    assert.deepEqual(kept.house, { kitchen: { lightsOn: 1 } });
    assert.equal(kept.problem, "Home Assistant didn't answer.");
    assert.equal(keepLastGoodRead<Read>(null, failed), failed, 'nothing to keep: the problem shows alone');
    assert.deepEqual(keepLastGoodRead<Read>(good, { connected: false }), { connected: false }, 'disconnected replaces the list');
    const fresh: Read = { ...good, fetchedAt: 2_000 };
    assert.equal(keepLastGoodRead<Read>(kept, fresh), fresh, 'a good read replaces the kept one');
  });

  it('the asked-for state shows at once; a light turned on without a level shows full until the read says otherwise', () => {
    assert.deepEqual(shownState(under, command({ phase: 'pending' })), { on: true, brightnessPct: null, colorTempKelvin: null, percentage: null });
    const main = catalogueEntry(list, 'light.main')!;
    assert.equal(shownState(main, command({ entityId: 'light.main', desired: 'on', settings: { brightnessPct: 20 } })).brightnessPct, 20);
    assert.equal(shownState(main, command({ entityId: 'light.main', desired: 'off' })).brightnessPct, null);
    assert.equal(shownState(catalogueEntry(list, 'fan.ceiling')!, command({ entityId: 'fan.ceiling', desired: 'off' })).percentage, 0);
    assert.deepEqual(shownState(main, undefined), { on: true, brightnessPct: 50, colorTempKelvin: 3000, percentage: null });
  });

  it('fan speeds snap to the fan\'s step', () => {
    assert.equal(snapPercentage(60, 25), 50);
    assert.equal(snapPercentage(63, 25), 75);
    assert.equal(snapPercentage(2, 25), 25);
    assert.equal(snapPercentage(140, 33.33), 100);
  });

  it('a fractional step still gives whole percentages the command path accepts (Codex review of #360)', () => {
    for (let value = 0; value <= 100; value++) {
      const snapped = snapPercentage(value, 33.33);
      assert.ok(Number.isInteger(snapped) && snapped >= 1 && snapped <= 100, String(value));
      assert.ok(controlService('fan.ceiling', 'on', { percentage: snapped }), String(snapped));
    }
    assert.deepEqual([10, 40, 70, 95].map((value) => snapPercentage(value, 33.33)), [33, 33, 67, 100]);
    assert.equal(snapPercentage(5, 12.5), 13);
  });

  it('slider values are coalesced: one send at a time, only the latest waits', async () => {
    const sent: number[] = [];
    let release: () => void = () => undefined;
    const sender = createLatestSender<number>(async (value) => {
      sent.push(value);
      if (sent.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    });
    const first = sender(10);
    for (const value of [20, 30, 40]) void sender(value);
    await Promise.resolve();
    assert.deepEqual(sent, [10]);
    release();
    await first;
    assert.deepEqual(sent, [10, 40], 'the values dragged past while one was out are never sent');
    await sender(55);
    assert.deepEqual(sent, [10, 40, 55]);
  });

  it('cancel drops the waiting value, so a switch off is never followed by an older slider value (Codex review of #360)', async () => {
    const sent: number[] = [];
    let release: () => void = () => undefined;
    const sender = createLatestSender<number>(async (value) => {
      sent.push(value);
      if (sent.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    });
    const first = sender(10);
    void sender(20);
    sender.cancel();
    release();
    await first;
    assert.deepEqual(sent, [10], 'the waiting 20 is dropped');
    await sender(30);
    assert.deepEqual(sent, [10, 30], 'the sender still works afterwards');
  });

  it('with merge, a light\'s sliders share one waiting value: brightness 70 then warmth 4000 sends both (Codex review of #360)', async () => {
    const sent: Array<Record<string, number>> = [];
    let release: () => void = () => undefined;
    const sender = createLatestSender<Record<string, number>>(async (value) => {
      sent.push(value);
      if (sent.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    }, (waiting, next) => ({ ...waiting, ...next }));
    const first = sender({ brightnessPct: 50 });
    void sender({ brightnessPct: 60 });
    void sender({ brightnessPct: 70 });
    void sender({ colorTempKelvin: 4000 });
    release();
    await first;
    assert.deepEqual(sent, [{ brightnessPct: 50 }, { brightnessPct: 70, colorTempKelvin: 4000 }]);
    await sender({ colorTempKelvin: 3000 });
    assert.deepEqual(sent[2], { colorTempKelvin: 3000 }, 'nothing waiting: a new value starts afresh');
  });

  it('a confirm read may be at most 1 s old; ordinary reads share the 15-second one (Codex review of #360)', async () => {
    let now = 0;
    let loads = 0;
    const cache = new SnapshotCache<number>(SNAPSHOT_TTL_MS, () => now);
    const load = async () => ++loads;
    assert.equal((await cache.get('h', 'v', load)).value, 1);
    now = 900;
    assert.equal((await cache.get('h', 'v', load, CONFIRM_READ_MAX_AGE_MS)).value, 1, 'younger than 1 s: shared');
    now = 1_100;
    assert.equal((await cache.get('h', 'v', load)).value, 1, 'an ordinary read keeps the shared one');
    const fresh = await cache.get('h', 'v', load, CONFIRM_READ_MAX_AGE_MS);
    assert.equal(fresh.value, 2);
    assert.equal(fresh.fetchedAt, 1_100);
    now = 1_200;
    assert.equal((await cache.get('h', 'v', load)).value, 2, 'and the confirm read becomes the shared one');
  });

  it('a slider sends only an edit, and an untouched slider follows the read (Codex review of #360)', () => {
    const slider = createSliderEdit(40);
    assert.equal(slider.commit(), null, 'clicking the thumb where it is sends nothing');
    slider.sync(80);
    assert.equal(slider.commit(), null, 'a value from the read is never sent back');
    slider.change(60);
    slider.sync(80);
    assert.equal(slider.commit(), 60, 'an edit in progress is kept over the read');
    assert.equal(slider.commit(), null, 'a second key-up after the commit sends nothing');
    slider.sync(30);
    slider.change(35);
    assert.equal(slider.commit(), 35);
  });

  it('a device\'s commands run one after another, in the order made (Codex review of #360)', async () => {
    const serialize = createKeyedSerializer();
    const log: string[] = [];
    let releaseOn: () => void = () => undefined;
    const on = serialize('light.main', async () => {
      log.push('on start');
      await new Promise<void>((resolve) => { releaseOn = resolve; });
      log.push('on sent');
    });
    const off = serialize('light.main', async () => { log.push('off sent'); });
    const other = serialize('fan.ceiling', async () => { log.push('fan sent'); });
    await other;
    await Promise.resolve();
    assert.deepEqual(log, ['on start', 'fan sent'], 'off waits for on; another device does not');
    releaseOn();
    await Promise.all([on, off]);
    assert.deepEqual(log, ['on start', 'fan sent', 'on sent', 'off sent']);
  });

  it('a kept request holds the next command back; a failed one never blocks it (Codex review of #360)', async () => {
    const serialize = createKeyedSerializer();
    const log: string[] = [];
    let finish: () => void = () => undefined;
    const still = new Promise<void>((resolve) => { finish = resolve; });
    await serialize('light.main', async (keep) => { keep(still); log.push('gave up waiting'); });
    const next = serialize('light.main', async () => { log.push('next'); });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(log, ['gave up waiting'], 'the request still out holds the next one');
    finish();
    await next;
    assert.deepEqual(log, ['gave up waiting', 'next']);
    await assert.rejects(serialize('fan.ceiling', async () => { throw new Error('refused'); }));
    assert.equal(await serialize('fan.ceiling', async () => 'after'), 'after');
  });

  it('a command superseded by a newer one stops confirming and says nothing (Codex review of #360)', async () => {
    const main = catalogueEntry(list, 'light.main')!;
    const onCommand = command({ entityId: 'light.main', desired: 'on' });
    let current = true;
    let reads = 0;
    const io = (onRead?: () => void) => ({
      read: async () => { reads++; onRead?.(); return { controls: [{ ...main, on: false }], fetchedAt: 2_000 }; },
      wait: async () => undefined,
      isCurrent: () => current,
    });
    // Off was tapped while "on" was being checked: the reads show off, which is the latest request.
    const result = await confirmCommand(onCommand, io(() => { current = false; }));
    assert.deepEqual(result, { verdict: 'superseded' });
    assert.equal(reads, 1, 'no further reads');
    current = false;
    reads = 0;
    assert.deepEqual(await confirmCommand(onCommand, io()), { verdict: 'superseded' });
    assert.equal(reads, 0, 'superseded before the first read: nothing read');
    // Still the newest: a read showing off refutes, but only on the last try.
    current = true;
    reads = 0;
    const refuted = await confirmCommand(onCommand, io());
    assert.equal(refuted.verdict, 'refuted');
    assert.equal(reads, CONFIRM_DELAYS_MS.length);
    const confirmed = await confirmCommand(onCommand, { ...io(), read: async () => ({ controls: [main], fetchedAt: 2_000 }) });
    assert.equal(confirmed.verdict, 'confirmed');
  });

  it('close drops the waiting value and ignores later ones: a closed view starts nothing (Codex review of #360)', async () => {
    const sent: number[] = [];
    let release: () => void = () => undefined;
    const sender = createLatestSender<number>(async (value) => {
      sent.push(value);
      if (sent.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    });
    const first = sender(10);
    void sender(20);
    sender.close();
    release();
    await first;
    await sender(30);
    assert.deepEqual(sent, [10], 'neither the waiting 20 nor a later 30 is sent');
  });

  it('the Room controls view closes its senders on leaving and sends through the latest handler (Codex review of #360)', () => {
    const source = readFileSync('src/components/devices/tablet-controls.tsx', 'utf8').replace(/\r\n/g, '\n');
    // A slider's sender calls the latest send (its runAction, roster and permissions), never the first render's.
    assert.ok(source.includes("return sendRef.current(current ?? control, 'on', value);"));
    assert.ok(source.includes('useEffect(() => { sendRef.current = send; }, [send]);'));
    assert.ok(!/createLatestSender<ControlSettings>\(\(value\) => \{[^}]*\bsend\(/.test(source), 'no sender keeps a send of its own');
    // Leaving closes every sender, and a command queued behind another never starts once closed.
    assert.ok(source.includes('for (const sender of open.values()) sender.close();'));
    assert.ok(source.includes('    if (!mounted.current) return;\n'));
    assert.ok(source.includes('(!mounted.current ? Promise.resolve({ ok: false as const }) : runAction({'));
  });

  it('a failed send never stops the next value', async () => {
    const sent: number[] = [];
    const sender = createLatestSender<number>(async (value) => {
      sent.push(value);
      if (value === 1) throw new Error('refused');
    });
    await sender(1);
    await sender(2);
    assert.deepEqual(sent, [1, 2]);
  });
});
