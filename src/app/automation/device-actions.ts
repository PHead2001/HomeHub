'use server';

import { timeServerAction } from '@/lib/server/action-timing';
import { DeviceActionError } from '@/lib/server/device-errors';
import { controlFromTablet, readRoomControlsFromTablet, RoomControlRefusal, type RoomCommandResult, type RoomControlsView } from '@/lib/server/device-automation';
import { clientAddress, trustedProxyHopsFromEnv, UNKNOWN_CLIENT } from '@/lib/devices/client-address';
import type { DeviceRefusal } from '@/lib/devices/action-policy';
import type { ControlSettings } from '@/lib/automation/controls';

// Room controls a registered wall tablet calls with its own ID token (docs/modules/devices/README.md,
// "Room controls"; audit 3 AU3-6). Each passes the device action gate; results carry a refusal
// code from section 8.5 that the tablet turns into copy (`deviceRefusalResponse`), and, for Home
// Assistant's own answers, the words to show. Logic: src/lib/server/device-automation.ts. The
// personal Automation page's actions (./actions.ts) still refuse a tablet's token.

export type RoomControlsDeviceResult<T> = { ok: true; data: T } | { ok: false; code: DeviceRefusal; retryAfterSec?: number; message?: string };

const requestAddress = async (): Promise<string> => {
  try {
    // Loaded here: the module is also imported outside a request (tests).
    const { headers } = await import('next/headers');
    return clientAddress(await headers(), trustedProxyHopsFromEnv(process.env.HOMEHUB_TRUSTED_PROXY_HOPS));
  } catch {
    return UNKNOWN_CLIENT;
  }
};

// Each call logs one timing line (PF-7, `timeServerAction`) as `automation.<exported action>`.
const run = async <T>(action: string, label: string, work: (address: string) => Promise<T>): Promise<RoomControlsDeviceResult<T>> => timeServerAction(`automation.${action}`, async (): Promise<RoomControlsDeviceResult<T>> => {
  try {
    return { ok: true, data: JSON.parse(JSON.stringify(await work(await requestAddress()))) as T };
  } catch (error) {
    if (error instanceof RoomControlRefusal) return { ok: false, code: error.code, message: error.userMessage };
    if (error instanceof DeviceActionError) {
      return { ok: false, code: error.code, ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}) };
    }
    console.error(`${label} failed`, error instanceof Error ? error.message : String(error));
    return { ok: false, code: 'failed' };
  }
});

/** `controls.read`: the tablet's Room controls and house marks (the tablet itself, no person); `confirm` after its own command. */
export async function readRoomControlsFromTabletAction(input: { idToken: string; householdId: string; confirm?: true }) {
  return run<RoomControlsView>('readRoomControlsFromTabletAction', 'Tablet room controls read', (address) => readRoomControlsFromTablet(input, { clientAddress: address }));
}

/** `controls.switch` / `controls.scene`: one command for the person chosen in "Who's here?". */
export async function controlFromTabletAction(input: {
  idToken: string;
  householdId: string;
  actorUid: string;
  pinSessionId?: string;
  opId: string;
  entityId: string;
  desired: 'on' | 'off';
  settings?: ControlSettings;
}) {
  return run<RoomCommandResult>('controlFromTabletAction', 'Tablet room control', (address) => controlFromTablet(input, { clientAddress: address }));
}
