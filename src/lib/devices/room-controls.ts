// Room controls on a registered wall tablet (audit 3 AU3-6; owner decision OD-9e;
// docs/modules/devices/README.md, "Room controls"). Pure: the server builds the tablet's list with
// `roomControlCatalogue` and checks every command against the same list (`catalogueEntry`), so the
// tablet can switch only what it is shown; the tablet uses the display helpers.
//
// What is listed: lights, fans and scenes made only of lights and fans (`controlFor`, the
// Automation page's safe list), placed in the tablet's room or pinned as household favourites,
// nothing else. Locks, alarms, garage doors, covers, cameras, switches and scripts are never
// listed, whatever the room or favourites say.

import { controlFor, fanFeatures, lightFeatures, settingsFit, type ControlSettings, type LightFeatures } from '@/lib/automation/controls';
import { entityDomain, entityName, isSensitiveEntity, type HomeAssistantEntitySummary } from '@/lib/automation/entities';

export type RoomControlKind = 'light' | 'fan' | 'scene';

export type RoomControl = {
  entityId: string;
  name: string;
  kind: RoomControlKind;
  /** `room`: placed in the tablet's room; `favorite`: a household favourite placed elsewhere or nowhere. */
  group: 'room' | 'favorite';
  /** Lights and fans: on or off as Home Assistant last said; scenes: null. */
  on: boolean | null;
  /** Lights: brightness now (1-100 %) while on, null when off or not dimmable. */
  brightnessPct: number | null;
  /** Lights: colour temperature now (kelvin), when the bulb has one. */
  colorTempKelvin: number | null;
  /** Lights: what the bulb supports (no slider without a dimmable bulb). */
  light: LightFeatures | null;
  /** Fans: speeds (with the step between them) or on and off only. */
  fan: { speeds: boolean; step: number } | null;
  /** Fans with speeds: the speed now (0-100 %). */
  percentage: number | null;
};

const KIND_ORDER: Record<RoomControlKind, number> = { light: 0, fan: 1, scene: 2 };

const roundIn = (value: unknown, min: number, max: number): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : null;

/** One entity as a room control, or null when it is not on the safe list (or not available). */
export function roomControlOf(entity: HomeAssistantEntitySummary, group: RoomControl['group']): RoomControl | null {
  if (isSensitiveEntity(entity.entity_id)) return null;
  const control = controlFor(entity);
  if (!control) return null;
  const kind = entityDomain(entity.entity_id) as RoomControlKind;
  if (control.kind === 'scene') {
    return { entityId: entity.entity_id, name: entityName(entity), kind, group, on: null, brightnessPct: null, colorTempKelvin: null, light: null, fan: null, percentage: null };
  }
  const light = kind === 'light' ? lightFeatures(entity) : null;
  const fan = kind === 'fan' ? fanFeatures(entity) : null;
  const brightness = roundIn(entity.attributes.brightness, 0, 255);
  return {
    entityId: entity.entity_id,
    name: entityName(entity),
    kind,
    group,
    on: control.on,
    brightnessPct: light?.dimmable && control.on && brightness !== null ? Math.max(1, Math.round((brightness / 255) * 100)) : null,
    colorTempKelvin: light?.colorTemp ? roundIn(entity.attributes.color_temp_kelvin, light.colorTemp.min, light.colorTemp.max) : null,
    light,
    fan,
    percentage: fan?.speeds ? roundIn(entity.attributes.percentage, 0, 100) : null,
  };
}

/**
 * The tablet's controls: the devices placed in its room first (lights, then fans, then scenes,
 * each by name), then the household's favourites placed elsewhere, in the order they were pinned.
 * `roomId` null (the tablet's room matches no chore room): favourites only.
 */
