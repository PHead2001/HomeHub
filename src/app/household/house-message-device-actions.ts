'use server';

import { DeviceActionError } from '@/lib/server/device-errors';
import { postHouseMessageFromTablet } from '@/lib/server/device-house';
import type { HouseMessageResult } from '@/lib/server/house-announcements';
import { clientAddress, trustedProxyHopsFromEnv, UNKNOWN_CLIENT } from '@/lib/devices/client-address';
import type { DeviceRefusal } from '@/lib/devices/action-policy';

// Message the house from a registered wall tablet (OD-9 b, HO3-5; docs/modules/devices/README.md,
// "Device actions: message the house"). Logic: src/lib/server/device-house.ts.

export type HouseDeviceResult<T> = { ok: true; data: T } | { ok: false; code: DeviceRefusal; retryAfterSec?: number };

const requestAddress = async (): Promise<string> => {
  try {
    const { headers } = await import('next/headers');
    return clientAddress(await headers(), trustedProxyHopsFromEnv(process.env.HOMEHUB_TRUSTED_PROXY_HOPS));
  } catch {
    return UNKNOWN_CLIENT;
  }
};

export async function postHouseMessageFromTabletAction(input: {
  idToken: string; householdId: string; actorUid: string; pinSessionId?: string; opId: string;
  message: string; hours: number; push: boolean;
}): Promise<HouseDeviceResult<{ result: HouseMessageResult; level: 'face' | 'pin' }>> {
  try {
    return { ok: true, data: await postHouseMessageFromTablet(input, { clientAddress: await requestAddress() }) };
  } catch (error) {
    if (error instanceof DeviceActionError) {
      return { ok: false, code: error.code, ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}) };
    }
    console.error('Tablet house message failed', error instanceof Error ? error.message : String(error));
    return { ok: false, code: 'failed' };
  }
}
