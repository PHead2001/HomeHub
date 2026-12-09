import 'server-only';

import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/server/firebase-admin';
import { HomeAssistantError, fetchHomeAssistantEntity, fetchHomeAssistantSnapshot, type FetchOptions, type HomeAssistantSnapshot } from '@/lib/server/home-assistant';
import { e2eHomeAssistantTransport } from '@/lib/server/home-assistant-e2e';
import { isSafeScene } from '@/lib/automation/controls';
import { readCredentials } from '@/lib/server/home-assistant-store';
import { SnapshotCache } from '@/lib/automation/snapshot-cache';
import { runHouseholdAlerts } from '@functions/shared/ha-alert-run';

// AU-10: every read of Home Assistant states goes through this cache, so polling pages,
// the dashboard card and several tablets cost at most one request per household every
// 15 s on a server instance. A fresh read also runs the sensor alerts (AU-16, AU-17) as a
// bonus: the scheduled sensor check (functions/src/home-assistant-alerts.ts, AU3-10) runs
// them every few minutes whether or not any screen is open. Both write the same
// notification ids, so whichever sees an event first notifies and the other does nothing.

const cache = new SnapshotCache<HomeAssistantSnapshot>();

export type HouseholdSnapshot = HomeAssistantSnapshot & { fetchedAt: number };

/**
 * Runs the household's alerts over fresh states (functions/src/shared/ha-alert-run.ts: each
 * notice written once under a deterministic id). Never throws: a failed write must not fail a read.
 */
export const runAlerts = async (householdId: string, snapshot: HomeAssistantSnapshot, now = new Date()) => {
  try {
    return await runHouseholdAlerts(adminDb, householdId, snapshot.entities, now, Timestamp);
  } catch (error) {
    console.error('Home Assistant alerts failed', error instanceof Error ? error.message : String(error));
    return 0;
  }
};

/**
 * The transport the state reads use when set. Tests only: a server test points it at a fake Home
 * Assistant (AU3-6). Production leaves it unset: the address-pinned transport (or, in the
 * emulator-only e2e mode, the e2e fake for its one address).
 */
export const snapshotTransport: { options?: FetchOptions } = {};

/**
 * The household's states, from the cache when fresh enough (`maxAgeMs`: at most that old, for a
 * tablet confirming its own command, AU3-6); throws HomeAssistantError when not connected.
 */
export const householdSnapshot = async (householdId: string, options: { maxAgeMs?: number } = {}): Promise<HouseholdSnapshot> => {
  const credentials = await readCredentials(householdId);
  if (!credentials) throw new HomeAssistantError('Home Assistant is not connected yet.');
  const transport = snapshotTransport.options ?? e2eHomeAssistantTransport(credentials.url);
  const result = await cache.get(householdId, credentials.version, () => fetchHomeAssistantSnapshot(credentials.url, credentials.token, transport), options.maxAgeMs);
  if (result.fresh) await runAlerts(householdId, result.value);
  return { ...result.value, fetchedAt: result.fetchedAt };
};

/** After a control or a disconnect: the next read asks Home Assistant again. */
export const forgetSnapshot = (householdId: string) => cache.invalidate(householdId);

export const SCENE_NOT_SAFE = 'HomeHub only runs scenes made of lights and fans.';
export const SCENE_UNCONFIRMED = 'HomeHub could not check this scene with Home Assistant right now, so it did not run it. Try again in a moment.';

/**
 * Audit 3 HH-02: right before a scene runs, asks Home Assistant for that scene now (never the
 * 15-second snapshot cache) and refuses unless it lists what it sets and every member is a light
 * or a fan (`isSafeScene`). Fails closed: no answer, an error, a missing scene or one that does
 * not say what it sets is refused. A scene edited in Home Assistant to add a lock is therefore
 * refused even while the cached snapshot still shows the old, safe version. What remains is the
 * gap between this read and the command itself (Home Assistant has no conditional scene call),
 * kept as short as one request.
 */
export const confirmSceneSafeNow = async (
  credentials: { url: string; token: string },
  entityId: string,
  fetchEntity: typeof fetchHomeAssistantEntity = fetchHomeAssistantEntity,
): Promise<void> => {
  let entity;
  try {
    entity = await fetchEntity(credentials.url, credentials.token, entityId);
  } catch (error) {
    console.error('Scene check failed', error instanceof HomeAssistantError ? error.userMessage : error instanceof Error ? error.message : String(error));
    throw new HomeAssistantError(SCENE_UNCONFIRMED);
  }
  if (!isSafeScene(entity ?? undefined)) throw new HomeAssistantError(SCENE_NOT_SAFE);
};
