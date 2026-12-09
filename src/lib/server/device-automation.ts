import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { readDeviceSettings } from '@/lib/devices/settings';
import { CONFIRM_READ_MAX_AGE_MS, commandAllowed, roomControlCatalogue, type RoomControl } from '@/lib/devices/room-controls';
import { controlService, type ControlSettings } from '@/lib/automation/controls';
import { houseDevices, type RoomDevices } from '@/lib/automation/home-status';
import { authorizeDeviceAction, DEVICE_REQUEST_MAX_BYTES, deviceRecordRef, householdRefOf, type DeviceAuthority } from '@/lib/server/device-gate';
import { DeviceActionError } from '@/lib/server/device-errors';
import { opRef, type DeviceOpReplay } from '@/lib/server/device-ops';
import { HomeAssistantError } from '@/lib/server/home-assistant';
import { readConfig, readConnectedUrl } from '@/lib/server/home-assistant-store';
import { householdSnapshot } from '@/lib/server/home-assistant-snapshot';
import { CONTROL_BUDGET_UNCHECKED, CONTROL_RATE_LIMITED, controlEntityAs } from '@/lib/server/home-assistant-control';
import type { DeviceRefusal } from '@/lib/devices/action-policy';

// Room controls on a registered wall tablet (audit 3 AU3-6; owner decision OD-9e;
// docs/modules/devices/README.md, "Room controls"). Two device actions:
//
// - `controls.read` (the tablet itself, no person): what the Room controls section lists (the
//   tablet's room's and the household's favourite lights, fans and safe scenes,
//   `roomControlCatalogue`) and the house marks for its Home view, from the household's one cached
//   Home Assistant read (`householdSnapshot`, AU-10). Only when the Room controls section is on.
// - `controls.switch` and `controls.scene` (the person chosen in "Who's here?", face level, their
//   own automation.control): one command through the shared control operation
//   (`controlEntityAs`: the light, fan and scene allowlist, the durable interactive budgets of
//   HH-09, the scene check with Home Assistant right before it runs of HH-02, then the command).
//   The command must name something the tablet is shown (its catalogue, read now), with settings
//   the device supports. Before the command is sent, one transaction re-runs the gate's checks
//   (device, household, the person and their permission, the section; HH-03) and writes the op
//   ledger entry, so a retry with the same opId is answered from the ledger and never sent twice;
//   if Home Assistant then refuses, the entry is removed so a retry can send it. Never queued.

/** A refusal with words for the tablet (a Home Assistant answer, a spent budget, an unlisted device). */
export class RoomControlRefusal extends Error {
  constructor(readonly code: DeviceRefusal, readonly userMessage: string) {
    super(userMessage);
    this.name = 'RoomControlRefusal';
  }
}

export const NOT_LISTED = "That isn't one of this tablet's room controls any more.";

type Deps = {
  /** The server clock (the real time unless a test injects one). */
  clock?: () => Date;
  clientAddress?: string;
  /** Tests only: the shared control operation's dependencies (budgets, transport). */
  control?: Parameters<typeof controlEntityAs>[1];
};

/** Folds a room name for matching, as the tablet's chores do (`tabletRoomOf`). */
const roomKey = (name: string | null | undefined) => (name ?? '').trim().toLocaleLowerCase();

/** The chore room the tablet is in: its record's room name matched to the household's rooms, or null. */
const tabletRoom = async (householdId: string, deviceId: string): Promise<{ id: string; name: string } | null> => {
  const householdRef = householdRefOf(householdId);
  const [record, rooms] = await Promise.all([deviceRecordRef(householdRef, deviceId).get(), householdRef.collection('rooms').get()]);
  const key = roomKey(readDeviceSettings(record.data()).room);
  if (!key) return null;
  const match = rooms.docs.find((doc) => roomKey(doc.get('name')) === key);
  return match ? { id: match.id, name: String(match.get('name')).trim() } : null;
};

