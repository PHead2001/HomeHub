import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { HomeAssistantError, callHomeAssistantService, fetchHomeAssistantEntity, type FetchOptions } from '@/lib/server/home-assistant';
import { readCredentials } from '@/lib/server/home-assistant-store';
import { confirmSceneSafeNow, forgetSnapshot } from '@/lib/server/home-assistant-snapshot';
import { e2eHomeAssistantTransport } from '@/lib/server/home-assistant-e2e';
import { takeRateBudgets, type RateBudget } from '@/lib/server/rate-budget';
import { controlService } from '@/lib/automation/controls';

/**
 * Who a command is for. `interactive`: a person tapping a control (the Automation page, a wall
 * tablet's room controls, AU3-6). `automated`: a rule the household set up (the section 18
 * engine). Each has its own budgets, so automations can never use up the household's
 * interactive budget, or the other way round.
 */
export type ControlChannel = 'interactive' | 'automated';

const WINDOW_MS = 10_000;
/** Audit 3 HH-09: budgets shared by every server instance, per household and per actor. */
export const CONTROL_BUDGETS: Record<ControlChannel, { household: number; actor: number; windowMs: number }> = {
  interactive: { household: 20, actor: 15, windowMs: WINDOW_MS },
  automated: { household: 20, actor: 10, windowMs: 60_000 },
};

/**
 * The transport the server actions use when the caller passes none. Tests only: an action-level
 * test points it at a fake Home Assistant (phase 6 re-audit HH-03). Production leaves it unset, so
 * the default address-pinned transport is used.
 */
export const controlTransport: { options?: FetchOptions } = {};

export const CONTROL_REFUSED = 'HomeHub can only switch lights, fans and scenes.';
export const CONTROL_RATE_LIMITED = 'Too many switches at once. Wait a few seconds and try again.';
export const CONTROL_BUDGET_UNCHECKED = 'HomeHub could not check how many switches were sent just now, so it did not send this one. Try again in a moment.';

export const controlBudgetsFor = (householdId: string, actorKey: string, channel: ControlChannel): RateBudget[] => {
  const limits = CONTROL_BUDGETS[channel];
  return [
    { key: `ha-control:${channel}:household:${householdId}`, limit: limits.household, windowMs: limits.windowMs },
    { key: `ha-control:${channel}:actor:${householdId}:${actorKey}`, limit: limits.actor, windowMs: limits.windowMs },
  ];
};

/**
 * The one way HomeHub switches something in Home Assistant (audit 3 EH-25's control half):
 * only lights, fans and scenes (`controlService`); a durable budget shared by every server
 * instance, charged before anything else and failing closed (HH-09); a scene is checked with
 * Home Assistant right before it runs (HH-02); then the command, and the cached snapshot is
 * forgotten. The caller has already authorized `actorKey` for `automation.control` (or, for a
 * rule, as the rule's owner); `recheck`, when given, repeats that check right before the command
 * is sent, so a permission removed during the budget, credential and scene steps stops it (phase 6
 * re-audit HH-03). A different transport later (a local bridge) keeps this policy.
 */
export async function controlEntityAs(
  input: {
    householdId: string; actorKey: string; channel: ControlChannel; entityId: unknown; desired: unknown;
    /** AU3-6: a light's brightness and colour temperature or a fan's speed with "on" (`controlService` decides). */
    settings?: unknown;
    recheck?: () => Promise<unknown>;
  },
  deps: { takeBudgets?: typeof takeRateBudgets; nowMs?: number; readCredentials?: typeof readCredentials; transport?: FetchOptions } = {},
): Promise<void> {
  const call = controlService(input.entityId, input.desired, input.settings);
  if (!call) throw new HomeAssistantError(CONTROL_REFUSED);
  let allowed: boolean;
  try {
    allowed = await (deps.takeBudgets ?? takeRateBudgets)(adminDb, controlBudgetsFor(input.householdId, input.actorKey, input.channel), deps.nowMs ?? Date.now());
  } catch (error) {
    console.error('Home Assistant control budget could not be checked', error instanceof Error ? error.message : String(error));
    throw new HomeAssistantError(CONTROL_BUDGET_UNCHECKED);
  }
  if (!allowed) throw new HomeAssistantError(CONTROL_RATE_LIMITED);
  const credentials = await (deps.readCredentials ?? readCredentials)(input.householdId);
  if (!credentials) throw new HomeAssistantError('Home Assistant is not connected yet.');
  const transport = deps.transport ?? controlTransport.options ?? e2eHomeAssistantTransport(credentials.url);
  if (call.domain === 'scene') {
    // A scene can set locks or garage doors too: only scenes of lights and fans run, checked
    // against Home Assistant right now, never the cached snapshot (audit 3 HH-02, fail closed).
    await confirmSceneSafeNow(credentials, call.entityId,
      (url, token, entityId) => fetchHomeAssistantEntity(url, token, entityId, transport));
  }
  // Throws if the caller lost the permission (or was removed) since it was first checked.
  if (input.recheck) await input.recheck();
  await callHomeAssistantService(credentials.url, credentials.token, call, transport);
  forgetSnapshot(input.householdId);
}
