import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { authorizeDeviceAction, DEVICE_REQUEST_MAX_BYTES } from '@/lib/server/device-gate';
import { DeviceActionError, asDeviceError } from '@/lib/server/device-errors';
import { deviceOperationContext } from '@/lib/server/operation-context';
import { HouseAnnouncementError, postHouseMessageAs, type HouseAnnouncementRefusal, type HouseMessageResult } from '@/lib/server/house-announcements';
import type { DeviceRefusal } from '@/lib/devices/action-policy';

// Message the house from a registered wall tablet (OD-9 b, HO3-5; docs/modules/devices/README.md,
// "Device actions: message the house"). `house.message` passes the device action gate (the
// tablet, its household and generation, the person chosen in "Who's here?" with the owner or
// admin role and `notifications.view`, face level; never queued, no Undo), then runs the
// same operation as a phone (`postHouseMessageAs`) with the gate's hooks in its transaction:
// the opId's ledger entry makes a resend answer as before. The text, how long it stays up and
// whether it is pushed come from the request (validated); the sender, the tablet and its room
// never do.

export type DeviceHouseRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  opId: unknown;
  queued?: { createdAt: string; generation?: unknown };
};

export type DeviceHouseOptions = { clock?: () => Date; clientAddress?: string };

const REFUSAL: Record<HouseAnnouncementRefusal, DeviceRefusal> = {
  invalid_input: 'invalid_input',
  not_found: 'wrong_household',
  household_deleting: 'household_deleting',
  not_member: 'actor_not_member',
  forbidden: 'forbidden',
  rate_limited: 'rate_limited',
};

export async function postHouseMessageFromTablet(
  input: DeviceHouseRequest & { message: unknown; hours: unknown; push: unknown },
  options: DeviceHouseOptions = {},
): Promise<{ result: HouseMessageResult; level: 'face' | 'pin' }> {
  if (!input || typeof input !== 'object' || exceedsPayloadBudget(input, DEVICE_REQUEST_MAX_BYTES)) throw new DeviceActionError('invalid_input');
  const authority = await authorizeDeviceAction({
    idToken: input.idToken as string,
    householdId: input.householdId as string,
    capability: 'house.message',
    actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
    pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
    opId: input.opId as string,
    // The gate refuses a queued message (not queueable).
    ...(input.queued && typeof input.queued.createdAt === 'string' ? { queued: { createdAt: input.queued.createdAt, generation: input.queued.generation as number } } : {}),
  }, { clientAddress: options.clientAddress, clock: options.clock });
  try {
    const result = await postHouseMessageAs(adminDb, authority.householdId, { message: input.message, hours: input.hours, push: input.push }, deviceOperationContext(authority));
    return { result: JSON.parse(JSON.stringify(result)) as HouseMessageResult, level: authority.level === 'pin' ? 'pin' : 'face' };
  } catch (error) {
    if (error instanceof HouseAnnouncementError) throw new DeviceActionError(REFUSAL[error.code], error.code === 'rate_limited' ? 3600 : undefined);
    return asDeviceError(error);
  }
}