export function roomControlCatalogue(
  entities: readonly HomeAssistantEntitySummary[],
  config: { favorites: readonly string[]; rooms: Readonly<Record<string, string>> },
  roomId: string | null,
): RoomControl[] {
  const byId = new Map(entities.map((entity) => [entity.entity_id, entity]));
  const room: RoomControl[] = [];
  if (roomId) {
    for (const [entityId, placed] of Object.entries(config.rooms)) {
      if (placed !== roomId) continue;
      const entity = byId.get(entityId);
      const control = entity ? roomControlOf(entity, 'room') : null;
      if (control) room.push(control);
    }
  }
  room.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name));
  const listed = new Set(room.map((control) => control.entityId));
  const favorites: RoomControl[] = [];
  for (const entityId of config.favorites) {
    if (listed.has(entityId)) continue;
    const entity = byId.get(entityId);
    const control = entity ? roomControlOf(entity, 'favorite') : null;
    if (control) {
      favorites.push(control);
      listed.add(entityId);
    }
  }
  return [...room, ...favorites];
}

/** The catalogue entry a command names, or null: a tablet can switch only what it is shown. */
export const catalogueEntry = (catalogue: readonly RoomControl[], entityId: unknown): RoomControl | null =>
  (typeof entityId === 'string' ? catalogue.find((control) => control.entityId === entityId) ?? null : null);

/**
 * The server's check of a tablet command against what the tablet is shown: the entity is in its
 * catalogue, the capability matches (scenes through `controls.scene`, lights and fans through
 * `controls.switch`) and the settings fit the device (`settingsFit`: no brightness for a bulb
 * that cannot dim, no speed for a fan without speeds).
 */
export function commandAllowed(
  catalogue: readonly RoomControl[],
  entity: HomeAssistantEntitySummary | undefined,
  command: { capability: 'controls.switch' | 'controls.scene'; entityId: unknown; settings?: ControlSettings },
): boolean {
  const entry = catalogueEntry(catalogue, command.entityId);
  if (!entry || !entity || entity.entity_id !== entry.entityId) return false;
  if ((entry.kind === 'scene') !== (command.capability === 'controls.scene')) return false;
  return settingsFit(entity, command.settings);
}

// --- Tablet display -----------------------------------------------------------

/**
 * What a control shows while a command is out (AU3-6 responsiveness): `pending` from the tap
 * until the server answers, `sent` once it has answered until a read taken after the command
 * agrees, then `confirmed` (the read's state is shown again). A read taken before the command
 * (another server instance's cache) neither confirms nor refutes it.
 */
export type PendingCommand = {
  entityId: string;
  /** What the person asked for. */
  desired: 'on' | 'off';
  settings?: ControlSettings;
  phase: 'pending' | 'sent';
  /** Server time the command was answered (ms), once it has been. */
  sentAt: number | null;
  /** Device time of the tap, for the no-answer timeout. */
  startedAt: number;
};

/**
 * How far a read value may be from the one asked for and still confirm it: Home Assistant keeps a
 * light's brightness on a 0-255 scale (so a percentage comes back rounded), may move a colour
 * temperature to the nearest one the bulb has, and keeps a fan's speed as it was sent.
 */
const SETTING_TOLERANCE = { brightnessPct: 2, colorTempKelvin: 100, percentage: 1 } as const;

/** Does the read show every setting the command asked for (within the tolerance)? null: it shows no value to compare. */
const settingsShown = (settings: ControlSettings | undefined, control: RoomControl): boolean | null => {
  if (!settings) return true;
  let unreadable = false;
  for (const key of ['brightnessPct', 'colorTempKelvin', 'percentage'] as const) {
    const asked = settings[key];
    if (asked === undefined) continue;
    const read = control[key];
    if (read === null) {
      unreadable = true;
      continue;
    }
    if (Math.abs(read - asked) > SETTING_TOLERANCE[key]) return false;
  }
  return unreadable ? null : true;
};

/**
 * Does a fresh read settle a pending command? `confirmed`: the read was taken after the server
 * answered and shows what was asked, on or off and every setting sent (brightness, colour
 * temperature, speed, within `SETTING_TOLERANCE`); `refuted`: taken after it and shows otherwise;
 * `unknown`: the read is older than the command (or it has not been answered yet), or it shows no
 * value for a setting that was sent.
 */
