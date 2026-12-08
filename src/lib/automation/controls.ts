// AU-14: the only things HomeHub may switch. Pure: the server action decides with it
// (src/app/automation/actions.ts) and the page uses it to decide what to offer.
// Lights, scenes and fans only; never locks, alarms, garage doors, covers or cameras.

import { entityDomain, type HomeAssistantEntitySummary } from './entities';

export const CONTROLLABLE_DOMAINS = ['light', 'fan', 'scene'] as const;
export type ControllableDomain = (typeof CONTROLLABLE_DOMAINS)[number];
export type ControlRequest = 'on' | 'off';

/** A real Home Assistant entity id in one of the safe domains (nothing else reaches HA). */
const SAFE_ENTITY_ID = /^(light|fan|scene)\.[a-z0-9_]{1,200}$/;

export const isControllable = (entityId: string): boolean => SAFE_ENTITY_ID.test(entityId);

/**
 * AU3-6: what a tablet's room control may set with "on", beyond on itself: a light's brightness
 * (1-100 %) and colour temperature (kelvin), a fan's speed (1-100 %). Never anything else.
 */
export type ControlSettings = { brightnessPct?: number; colorTempKelvin?: number; percentage?: number };

/** The colour temperatures Home Assistant accepts here (kelvin); a bulb's own range is narrower. */
export const KELVIN_MIN = 1000;
export const KELVIN_MAX = 20000;

const intIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

type ServiceData = { brightness_pct?: number; color_temp_kelvin?: number; percentage?: number };

/** The service data for settings, or null when any of them is not allowed for this domain. */
const serviceData = (domain: ControllableDomain, settings: unknown): ServiceData | null => {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const data: ServiceData = {};
  const entries = Object.entries(settings as Record<string, unknown>);
  if (entries.length === 0) return null;
  for (const [key, value] of entries) {
    if (domain === 'light' && key === 'brightnessPct' && intIn(value, 1, 100)) data.brightness_pct = value;
    else if (domain === 'light' && key === 'colorTempKelvin' && intIn(value, KELVIN_MIN, KELVIN_MAX)) data.color_temp_kelvin = value;
    else if (domain === 'fan' && key === 'percentage' && intIn(value, 1, 100)) data.percentage = value;
    else return null;
  }
  return data;
};

/**
 * The fixed Home Assistant service for a request: explicit on or off (never toggle, so a
 * retried tap cannot undo itself); a scene can only be turned on. AU3-6: "on" may carry
 * settings (a light's brightness and colour temperature, a fan's speed), sent as that
 * service's data; "off" and scenes never do. Null when refused.
 */
export function controlService(entityId: unknown, desired: unknown, settings?: unknown): { domain: ControllableDomain; service: 'turn_on' | 'turn_off'; entityId: string; data?: ServiceData } | null {
  if (typeof entityId !== 'string' || !isControllable(entityId)) return null;
  if (desired !== 'on' && desired !== 'off') return null;
  const domain = entityDomain(entityId) as ControllableDomain;
  if (domain === 'scene' && desired === 'off') return null;
  const service = desired === 'on' ? 'turn_on' : 'turn_off';
  if (settings === undefined) return { domain, service, entityId };
  if (desired !== 'on' || domain === 'scene') return null;
  const data = serviceData(domain, settings);
  return data ? { domain, service, entityId, data } : null;
}

/** AU3-6: what a light can do, from what Home Assistant says it supports. */
export type LightFeatures = { dimmable: boolean; colorTemp: { min: number; max: number } | null };

/**
 * A light is dimmable when it supports any colour mode but plain on/off; it has a colour
 * temperature control when it supports `color_temp` and says its range. A light that says
 * nothing gets on and off only.
 */
export function lightFeatures(entity: Pick<HomeAssistantEntitySummary, 'entity_id' | 'attributes'>): LightFeatures {
  if (entityDomain(entity.entity_id) !== 'light') return { dimmable: false, colorTemp: null };
  const modes = Array.isArray(entity.attributes.supported_color_modes) ? entity.attributes.supported_color_modes : [];
  const dimmable = modes.some((mode) => mode !== 'onoff');
  const min = entity.attributes.min_color_temp_kelvin;
  const max = entity.attributes.max_color_temp_kelvin;
  const colorTemp = modes.includes('color_temp') && intIn(Math.round(min ?? NaN), KELVIN_MIN, KELVIN_MAX) && intIn(Math.round(max ?? NaN), KELVIN_MIN, KELVIN_MAX) && Math.round(min!) < Math.round(max!)
    ? { min: Math.round(min!), max: Math.round(max!) }
    : null;
  return { dimmable, colorTemp };
}

/** Home Assistant's fan feature bit for setting a speed. */
const FAN_SET_SPEED = 1;

/** AU3-6: a fan with speeds (and the step between them), or on and off only. */
export function fanFeatures(entity: Pick<HomeAssistantEntitySummary, 'entity_id' | 'attributes'>): { speeds: boolean; step: number } {
  if (entityDomain(entity.entity_id) !== 'fan') return { speeds: false, step: 100 };
  const bits = entity.attributes.supported_features;
  const speeds = typeof bits === 'number' && Number.isInteger(bits) && (bits & FAN_SET_SPEED) === FAN_SET_SPEED;
  const rawStep = entity.attributes.percentage_step;
  const step = typeof rawStep === 'number' && Number.isFinite(rawStep) && rawStep >= 1 && rawStep <= 100 ? rawStep : 1;
  return { speeds, step };
}

/**
 * AU3-6: whether settings fit the device as Home Assistant last described it: no brightness for
 * a bulb that cannot dim, no colour temperature outside its range (or for one without), no speed
 * for a fan without speeds. The tablet offers only what fits; the server refuses the rest.
 */
export function settingsFit(entity: Pick<HomeAssistantEntitySummary, 'entity_id' | 'attributes'>, settings: ControlSettings | undefined): boolean {
  if (!settings) return true;
  const light = lightFeatures(entity);
  if (settings.brightnessPct !== undefined && !light.dimmable) return false;
  if (settings.colorTempKelvin !== undefined && (!light.colorTemp || settings.colorTempKelvin < light.colorTemp.min || settings.colorTempKelvin > light.colorTemp.max)) return false;
  if (settings.percentage !== undefined && !fanFeatures(entity).speeds) return false;
  return true;
}

/**
 * A scene is safe only when Home Assistant lists what it sets and every member is a light
 * or a fan: a scene can also unlock a door or open a garage, so one that touches anything
 * else, or does not say, is never offered or run.
 */
export function isSafeScene(entity: Pick<HomeAssistantEntitySummary, 'entity_id' | 'attributes'> | undefined): boolean {
  if (!entity || entityDomain(entity.entity_id) !== 'scene') return false;
  const members = entity.attributes.entity_id;
  return Array.isArray(members) && members.length > 0 && members.length <= 200 &&
    members.every((id) => typeof id === 'string' && /^(light|fan)\.[a-z0-9_]+$/.test(id));
}

/** What a control tile shows for an entity, or null when it is not controllable. */
export function controlFor(entity: HomeAssistantEntitySummary): { kind: 'switch'; on: boolean } | { kind: 'scene' } | null {
  if (!isControllable(entity.entity_id)) return null;
  if (entityDomain(entity.entity_id) === 'scene') return isSafeScene(entity) ? { kind: 'scene' } : null;
  if (entity.state === 'unavailable' || entity.state === 'unknown') return null;
  return { kind: 'switch', on: entity.state === 'on' };
}
