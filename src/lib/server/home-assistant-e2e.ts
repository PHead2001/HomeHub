import 'server-only';

import type { FetchOptions } from '@/lib/server/home-assistant';

// A deterministic Home Assistant for the end-to-end suite only (docs/modules/home-automation/README.md,
// "Validation"), like the Open Food Facts fixtures (src/lib/server/barcode-lookup.ts). It answers
// only when every emulator-only condition holds (deterministic test mode, the Firebase emulators,
// the e2e demo project, not a production build) AND the stored address is exactly
// `E2E_HOME_ASSISTANT_URL`; anything else gets no transport from here, so real addresses keep the
// pinned, public-only transport unchanged. Nothing here makes a network request: the states live in
// this server process and the service calls HomeHub sends change them.

export const E2E_HOME_ASSISTANT_URL = 'https://e2e-home-assistant.example.com';

const safeDeterministicMode = () => process.env.HOMEHUB_AI_TEST_MODE === 'deterministic'
  && process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === 'true'
  && process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === 'demo-homehub-e2e'
  && process.env.NODE_ENV !== 'production';

type FakeEntity = { entity_id: string; state: string; attributes: Record<string, unknown>; last_changed: string };

const at = () => new Date().toISOString();
const fixtures = (): FakeEntity[] => [
  // A dimmable bulb with a colour temperature range, an on/off-only bulb, a fan with speeds and one without.
  { entity_id: 'light.e2e_kitchen_main', state: 'off', attributes: { friendly_name: 'Kitchen main', supported_color_modes: ['color_temp'], min_color_temp_kelvin: 2700, max_color_temp_kelvin: 6500 }, last_changed: at() },
  { entity_id: 'light.e2e_under_cabinet', state: 'off', attributes: { friendly_name: 'Under-cabinet', supported_color_modes: ['onoff'] }, last_changed: at() },
  { entity_id: 'fan.e2e_ceiling', state: 'off', attributes: { friendly_name: 'Ceiling fan', supported_features: 1 | 16 | 32, percentage: 0, percentage_step: 25 }, last_changed: at() },
  { entity_id: 'fan.e2e_vent', state: 'off', attributes: { friendly_name: 'Vent fan', supported_features: 16 | 32 }, last_changed: at() },
  { entity_id: 'light.e2e_hall', state: 'on', attributes: { friendly_name: 'Hall light', supported_color_modes: ['brightness'], brightness: 128 }, last_changed: at() },
  // A scene of lights only, and one that also unlocks a door (never offered or run).
  { entity_id: 'scene.e2e_cooking', state: '2026-08-01T12:00:00+00:00', attributes: { friendly_name: 'Cooking', entity_id: ['light.e2e_kitchen_main', 'light.e2e_under_cabinet'] }, last_changed: at() },
  { entity_id: 'scene.e2e_leaving', state: '2026-08-01T12:00:00+00:00', attributes: { friendly_name: 'Leaving', entity_id: ['light.e2e_kitchen_main', 'lock.e2e_front'] }, last_changed: at() },
  // Restricted classes: never listed or switched by HomeHub.
  { entity_id: 'lock.e2e_front', state: 'locked', attributes: { friendly_name: 'Front door lock' }, last_changed: at() },
  { entity_id: 'cover.e2e_garage', state: 'closed', attributes: { friendly_name: 'Garage door', device_class: 'garage' }, last_changed: at() },
  { entity_id: 'camera.e2e_porch', state: 'idle', attributes: { friendly_name: 'Porch camera' }, last_changed: at() },
  { entity_id: 'alarm_control_panel.e2e_home', state: 'armed_home', attributes: { friendly_name: 'Alarm' }, last_changed: at() },
];

const store = globalThis as typeof globalThis & { homehubE2eHomeAssistant?: Map<string, FakeEntity>; homehubE2eHomeAssistantCalls?: Array<Record<string, unknown>> };
const states = () => (store.homehubE2eHomeAssistant ??= new Map(fixtures().map((entity) => [entity.entity_id, entity])));
const calls = () => (store.homehubE2eHomeAssistantCalls ??= []);

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const apply = (domain: string, service: string, body: Record<string, unknown>) => {
  const entity = states().get(String(body.entity_id));
  calls().push({ domain, service, ...body });
  if (!entity) return;
  if (domain === 'scene') {
    for (const member of (entity.attributes.entity_id as string[]) ?? []) {
      const target = states().get(member);
      if (target && member.startsWith('light.')) Object.assign(target, { state: 'on', last_changed: at() });
    }
    return;
  }
  const on = service === 'turn_on';
  const changed = (entity.state === 'on') !== on;
  entity.state = on ? 'on' : 'off';
  if (changed) entity.last_changed = at();
  if (domain === 'light') {
    if (!on) delete entity.attributes.brightness;
    else if (typeof body.brightness_pct === 'number') entity.attributes.brightness = Math.round(body.brightness_pct * 2.55);
    else if (entity.attributes.brightness === undefined && (entity.attributes.supported_color_modes as string[]).some((mode) => mode !== 'onoff')) entity.attributes.brightness = 255;
    if (on && typeof body.color_temp_kelvin === 'number') entity.attributes.color_temp_kelvin = body.color_temp_kelvin;
  }
  if (domain === 'fan' && 'percentage' in entity.attributes) {
    entity.attributes.percentage = on ? (typeof body.percentage === 'number' ? body.percentage : (entity.attributes.percentage as number) || 50) : 0;
  }
};

const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname;
  if (init?.method === 'POST') {
    const match = /^\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(path);
    if (!match) return json({ message: 'not found' }, 404);
    apply(match[1], match[2], JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
    return json([]);
  }
  if (path === '/api/states') return json([...states().values()]);
  const one = /^\/api\/states\/(.+)$/.exec(path);
  if (one) {
    const entity = states().get(decodeURIComponent(one[1]));
    return entity ? json(entity) : json({ message: 'Entity not found.' }, 404);
  }
  if (path === '/api/' || path === '/api') return json({ message: 'API running.' });
  return json({ message: 'not found' }, 404);
}) as unknown as typeof fetch;

/**
 * The fake transport for the e2e Home Assistant, or undefined (the real transport) for any other
 * address or outside the emulator-only test mode.
 */
export const e2eHomeAssistantTransport = (url: string | null | undefined): FetchOptions | undefined => {
  if (!safeDeterministicMode() || !url) return undefined;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return undefined;
  }
  if (origin !== E2E_HOME_ASSISTANT_URL) return undefined;
  // A public address (example.com's) for the address check; fetchImpl answers, so nothing is ever dialled.
  return { resolve: async () => ['93.184.216.34'], fetchImpl: fakeFetch };
};
