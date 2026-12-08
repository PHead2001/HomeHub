'use server';

import { timeServerAction } from '@/lib/server/action-timing';
import { DeviceActionError } from '@/lib/server/device-errors';
import {
  completeChoreFromTablet,
  createChoreFromTablet,
  takeChoreFromTablet,
  tickChoreStepFromTablet,
  undoChoreCompletionFromTablet,
  undoCreateChoreFromTablet,
  undoTickChoreStepFromTablet,
  undoTakeChoreFromTablet,
  type DeviceChoreRequest,
} from '@/lib/server/device-chores';
import { clientAddress, trustedProxyHopsFromEnv, UNKNOWN_CLIENT } from '@/lib/devices/client-address';
import type { DeviceRefusal } from '@/lib/devices/action-policy';

// Chore actions a registered wall tablet calls with its own ID token and the selected
// person (docs/modules/devices/README.md, "Device actions"). Each passes the device action
// gate; results carry a refusal code from section 8.5 that the tablet turns into copy.

export type ChoreDeviceResult<T> = { ok: true; data: T } | { ok: false; code: DeviceRefusal; retryAfterSec?: number };

const requestAddress = async (): Promise<string> => {
  try {
    // Loaded here: the module is also imported outside a request (tests).
    const { headers } = await import('next/headers');
    return clientAddress(await headers(), trustedProxyHopsFromEnv(process.env.HOMEHUB_TRUSTED_PROXY_HOPS));
  } catch {
    return UNKNOWN_CLIENT;
  }
};

// Each call logs one timing line (PF-7, `timeServerAction`) as `chores.<exported action>`.
const run = async <T>(action: string, label: string, work: (address: string) => Promise<T>): Promise<ChoreDeviceResult<T>> => timeServerAction(`chores.${action}`, async (): Promise<ChoreDeviceResult<T>> => {
  try {
    return { ok: true, data: JSON.parse(JSON.stringify(await work(await requestAddress()))) as T };
  } catch (error) {
    if (error instanceof DeviceActionError) {
      return { ok: false, code: error.code, ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}) };
    }
    console.error(`${label} failed`, error instanceof Error ? error.message : String(error));
    return { ok: false, code: 'failed' };
  }
});

type Request = { idToken: string; householdId: string; actorUid: string; pinSessionId?: string; opId: string; queued?: { createdAt: string; generation: number } };

export async function completeChoreFromTabletAction(input: Request & { choreId: string }) {
  return run('completeChoreFromTabletAction', 'Tablet chore completion', clientAddressValue => completeChoreFromTablet(input as DeviceChoreRequest & { choreId: unknown }, { clientAddress: clientAddressValue }));
}

export async function undoChoreCompletionFromTabletAction(input: Request) {
  return run('undoChoreCompletionFromTabletAction', 'Tablet chore completion Undo', clientAddressValue => undoChoreCompletionFromTablet(input, { clientAddress: clientAddressValue }));
}

export async function takeChoreFromTabletAction(input: Request & { choreId: string }) {
  return run('takeChoreFromTabletAction', 'Tablet chore take', clientAddressValue => takeChoreFromTablet(input as DeviceChoreRequest & { choreId: unknown }, { clientAddress: clientAddressValue }));
}

export async function tickChoreStepFromTabletAction(input: Request & { choreId: string; step: string; done: boolean }) {
  return run('tickChoreStepFromTabletAction', 'Tablet chore step', clientAddressValue => tickChoreStepFromTablet(input as DeviceChoreRequest & { choreId: unknown; step: unknown; done: unknown }, { clientAddress: clientAddressValue }));
}

export async function undoTickChoreStepFromTabletAction(input: Request) {
  return run('undoTickChoreStepFromTabletAction', 'Tablet chore step Undo', clientAddressValue => undoTickChoreStepFromTablet(input, { clientAddress: clientAddressValue }));
}

export async function createChoreFromTabletAction(input: Request & { chore: { task: string; roomId: string; day: string; assignee: { kind: 'none' } | { kind: 'actor' } | { kind: 'member'; uid: string } } }) {
  return run('createChoreFromTabletAction', 'Tablet chore add', clientAddressValue => createChoreFromTablet(input as DeviceChoreRequest & { chore: unknown }, { clientAddress: clientAddressValue }));
}

export async function undoCreateChoreFromTabletAction(input: Request) {
  return run('undoCreateChoreFromTabletAction', 'Tablet chore add Undo', clientAddressValue => undoCreateChoreFromTablet(input, { clientAddress: clientAddressValue }));
}

export async function undoTakeChoreFromTabletAction(input: Request) {
  return run('undoTakeChoreFromTabletAction', 'Tablet chore take Undo', clientAddressValue => undoTakeChoreFromTablet(input, { clientAddress: clientAddressValue }));
}