export function settleCommand(pending: PendingCommand, control: RoomControl | undefined, fetchedAt: number): 'confirmed' | 'refuted' | 'unknown' {
  if (pending.phase !== 'sent' || pending.sentAt === null || fetchedAt < pending.sentAt) return 'unknown';
  if (!control) return 'refuted';
  if (control.kind === 'scene') return 'confirmed';
  if ((control.on === true) !== (pending.desired === 'on')) return 'refuted';
  if (pending.desired === 'off') return 'confirmed';
  const shown = settingsShown(pending.settings, control);
  return shown === null ? 'unknown' : shown ? 'confirmed' : 'refuted';
}

/**
 * The list a tablet keeps after a read (AU3-6): a connected read that failed (Home Assistant timed
 * out or refused the token: no controls, a `problem`) keeps the last good list and house marks
 * and shows the new problem; any other read replaces what was there.
 */
export function keepLastGoodRead<V extends { connected: false } | { connected: true; problem: string | null; fetchedAt: number | null }>(previous: V | null, next: V): V {
  if (next.connected && next.problem !== null && previous?.connected) return { ...previous, problem: next.problem };
  return next;
}

/** The confirm reads' schedule after a command is answered (ms to wait before each). */
export const CONFIRM_DELAYS_MS = [600, 1_500, 3_000, 5_000] as const;

/**
 * The tablet's confirm loop for one answered command (AU3-6): reads on `CONFIRM_DELAYS_MS` until a
 * read taken after the command settles it. A disagreeing read refutes only on the last try (a
 * device can take a moment). `superseded`: a newer command for the same device was made meanwhile
 * (`isCurrent` false), so this one stops at once and says nothing (its `desired` is obsolete).
 */
export async function confirmCommand(
  command: PendingCommand,
  io: {
    read: () => Promise<{ controls: readonly RoomControl[]; fetchedAt: number | null } | null>;
    wait: (ms: number) => Promise<void>;
    isCurrent: () => boolean;
    delays?: readonly number[];
  },
): Promise<{ verdict: 'confirmed' | 'refuted' | 'unknown' | 'superseded'; control?: RoomControl }> {
  const delays = io.delays ?? CONFIRM_DELAYS_MS;
  for (let index = 0; index < delays.length; index++) {
    await io.wait(delays[index]);
    if (!io.isCurrent()) return { verdict: 'superseded' };
    const latest = await io.read();
    if (!io.isCurrent()) return { verdict: 'superseded' };
    if (!latest || latest.fetchedAt === null) continue;
    const control = latest.controls.find((entry) => entry.entityId === command.entityId);
    const verdict = settleCommand(command, control, latest.fetchedAt);
    if (verdict === 'unknown') continue;
    if (verdict === 'refuted' && index < delays.length - 1) continue;
    return { verdict, control };
  }
  return { verdict: 'unknown' };
}

/** The state a control shows: the asked-for state while a command is pending or sent, else the read. */
export function shownState(control: RoomControl, pending: PendingCommand | undefined): { on: boolean | null; brightnessPct: number | null; colorTempKelvin: number | null; percentage: number | null } {
  const base = { on: control.on, brightnessPct: control.brightnessPct, colorTempKelvin: control.colorTempKelvin, percentage: control.percentage };
  if (!pending || control.kind === 'scene') return base;
  const on = pending.desired === 'on';
  return {
    on,
    brightnessPct: on ? pending.settings?.brightnessPct ?? base.brightnessPct ?? (control.light?.dimmable ? 100 : null) : null,
    colorTempKelvin: pending.settings?.colorTempKelvin ?? base.colorTempKelvin,
    percentage: control.fan?.speeds ? (on ? pending.settings?.percentage ?? base.percentage : 0) : null,
  };
}

/**
 * A fan speed snapped to the fan's step, as a whole percentage (1-100): the command path accepts
 * whole percentages only, and a step such as 33.33 would otherwise give 33.33 and 66.66.
 */
export const snapPercentage = (value: number, step: number): number => {
  const size = step >= 1 && step <= 100 ? step : 1;
  return Math.min(100, Math.max(1, Math.round(size), Math.round(Math.round(value / size) * size)));
};

