import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { withoutEmails } from '@/lib/devices/without-emails';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { authorizeDeviceAction, DEVICE_REQUEST_MAX_BYTES } from '@/lib/server/device-gate';
import { DeviceActionError } from '@/lib/server/device-errors';
import { takeRateBudgets, type RateBudget } from '@/lib/server/rate-budget';
import { lookupBarcodeForHousehold, type BarcodeLookupOutput, type OpenFoodFactsFetcher } from '@/lib/server/barcode-lookup';

// The kitchen tablet's product lookup (SH3-22; docs/modules/devices/README.md, "Device actions:
// barcode lookup"). It passes the device action gate (`authorizeDeviceAction`: the tablet, its
// household and generation, the person chosen in "Who's here?", that person's own shopping.view
// permission (the one the personal lookup asks for), the Shopping section switch), at plain face
// level: `barcode.lookup` is read-only (no opId, no op ledger entry, no household write). Then the
// same lookup a phone runs (src/lib/server/barcode-lookup.ts): the household library first, then
// Open Food Facts on its fixed host with its five-second timeout. Only a code with a valid GS1
// check digit ever goes out, and only after the tablet's durable lookup budgets have room, so a
// tablet cannot hammer the public service. A read has no transaction, so the gate's single check
// before the lookup is the only one (its in-transaction hooks are for writes).

export type DeviceLookupRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  barcode: unknown;
  /** Never sent by the tablet: a lookup does not wait in the offline queue (refused when present). */
  queued?: unknown;
};

export type DeviceLookupOptions = {
  /** The server clock (the real time unless a test injects one). */
  clock?: () => Date;
  clientAddress?: string;
  /** Tests only: a stub for the Open Food Facts request. */
  fetchProduct?: OpenFoodFactsFetcher;
  /** Tests only: the durable budgets. */
  takeBudgets?: typeof takeRateBudgets;
};

/**
 * Outbound lookups a tablet may make (each a real Open Food Facts request; library answers and
 * refused codes are free): per tablet 20 a minute and 200 an hour, per household 400 an hour
 * (several tablets share it). Durable (`rateBudgets/{key}`), shared by every server instance.
 */
export const DEVICE_LOOKUP_BUDGETS = {
  devicePerMinute: 20,
  devicePerHour: 200,
  householdPerHour: 400,
} as const;

export const deviceLookupBudgets = (householdId: string, deviceId: string): RateBudget[] => [
  { key: `barcode-lookup:device-minute:${householdId}:${deviceId}`, limit: DEVICE_LOOKUP_BUDGETS.devicePerMinute, windowMs: 60_000 },
  { key: `barcode-lookup:device-hour:${householdId}:${deviceId}`, limit: DEVICE_LOOKUP_BUDGETS.devicePerHour, windowMs: 3_600_000 },
  { key: `barcode-lookup:household-hour:${householdId}`, limit: DEVICE_LOOKUP_BUDGETS.householdPerHour, windowMs: 3_600_000 },
];

export type DeviceLookupResult = { result: BarcodeLookupOutput; level: 'face' | 'pin' };

/**
 * `barcode.lookup`: the product for a scanned or typed barcode. Refusals (`DeviceActionError`):
 * the gate's codes; `invalid_input` for a code that is not 6 to 32 digits (nothing is read or
 * fetched); `rate_limited` when a lookup budget is full; `unavailable` when the budgets cannot be
 * checked (fail closed: nothing is fetched). Open Food Facts being down or slow is not a refusal:
 * the answer is `source: 'unavailable'` with its reason, as on a phone, so the tablet can offer
 * the library and manual entry.
 */
export async function lookupBarcodeFromTablet(input: DeviceLookupRequest, options: DeviceLookupOptions = {}): Promise<DeviceLookupResult> {
  if (!input || typeof input !== 'object' || exceedsPayloadBudget(input, DEVICE_REQUEST_MAX_BYTES)) throw new DeviceActionError('invalid_input');
  // A read is never replayed from the offline queue: an answer for a scan made earlier is useless.
  if (input.queued !== undefined) throw new DeviceActionError('invalid_input');
  const clock = options.clock ?? (() => new Date());
  const authority = await authorizeDeviceAction({
    idToken: input.idToken as string,
    householdId: input.householdId as string,
    capability: 'barcode.lookup',
    actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
    pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
  }, { clientAddress: options.clientAddress, clock });
  // GTIN first (src/lib/barcode/gtin.ts): anything that is not 6 to 32 digits is refused before
  // any read or request.
  const gtin = typeof input.barcode === 'string' ? normalizeGtin(input.barcode) : null;
  if (!gtin || !gtin.ok) throw new DeviceActionError('invalid_input');
  const barcode = (input.barcode as string).replace(/[\s-]+/g, '');
  const takeBudgets = options.takeBudgets ?? takeRateBudgets;
  const result = await lookupBarcodeForHousehold(authority.householdId, barcode, {
    fetchProduct: options.fetchProduct,
    // A code without a valid check digit (an in-store code, a typo) is answered from the library only.
    requireCheckedGtin: true,
    beforeOutbound: async () => {
      let allowed: boolean;
      try {
        allowed = await takeBudgets(adminDb, deviceLookupBudgets(authority.householdId, authority.deviceId), clock().getTime());
      } catch (error) {
        console.error('Tablet barcode lookup budget could not be checked', error instanceof Error ? error.message : String(error));
        throw new DeviceActionError('unavailable');
      }
      if (!allowed) throw new DeviceActionError('rate_limited');
    },
  });
  return { result: withoutEmails(JSON.parse(JSON.stringify(result)) as BarcodeLookupOutput), level: authority.level === 'pin' ? 'pin' : 'face' };
}
