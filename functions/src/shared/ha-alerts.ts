// Sensor alerts (AU-16 maintenance from sensors, AU-17 automation notices,
// AU3-10). Pure: no Firebase imports. Two callers evaluate them over fresh
// states: the web app's server whenever a screen reads states (src/lib/server/
// home-assistant-snapshot.ts) and the scheduled sensor check that runs without
// any screen (functions/src/home-assistant-alerts.ts). Each notice has a
// deterministic id, so the same event never notifies twice whichever runs
// first. The web app re-exports these from src/lib/automation/alerts.ts,
// config.ts and home-status.ts. tests/unit/automation-alerts.test.ts.

import {localDay, localMinutes, parseTimeOfDay, safeTimeZone} from "./calendar";
import {
  batteryPercent,
  entityDomain,
  entityName,
  isLowBattery,
  isSensitiveEntity,
  type HomeAssistantEntitySummary,
} from "./ha-entities";

/**
 * AU-17: "tell us when <entity> has been open/on for N minutes", optionally
 * only between two times.
 */
export type AlertRule = {
  id: string;
  entityId: string;
  /**
   * Minutes the entity must stay open or on before the notice (0 = at once).
   */
  minutes: number;
  /**
   * 'HH:mm' in the household's zone; both set or both null (all day). A range
   * may cross midnight.
   */
  from: string | null;
  to: string | null;
};

/**
 * AU3-10: how often the server checks every connected household's sensors
 * (functions/src/home-assistant-alerts.ts), whether or not a screen is open.
 */
export const ALERT_CHECK_INTERVAL_MINUTES = 5;

export const MAX_ALERT_RULES = 20;
export const MAX_ALERT_MINUTES = 24 * 60;

const ENTITY_ID = /^[a-z0-9_]{1,64}\.[a-z0-9_]{1,200}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const RULE_ID = /^[A-Za-z0-9_-]{1,40}$/;

export const isEntityId = (value: unknown): value is string =>
  typeof value === "string" && ENTITY_ID.test(value);

/**
 * Domains an alert rule may watch: things that open or switch on. Never people,
 * cameras or locks.
 */
export const ALERT_DOMAINS: ReadonlySet<string> = new Set([
  "binary_sensor",
  "cover",
  "light",
  "switch",
  "fan",
]);

export const mayWatch = (entityId: string): boolean =>
  ALERT_DOMAINS.has(entityDomain(entityId)) && !isSensitiveEntity(entityId);

/** One stored or submitted rule, or null when anything in it is wrong. */
export const readAlertRule = (value: unknown): AlertRule | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rule = value as Record<string, unknown>;
  if (typeof rule.id !== "string" || !RULE_ID.test(rule.id)) return null;
  if (!isEntityId(rule.entityId) || !mayWatch(rule.entityId)) return null;
  const minutes =
    typeof rule.minutes === "number" && Number.isInteger(rule.minutes) ?
      rule.minutes :
      NaN;
  if (!(minutes >= 0 && minutes <= MAX_ALERT_MINUTES)) return null;
  const from = rule.from ?? null;
  const to = rule.to ?? null;
  if ((from === null) !== (to === null)) return null;
  if (
    from !== null &&
    (typeof from !== "string" ||
      typeof to !== "string" ||
      !TIME.test(from) ||
      !TIME.test(to) ||
      from === to)
  ) {
    return null;
  }
  return {
    id: rule.id,
    entityId: rule.entityId,
    minutes,
    from: from as string | null,
    to: to as string | null,
  };
};

/** The stored rules, tolerant: anything malformed is dropped, never thrown. */
export const readAlertRules = (value: unknown): AlertRule[] =>
  Array.isArray(value) ?
    value
      .map(readAlertRule)
      .filter((rule): rule is AlertRule => rule !== null)
      .slice(0, MAX_ALERT_RULES) :
    [];

export const isLeak = (entity: HomeAssistantEntitySummary): boolean =>
  entityDomain(entity.entity_id) === "binary_sensor" &&
  entity.attributes.device_class === "moisture" &&
  entity.state === "on";

/** Minutes since the state changed, or null when Home Assistant did not say. */
export const minutesSince = (
  entity: HomeAssistantEntitySummary,
  now: Date,
): number | null => {
  const at = entity.last_changed ? Date.parse(entity.last_changed) : NaN;
  return Number.isFinite(at) ?
    Math.max(0, Math.floor((now.getTime() - at) / 60000)) :
    null;
};

export type AlertNotice = {
  /** Notification document id: the same event always maps to the same id. */
  id: string;
  category: "automation" | "maintenance";
  title: string;
  message: string;
  /** Leaks and smoke: pushed even during quiet hours. */
  urgent: boolean;
  sourceType: "ha-leak" | "ha-safety" | "ha-battery" | "ha-filter" | "ha-rule";
  sourceId: string;
  deepLink: string;
};

const slug = (entityId: string) =>
  entityId.replace(/[^a-z0-9_]/gi, "_").slice(0, 120);
const changedKey = (entity: HomeAssistantEntitySummary) => {
  const at = entity.last_changed ? Date.parse(entity.last_changed) : NaN;
  return Number.isFinite(at) ? String(at) : "unknown";
};

const SAFETY_CLASSES: Record<string, string> = {
  smoke: "Smoke detected",
  carbon_monoxide: "Carbon monoxide detected",
  gas: "Gas detected",
};

/** Whether an entity counts as "open or on" for a rule. */
export function isActive(entity: HomeAssistantEntitySummary): boolean {
  const domain = entityDomain(entity.entity_id);
  if (domain === "cover") {
    return entity.state === "open" || entity.state === "opening";
  }
  return entity.state === "on";
}