/**
 * Runs a device's commands one after another (AU3-6): each command for a key starts only once the
 * one before it has been sent and answered, so two quick taps (on, then off) reach Home Assistant
 * in the order they were made, whatever each one's checks cost on the server. A task can `keep` a
 * promise to hold the next one back after it returns (a request still out after the tablet stopped
 * waiting for its answer). A failed task never blocks the next.
 */
export function createKeyedSerializer() {
  const tails = new Map<string, Promise<void>>();
  return <T>(key: string, task: (keep: (promise: Promise<unknown>) => void) => Promise<T>): Promise<T> => {
    const kept: Promise<unknown>[] = [];
    const run = (tails.get(key) ?? Promise.resolve()).then(() => task((promise) => { kept.push(promise); }));
    const settle = () => Promise.all(kept.map((promise) => promise.catch(() => undefined))).then(() => undefined);
    const tail = run.then(settle, settle);
    tails.set(key, tail);
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

/** How long a request the tablet stopped waiting for may still hold its device's next command back. */
export const COMMAND_HOLD_MS = 30_000;

/**
 * A slider's edit state (AU3-6): a commit (finger lifted, key released, a pause while dragging)
 * sends a value only when the person changed it since the last commit. Clicking the thumb where it
 * is, or moving focus with the keyboard, sends nothing; and a value the read brings in (another
 * phone or the wall switch changed it) replaces the slider's own when nothing is being edited, so
 * an untouched slider never sends an old value back.
 */
export function createSliderEdit(initial: number) {
  let value = initial;
  let edited = false;
  return {
    /** The person moved the slider. */
    change(next: number) {
      value = next;
      edited = true;
    },
    /** The read's value, taken only while nothing is being edited. */
    sync(next: number) {
      if (!edited) value = next;
    },
    /** The value to send, or null when nothing was edited since the last commit. */
    commit(): number | null {
      if (!edited) return null;
      edited = false;
      return value;
    },
  };
}

/**
 * Coalesces a slider's changes (AU3-6): one send at a time per control, and while one is out only
 * the latest value waits; earlier ones are dropped, never sent. With `merge`, a new value is merged
 * into the waiting one instead of replacing it (a light's brightness and warmth sliders share one
 * sender: brightness 70 waiting, then warmth 4000, sends both). Resolves when the value pushed (or
 * a later one that replaced it) has been sent. `cancel` drops the waiting value: the tablet calls
 * it before a switch on or off, so an older slider value never turns a device back on after it.
 * `close` drops the waiting value and ignores every later one: the view calls it when it closes,
 * so a sender left behind never starts another command.
 */
export function createLatestSender<T>(send: (value: T) => Promise<void>, merge?: (waiting: T, next: T) => T): ((value: T) => Promise<void>) & { cancel: () => void; close: () => void } {
  let inflight: Promise<void> | null = null;
  let waiting: { value: T } | null = null;
  const drain = async (): Promise<void> => {
    while (waiting) {
      const { value } = waiting;
      waiting = null;
      try {
        await send(value);
      } catch {
        // A failed send is reported by the sender; the next value still goes.
      }
    }
    inflight = null;
  };
  let closed = false;
  const push = (value: T) => {
    if (closed) return inflight ?? Promise.resolve();
    waiting = { value: waiting && merge ? merge(waiting.value, value) : value };
    if (!inflight) inflight = drain();
    return inflight;
  };
  return Object.assign(push, {
    cancel: () => { waiting = null; },
    close: () => { closed = true; waiting = null; },
  });
}

/**
 * A tablet's confirm reads after its own command (`controls.read` with `confirm: true`) take a
 * Home Assistant read at most this old instead of the shared 15-second one, so a read taken while
 * a light was still changing cannot stand for the whole confirm window. At most one Home Assistant
 * read a second per household (server instance) for them.
 */
export const CONFIRM_READ_MAX_AGE_MS = 1_000;

/** How long a command may go unanswered before the tablet reads the state again to see what happened. */
export const COMMAND_TIMEOUT_MS = 8_000;
/** The list is read again this often while Room controls (or Home, for the house marks) is on screen. */
export const ROOM_CONTROLS_REFRESH_MS = 30_000;
