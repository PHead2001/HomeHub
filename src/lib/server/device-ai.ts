import 'server-only';

import { HomeHubAiError } from '@/ai/errors';
import { guardAiRequest } from '@/ai/action-auth';
import { AiQuotaExceededError, consumeAiQuota, type AiQuotaLimits } from '@/lib/server/ai-quota';
import { DeviceActionError } from '@/lib/server/device-errors';
import type { DeviceAuthority } from '@/lib/server/device-gate';
import type { TabletAiUnavailable } from '@/lib/devices/tablet-ai';

// AI on wall tablets (audit 3 SH3-24, owner decision OD-5; docs/modules/devices/README.md, "AI on
// tablets"). A tablet AI request has passed the device action gate for its `ai.*` capability (the
// tablet, its household and generation, the section switch, the person chosen in "Who's here?",
// their own permission, and the level: the capability's trust level, never below the button it
// completes). Then, in this order:
// 1. the person's burst guard, the same one their phone uses (`guardAiRequest`: one request of a
//    flow at a time, a per-minute limit), so a phone and a tablet share it;
// 2. one quota transaction that first re-runs the gate's checks (`precheck`, reads only: a person
//    removed or a tablet revoked since is refused and never charged) and then counts the request
//    against the person's daily quota (the same counter as their phone), the household's, and
//    the household's tablet cap, all or none (`consumeAiQuota`, safe under concurrent requests);
// 3. the model task.
// A quota, cap, burst or provider problem is an answer (`unavailable` with its reason), never a
// refusal: the tablet says why and the action it belongs to goes on without AI. A refusal of the
// gate's own (`actor_not_member`, `device_revoked`, ...) is thrown as a DeviceActionError.

export type TabletAiResult<T> = { status: 'ok'; data: T } | { status: 'unavailable'; reason: TabletAiUnavailable };

export type TabletAiOptions = {
  /** Tests only: smaller daily limits. */
  limits?: AiQuotaLimits;
  /** The server clock for the quota day (the real time unless a test injects one). */
  now?: Date;
};

/** The reason for an AI error (`HomeHubAiError` codes; anything else is `unavailable`). */
export const tabletAiReasonOf = (error: unknown): TabletAiUnavailable => {
  if (error instanceof AiQuotaExceededError) {
    return error.scope === 'user' ? 'member_quota' : error.scope === 'household' ? 'household_quota' : 'tablet_cap';
  }
  if (error instanceof HomeHubAiError) {
    if (error.code === 'busy' || error.code === 'rate_limited') return 'busy';
    if (error.code === 'forbidden') return 'not_allowed';
  }
  return 'unavailable';
};

/**
 * Runs one AI task for the person a tablet chose, charged to them and to the household's tablet
 * cap. `authority` comes from `authorizeDeviceAction` for an `ai.*` capability.
 */
export async function runTabletAi<T>(
  authority: DeviceAuthority,
  request: { flowName: string; maxRequestsPerMinute: number },
  task: () => Promise<T>,
  options: TabletAiOptions = {},
): Promise<TabletAiResult<T>> {
  const actor = authority.actor;
  if (!actor) throw new DeviceActionError('actor_required');
  try {
    const data = await guardAiRequest({ uid: actor.uid, householdId: authority.householdId, ...request }, async () => {
      await consumeAiQuota(
        {
          uid: actor.uid,
          householdId: authority.householdId,
          flowName: request.flowName,
          tablet: true,
          recheck: (tx) => authority.hooks.precheck(tx),
        },
        options.now ?? new Date(),
        options.limits,
      );
      return task();
    });
    return { status: 'ok', data };
  } catch (error) {
    if (error instanceof DeviceActionError) throw error;
    const reason = tabletAiReasonOf(error);
    if (reason === 'unavailable' && !(error instanceof HomeHubAiError)) {
      console.error(`Tablet AI ${request.flowName} failed`, error instanceof Error ? error.message : String(error));
    }
    return { status: 'unavailable', reason };
  }
}
