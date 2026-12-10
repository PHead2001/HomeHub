'use server';

import { DeviceActionError } from '@/lib/server/device-errors';
import { generateRecipeFromTablet, rewriteBriefFromTablet } from '@/lib/server/device-ai-flows';
import { clientAddress, trustedProxyHopsFromEnv, UNKNOWN_CLIENT } from '@/lib/devices/client-address';
import type { DeviceRefusal } from '@/lib/devices/action-policy';
import type { TabletBriefAnswer, TabletRecipeAnswer } from '@/lib/devices/tablet-ai';

// AI on a registered wall tablet (audit 3 SH3-24, OD-5; docs/modules/devices/README.md, "AI on
// tablets"): a recipe from the pantry and the household brief's rewrite, as the person chosen in
// "Who's here?". Logic: src/lib/server/device-ai-flows.ts. The kitchen quick add's aisle sorting
// rides on its own add (src/app/shopping/device-actions.ts).

export type DeviceAiActionResult<T> = { ok: true; data: T } | { ok: false; code: DeviceRefusal; retryAfterSec?: number };

type Request = { idToken: string; householdId: string; actorUid: string; pinSessionId?: string };

const requestAddress = async (): Promise<string> => {
  try {
    const { headers } = await import('next/headers');
    return clientAddress(await headers(), trustedProxyHopsFromEnv(process.env.HOMEHUB_TRUSTED_PROXY_HOPS));
  } catch {
    return UNKNOWN_CLIENT;
  }
};

const run = async <T,>(label: string, work: (address: string) => Promise<T>): Promise<DeviceAiActionResult<T>> => {
  try {
    return { ok: true, data: await work(await requestAddress()) };
  } catch (error) {
    if (error instanceof DeviceActionError) {
      return { ok: false, code: error.code, ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}) };
    }
    console.error(`${label} failed`, error instanceof Error ? error.message : String(error));
    return { ok: false, code: 'failed' };
  }
};

export async function generateRecipeFromTabletAction(input: Request): Promise<DeviceAiActionResult<TabletRecipeAnswer>> {
  return run('Tablet recipe', (address) => generateRecipeFromTablet(input, { clientAddress: address }));
}

export async function rewriteBriefFromTabletAction(input: Request): Promise<DeviceAiActionResult<TabletBriefAnswer>> {
  return run('Tablet brief rewrite', (address) => rewriteBriefFromTablet(input, { clientAddress: address }));
}