export type RoomControlsView =
  | { connected: false }
  | {
    connected: true;
    /** The chore room the tablet's room name matched, or null (favourites only). */
    room: { id: string; name: string } | null;
    controls: RoomControl[];
    /** AU-13's house marks by chore room id, for the tablet's Home view. */
    house: Record<string, RoomDevices>;
    /** Server time of the Home Assistant read (ms), or null when it failed. */
    fetchedAt: number | null;
    /** Why Home Assistant could not be read right now (the last list is kept by the tablet). */
    problem: string | null;
  };

const readShape = (input: unknown) => {
  if (!input || typeof input !== 'object' || exceedsPayloadBudget(input, DEVICE_REQUEST_MAX_BYTES)) throw new DeviceActionError('invalid_input');
  // Never replayed from the offline queue.
  if ((input as { queued?: unknown }).queued !== undefined) throw new DeviceActionError('invalid_input');
};

/**
 * `controls.read`: the tablet's Room controls and house marks. `confirm: true` (the tablet
 * confirming its own command) takes a Home Assistant read at most `CONFIRM_READ_MAX_AGE_MS` old.
 */
export async function readRoomControlsFromTablet(input: { idToken: unknown; householdId: unknown; confirm?: unknown; queued?: unknown }, options: Deps = {}): Promise<RoomControlsView> {
  readShape(input);
  if (input.confirm !== undefined && input.confirm !== true) throw new DeviceActionError('invalid_input');
  const authority = await authorizeDeviceAction({ idToken: input.idToken as string, householdId: input.householdId as string, capability: 'controls.read' }, { clientAddress: options.clientAddress, clock: options.clock });
  const householdId = authority.householdId;
  if (!(await readConnectedUrl(householdId))) return { connected: false };
  const room = await tabletRoom(householdId, authority.deviceId);
  try {
    const [snapshot, config] = await Promise.all([householdSnapshot(householdId, input.confirm === true ? { maxAgeMs: CONFIRM_READ_MAX_AGE_MS } : {}), readConfig(householdId)]);
    return {
      connected: true,
      room,
      controls: roomControlCatalogue(snapshot.entities, config, room?.id ?? null),
      house: houseDevices(snapshot.entities, config.rooms),
      fetchedAt: snapshot.fetchedAt,
      problem: null,
    };
  } catch (error) {
    if (!(error instanceof HomeAssistantError)) throw error;
    return { connected: true, room, controls: [], house: {}, fetchedAt: null, problem: error.userMessage };
  }
}

export type RoomCommandRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  opId: unknown;
  entityId: unknown;
  desired: unknown;
  settings?: unknown;
  /** Never sent by the tablet: a command is never queued (refused when present). */
  queued?: unknown;
};

export type RoomCommandResult = {
  entityId: string;
  desired: 'on' | 'off';
  /** Server time Home Assistant answered the command (ms): a state read started after it can confirm it. */
  sentAt: number;
  level: 'face' | 'pin';
  /** This opId was already applied: nothing was sent again. */
  replayed?: true;
};

const SETTING_KEYS = ['brightnessPct', 'colorTempKelvin', 'percentage'] as const;

/** The settings as sent, when they are a plain object of the three known keys (values checked by `controlService`). */
const readSettings = (value: unknown): ControlSettings | undefined | null => {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((key) => (SETTING_KEYS as readonly string[]).includes(key))) return null;
  return value as ControlSettings;
};

class Replayed extends Error {
  constructor(readonly replay: DeviceOpReplay) {
    super('replayed');
  }
}

/** A replay's answer: the stored command, timed now (a read from now on reflects the original). */
const replayResult = (replay: DeviceOpReplay, authority: DeviceAuthority, now: number): RoomCommandResult => ({
  ...(replay.summary as Omit<RoomCommandResult, 'level' | 'replayed' | 'sentAt'>),
  sentAt: now,
  level: authority.level === 'pin' ? 'pin' : 'face',
  replayed: true,
});

