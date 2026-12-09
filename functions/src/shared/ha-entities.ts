// The Home Assistant entity shape and the few predicates the sensor alerts need
// (docs/modules/home-automation/README.md). Pure, no Firebase imports. Shared
// by the web app (src/lib/automation/entities.ts re-exports these) and the
// scheduled sensor check (functions/src/home-assistant-alerts.ts, AU3-10).

/**
 * One Home Assistant entity as HomeHub keeps it: a trimmed copy of
 * `/api/states`.
 */
export type HomeAssistantEntitySummary = {
  entity_id: string;
  state: string;
  attributes: {
    friendly_name?: string;
    unit_of_measurement?: string;
    device_class?: string;
    /** Climate entities: the measured temperature (AU-15). */
    current_temperature?: number;
    /**
     * Scenes: the entities the scene sets (AU-14 refuses scenes that touch
     * anything but lights and fans).
     */
    entity_id?: string[];
    /** Lights (AU3-6): brightness 0-255 while on. */
    brightness?: number;
    /**
     * Lights (AU3-6): the colour modes the bulb supports ("onoff",
     * "brightness", "color_temp", "hs"…).
     */
    supported_color_modes?: string[];
    /** Lights (AU3-6): colour temperature now and the bulb's range (K). */
    color_temp_kelvin?: number;
    min_color_temp_kelvin?: number;
    max_color_temp_kelvin?: number;
    /** Fans (AU3-6): the speed now (0-100) and the step between speeds. */
    percentage?: number;
    percentage_step?: number;
    /** Fans (AU3-6): Home Assistant's feature bits (1: set speed). */
    supported_features?: number;
  };
  /** ISO time the state last changed (AU-3), when Home Assistant sent one. */
  last_changed?: string;
};

export const entityDomain = (entityId: string): string =>
  entityId.split(".")[0] || "other";

export const entityName = (
  entity: Pick<HomeAssistantEntitySummary, "entity_id" | "attributes">,
): string => entity.attributes.friendly_name?.trim() || entity.entity_id;

/**
 * A low battery is worth seeing even with system items hidden (AU-3, AU-16).
 */
export const LOW_BATTERY_PERCENT = 20;

const numeric = (state: string): number | null => {
  if (!/^-?\d+(\.\d+)?$/.test(state.trim())) return null;
  const value = Number(state);
  return Number.isFinite(value) ? value : null;
};

export const batteryPercent = (
  entity: HomeAssistantEntitySummary,
): number | null =>
  entityDomain(entity.entity_id) === "sensor" &&
  entity.attributes.device_class === "battery" ?
    numeric(entity.state) :
    null;

export const isLowBattery = (entity: HomeAssistantEntitySummary): boolean => {
  const percent = batteryPercent(entity);
  if (percent !== null) return percent <= LOW_BATTERY_PERCENT;
  return (
    entityDomain(entity.entity_id) === "binary_sensor" &&
    entity.attributes.device_class === "battery" &&
    entity.state === "on"
  );
};

/**
 * AU-11: entities that say who is home or watch or secure the house. Shown only
 * to owners and admins unless the household lets members see them; children and
 * guests never. Never used for alerts or the house drawing, whose notices reach
 * every member.
 */
export const SENSITIVE_DOMAINS: ReadonlySet<string> = new Set([
  "person",
  "device_tracker",
  "camera",
  "lock",
]);

export const isSensitiveEntity = (entityId: string): boolean =>
  SENSITIVE_DOMAINS.has(entityDomain(entityId));