/**
 * Whether `now` (household zone) is inside a rule's window; a rule without
 * times is all day.
 */
export function inRuleWindow(
  rule: Pick<AlertRule, "from" | "to">,
  timeZone: string,
  now: Date,
): boolean {
  if (!rule.from || !rule.to) return true;
  const start = parseTimeOfDay(rule.from);
  const end = parseTimeOfDay(rule.to);
  if (start === null || end === null || start === end) return true;
  const minute = localMinutes(now, safeTimeZone(timeZone));
  return start < end ?
    minute >= start && minute < end :
    minute >= start || minute < end;
}

const isFilterDue = (entity: HomeAssistantEntitySummary): boolean => {
  const label = entity.attributes.friendly_name ?? "";
  const text = `${entity.entity_id} ${label}`.toLowerCase();
  if (!text.includes("filter")) return false;
  const domain = entityDomain(entity.entity_id);
  if (domain === "binary_sensor") return entity.state === "on";
  if (domain === "sensor" && /^-?\d+(\.\d+)?$/.test(entity.state)) {
    const value = Number(entity.state);
    const unit = (entity.attributes.unit_of_measurement ?? "").toLowerCase();
    if (unit === "%") return value <= 10;
    if (unit === "d" || unit === "days" || unit === "h") return value <= 0;
  }
  return false;
};

const describeActive = (entity: HomeAssistantEntitySummary) =>
  entityDomain(entity.entity_id) === "cover" ||
  entityDomain(entity.entity_id) === "binary_sensor" ?
    "open" :
    "on";

const ruleWindowText = (rule: AlertRule) =>
  rule.from && rule.to ? ` (alert between ${rule.from} and ${rule.to})` : "";

/**
 * Everything that should notify now. People, trackers, cameras and locks never
 * do (AU-11: these notices reach every member who can view automation).
 */
export function evaluateAlerts(input: {
  entities: readonly HomeAssistantEntitySummary[];
  rules: readonly AlertRule[];
  timeZone: string;
  now: Date;
}): AlertNotice[] {
  const {now} = input;
  const zone = safeTimeZone(input.timeZone);
  const month = localDay(now, zone).slice(0, 7);
  const entities = input.entities.filter(
    (entity) => !isSensitiveEntity(entity.entity_id),
  );
  const notices: AlertNotice[] = [];
  for (const entity of entities) {
    const name = entityName(entity);
    if (isLeak(entity)) {
      notices.push({
        id: `ha-leak-${slug(entity.entity_id)}-${changedKey(entity)}`,
        category: "automation",
        urgent: true,
        title: `Water leak: ${name}`,
        message: `${name} detected water. Check it now.`,
        sourceType: "ha-leak",
        sourceId: entity.entity_id,
        deepLink: "/automation",
      });
      continue;
    }
    const safety =
      entityDomain(entity.entity_id) === "binary_sensor" ?
        SAFETY_CLASSES[entity.attributes.device_class ?? ""] :
        undefined;
    if (safety && entity.state === "on") {
      notices.push({
        id: `ha-safety-${slug(entity.entity_id)}-${changedKey(entity)}`,
        category: "automation",
        urgent: true,
        title: `${safety}: ${name}`,
        message: `${name} reports: ${safety.toLowerCase()}.`,
        sourceType: "ha-safety",
        sourceId: entity.entity_id,
        deepLink: "/automation",
      });
      continue;
    }
    // AU-16: at most one maintenance reminder per device per month (household
    // zone).
    if (isLowBattery(entity)) {
      const percent = batteryPercent(entity);
      notices.push({
        id: `ha-battery-${slug(entity.entity_id)}-${month}`,
        category: "maintenance",
        urgent: false,
        title: `Replace the battery: ${name}`,
        message:
          percent !== null ?
            `${name} is at ${percent}%. Replace the battery soon.` :
            `${name} reports a low battery. Replace it soon.`,
        sourceType: "ha-battery",
        sourceId: entity.entity_id,
        deepLink: "/maintenance",
      });
      continue;
    }
    if (isFilterDue(entity)) {
      notices.push({
        id: `ha-filter-${slug(entity.entity_id)}-${month}`,
        category: "maintenance",
        urgent: false,
        title: `Replace the filter: ${name}`,
        message: `${name} says the filter needs replacing.`,
        sourceType: "ha-filter",
        sourceId: entity.entity_id,
        deepLink: "/maintenance",
      });
    }
  }
  const byId = new Map(entities.map((entity) => [entity.entity_id, entity]));
  for (const rule of input.rules) {
    const entity = byId.get(rule.entityId);
    if (!entity || !isActive(entity)) continue;
    const minutes = minutesSince(entity, now);
    // Without a change time the duration is unknown: only an "at once" rule may
    // fire.
    if (minutes === null ? rule.minutes > 0 : minutes < rule.minutes) continue;
    if (!inRuleWindow(rule, zone, now)) continue;
    const name = entityName(entity);
    const state = describeActive(entity);
    const window = ruleWindowText(rule);
    notices.push({
      id: `ha-rule-${rule.id}-${changedKey(entity)}`,
      category: "automation",
      urgent: false,
      title: `${name} is ${state}`,
      message:
        minutes !== null && minutes > 0 ?
          `${name} has been ${state} for ${minutes} min${window}.` :
          `${name} is ${state}${window}.`,
      sourceType: "ha-rule",
      sourceId: rule.id,
      deepLink: "/automation",
    });
  }
  return notices;
}