/**
 * `controls.switch` (a light or fan on or off, with brightness, colour temperature or speed) and
 * `controls.scene` (a scene made only of lights and fans). Refusals: the gate's
 * `DeviceActionError` codes; `invalid_input` for a malformed command (nothing is read);
 * `RoomControlRefusal` with words for a device the tablet does not list (or settings it does not
 * support), a spent or unchecked budget, an unsafe or unconfirmed scene and Home Assistant's own
 * failures.
 */
export async function controlFromTablet(input: RoomCommandRequest, options: Deps = {}): Promise<RoomCommandResult> {
  readShape(input);
  const settings = readSettings(input.settings);
  if (settings === null || !controlService(input.entityId, input.desired, settings)) throw new DeviceActionError('invalid_input');
  const entityId = input.entityId as string;
  const desired = input.desired as 'on' | 'off';
  const capability = entityId.startsWith('scene.') ? 'controls.scene' as const : 'controls.switch' as const;
  const authority = await authorizeDeviceAction({
    idToken: input.idToken as string,
    householdId: input.householdId as string,
    capability,
    actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
    pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
    opId: typeof input.opId === 'string' ? input.opId : undefined,
  }, { clientAddress: options.clientAddress, clock: options.clock });
  const householdId = authority.householdId;
  const householdRef = householdRefOf(householdId);

  // A retry of an opId already applied: the stored answer, nothing sent.
  const first = await adminDb.runTransaction((tx) => authority.hooks.precheck(tx));
  const clock = options.clock ?? (() => new Date());
  if (first.replay) return replayResult(first.replay, authority, clock().getTime());

  // Only what this tablet lists, as Home Assistant describes it now (the shared 15-second read).
  let entities;
  try {
    const [snapshot, config, room] = await Promise.all([householdSnapshot(householdId), readConfig(householdId), tabletRoom(householdId, authority.deviceId)]);
    const catalogue = roomControlCatalogue(snapshot.entities, config, room?.id ?? null);
    entities = snapshot.entities;
    if (!commandAllowed(catalogue, entities.find((entity) => entity.entity_id === entityId), { capability, entityId, settings })) {
      throw new RoomControlRefusal('invalid_input', NOT_LISTED);
    }
  } catch (error) {
    if (error instanceof HomeAssistantError) throw new RoomControlRefusal('failed', error.userMessage);
    throw error;
  }

  const summary = { entityId, desired, ...(settings ? { settings } : {}) };
  let recorded = false;
  try {
    await controlEntityAs({
      householdId,
      actorKey: authority.actor!.uid,
      channel: 'interactive',
      entityId,
      desired,
      settings,
      // HH-03: right before the command, the gate's checks again in one transaction (the device,
      // the household, the person, their permission, the section), and the op ledger entry, so a
      // concurrent retry of this opId is answered from the ledger instead of sending twice.
      recheck: async () => {
        const replay = await adminDb.runTransaction(async (tx) => {
          const check = await authority.hooks.precheck(tx);
          if (check.replay) return check.replay;
          authority.hooks.finalize(tx, { targetPath: `households/${householdId}/home-assistant/${entityId}`, summary, targetName: null });
          return null;
        });
        if (replay) throw new Replayed(replay);
        recorded = true;
      },
    }, options.control);
  } catch (error) {
    if (error instanceof Replayed) return replayResult(error.replay, authority, clock().getTime());
    // Not sent (or Home Assistant refused it): a retry with this opId may send it.
    if (recorded && authority.opId) await opRef(householdRef, authority.deviceId, authority.opId).delete().catch(() => undefined);
    if (error instanceof HomeAssistantError) {
      if (error.userMessage === CONTROL_RATE_LIMITED) throw new RoomControlRefusal('rate_limited', error.userMessage);
      if (error.userMessage === CONTROL_BUDGET_UNCHECKED) throw new RoomControlRefusal('unavailable', error.userMessage);
      throw new RoomControlRefusal('failed', error.userMessage);
    }
    throw error;
  }
  // Home Assistant has answered: a state read that starts from now on shows the command's effect.
  return { entityId, desired, sentAt: clock().getTime(), level: authority.level === 'pin' ? 'pin' : 'face' };
}
