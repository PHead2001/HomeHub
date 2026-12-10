import 'server-only';

import type { HouseholdPermission, HouseholdRole } from '@/lib/types';
import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { AuthorizationError, authorizeMember, type MemberRecheck, type PermissionRequirement } from '@/lib/server/auth';
import { HomeHubAiError, type AiActionResult, toAiActionFailure } from '@/ai/errors';
import { consumeAiQuota } from '@/lib/server/ai-quota';
import { timeServerAction } from '@/lib/server/action-timing';

export type AiActionContext = {
  idToken: string;
  householdId: string;
};

export type AuthorizedHouseholdUser = {
  uid: string;
  email: string;
  householdId: string;
  role: HouseholdRole;
  permissions: Record<HouseholdPermission, boolean>;
  /** In-transaction re-check of this authority (audit 3 HH-03); refuses with `HomeHubAiError('forbidden')`. */
  recheck: MemberRecheck;
  /** The member record's stored `displayName` (null when not a string), from authorization's read (EH-16). */
  displayName: string | null;
  /** The household's stored `timeZone` (null when unset), from authorization's read (EH-16). */
  timeZone: string | null;
};

type AiGuardState = typeof globalThis & {
  __homeHubAiInFlight?: Set<string>;
  __homeHubAiRequestWindows?: Map<string, number[]>;
};

const globalGuardState = globalThis as AiGuardState;
const inFlight = globalGuardState.__homeHubAiInFlight || new Set<string>();
const requestWindows = globalGuardState.__homeHubAiRequestWindows || new Map<string, number[]>();
globalGuardState.__homeHubAiInFlight = inFlight;
globalGuardState.__homeHubAiRequestWindows = requestWindows;

/** One permission, or a list of which the member needs at least one. */
export type AiActionPermission = PermissionRequirement;

/**
 * Personal authorization for feature and AI server actions: `authorizeMember`
 * (src/lib/server/auth.ts; revocation-aware, audit 3 HH-04 / EH-10), with its refusals as
 * `HomeHubAiError` codes (`unauthenticated`, `forbidden`, `unavailable`).
 */
export const authorizeHouseholdAction = async (
  context: AiActionContext,
  permission?: AiActionPermission
): Promise<AuthorizedHouseholdUser> => {
  let member;
  try {
    member = await authorizeMember(context, permission);
  } catch (error) {
    throw asAiError(error);
  }
  const { recheck } = member;
  return {
    ...member,
    recheck: async (tx, alsoRequire) => {
      try {
        await recheck(tx, alsoRequire);
      } catch (error) {
        throw asAiError(error);
      }
    },
  };
};

const asAiError = (error: unknown) =>
  error instanceof AuthorizationError ? new HomeHubAiError(error.code, { cause: error }) : error;

/**
 * The per-person burst guard (one request of a flow at a time, at most `maxRequestsPerMinute`
 * a minute, on this instance), keyed by the person, household and flow. Shared by a person's
 * own requests and the ones a wall tablet makes for them (SH3-24), so both draw on one limit.
 */
export const guardAiRequest = async <T>(
  key: { uid: string; householdId: string; flowName: string; maxRequestsPerMinute: number },
  task: () => Promise<T>,
): Promise<T> => {
  const guardKey = `${key.uid}:${key.householdId}:${key.flowName}`;
  if (inFlight.has(guardKey)) throw new HomeHubAiError('busy');

  const now = Date.now();
  const recent = (requestWindows.get(guardKey) || []).filter(timestamp => now - timestamp < 60_000);
  if (recent.length >= key.maxRequestsPerMinute) throw new HomeHubAiError('rate_limited');

  recent.push(now);
  requestWindows.set(guardKey, recent);
  inFlight.add(guardKey);
  try {
    return await task();
  } finally {
    inFlight.delete(guardKey);
  }
};

const runGuarded = async <T>(
  user: AuthorizedHouseholdUser,
  flowName: string,
  maxRequestsPerMinute: number,
  consumeQuota: boolean,
  task: () => Promise<T>
) => guardAiRequest({ uid: user.uid, householdId: user.householdId, flowName, maxRequestsPerMinute }, async () => {
  // Durable per-user and per-household daily cap, shared across instances.
  if (consumeQuota) await consumeAiQuota({ uid: user.uid, householdId: user.householdId, flowName });
  return task();
});

/**
 * Largest client payload (context + input, as JSON) an AI action accepts. Real
 * inputs are a few KB (a 60-item recipe request is about 12 KB). Rejecting larger
 * payloads before authorization or any schema validation keeps that work bounded to
 * small inputs (defense in depth; the zod 3 advisory GHSA-mrhx-c7xc-m3w5 that first
 * motivated it is fixed by zod 4.6.6+); see the AI module README.
 */
export const MAX_AI_ACTION_PAYLOAD_BYTES = 64 * 1024;

export { exceedsPayloadBudget } from '@/lib/payload-budget';

export const executeAuthorizedAiAction = async <T>({
  context,
  input,
  permission,
  flowName,
  maxRequestsPerMinute,
  consumeQuota = true,
  maxPayloadBytes = MAX_AI_ACTION_PAYLOAD_BYTES,
  task,
}: {
  context: AiActionContext;
  /** The action's client input, size-checked before authorization and validation. */
  input?: unknown;
  /** Required permission, or a list of which at least one is required. */
  permission: AiActionPermission;
  flowName: string;
  maxRequestsPerMinute: number;
  /**
   * Take one daily AI request before the task runs (default). Actions that do
   * non-AI work first and must still return it when the quota is used up (the
   * overview's exact facts) pass false and call consumeAiQuota around the model call.
   */
  consumeQuota?: boolean;
  /**
   * The payload budget of this action. Only the receipt reader raises it (a downsized photo or
   * small PDF, under Next's 1 MB Server Action body limit); every other action keeps the default.
   */
  maxPayloadBytes?: number;
  task: (user: AuthorizedHouseholdUser) => Promise<T>;
}): Promise<AiActionResult<T>> =>
  // One timing line per AI action (PF-7): `ai.<flowName>`, so AI calls are told apart by name.
  timeServerAction(`ai.${flowName}`, async (): Promise<AiActionResult<T>> => {
    try {
      if (exceedsPayloadBudget({ context, input }, maxPayloadBytes)) {
        throw new HomeHubAiError('invalid_input');
      }
      const user = await authorizeHouseholdAction(context, permission);
      const data = await runGuarded(user, flowName, maxRequestsPerMinute, consumeQuota, () => task(user));
      return { ok: true, data };
    } catch (error) {
      return toAiActionFailure(error);
    }
  });
