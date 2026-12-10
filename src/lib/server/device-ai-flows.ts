import 'server-only';

import { exceedsPayloadBudget } from '@/lib/payload-budget';
import { withoutEmails } from '@/lib/devices/without-emails';
import { readDeviceSettings } from '@/lib/devices/settings';
import { devicePermissions } from '@/lib/devices/tablet-settings-apply';
import { tabletPantryProducts } from '@/lib/devices/tablet-pantry';
import { householdToday, usableRecipeItems } from '@/lib/shopping/pantry-batches';
import type { HouseholdPermission } from '@/lib/types';
import type { DeviceCapability } from '@/lib/devices/action-policy';
import type { TabletBriefAnswer, TabletRecipeAnswer } from '@/lib/devices/tablet-ai';
import { authorizeDeviceAction, deviceRecordRef, householdRefOf, DEVICE_REQUEST_MAX_BYTES, type DeviceAuthority } from '@/lib/server/device-gate';
import { DeviceActionError } from '@/lib/server/device-errors';
import { runTabletAi } from '@/lib/server/device-ai';
import type { AiQuotaLimits } from '@/lib/server/ai-quota';
import { generateRecipeFlow } from '@/ai/tasks/generate-recipe';
import { generateHomeOverviewNarrativeFlow } from '@/ai/tasks/generate-home-overview';
import { aggregateHomeOverviewFacts } from '@/ai/overview-facts';

// Recipes and the brief's rewrite on a wall tablet (audit 3 SH3-24, owner decision OD-5;
// docs/modules/devices/README.md, "AI on tablets"). Both are reads that suggest: no opId, no op
// ledger entry, no household write, never replayed from the offline queue. Each passes the device
// action gate for its `ai.*` capability as the person chosen in "Who's here?", builds the model's
// input on the server from what the tablet and that person may see (the tablet sends no data of
// its own), then runs the model through `runTabletAi` (the person's burst guard and daily quota,
// the household's quota and tablet cap, the gate re-checked inside the quota transaction). A
// quota, the cap or a provider problem is an answer (`unavailable` with its reason).

export type DeviceAiRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  /** Never sent by the tablet: an AI answer is not queued (refused when present). */
  queued?: unknown;
};

export type DeviceAiFlowOptions = {
  clock?: () => Date;
  clientAddress?: string;
  /** Tests only: smaller daily limits. */
  aiLimits?: AiQuotaLimits;
  /** Tests only: the model tasks. */
  generateRecipe?: typeof generateRecipeFlow;
  narrate?: typeof generateHomeOverviewNarrativeFlow;
  /** Tests only: runs after the first gate check (a removal there must be seen inside the quota transaction). */
  afterAuthorize?: () => Promise<void>;
};

const authorize = async (capability: DeviceCapability, input: DeviceAiRequest, options: DeviceAiFlowOptions): Promise<DeviceAuthority> => {
  if (!input || typeof input !== 'object' || exceedsPayloadBudget(input, DEVICE_REQUEST_MAX_BYTES)) throw new DeviceActionError('invalid_input');
  if (input.queued !== undefined) throw new DeviceActionError('invalid_input');
  const authority = await authorizeDeviceAction({
    idToken: input.idToken as string,
    householdId: input.householdId as string,
    capability,
    actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
    pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
  }, { clientAddress: options.clientAddress, clock: options.clock });
  await options.afterAuthorize?.();
  return authority;
};

/** The recipe flow needs at least this many usable stock lines. */
export const TABLET_RECIPE_MIN_ITEMS = 2;

/**
 * `ai.recipe` (level 1, face, the person's own shopping.view): one recipe from the household's
 * usable pantry stock, read here with the Pantry page's own reader (`usableRecipeItems`: soonest
 * expiry first, so the Use soon items lead; expired, used-up and needs-repair batches left out).
 * Fewer than two usable lines is `too_few` before any AI or charge. The household has no
 * dietary-restriction records, so none are sent.
 */
export async function generateRecipeFromTablet(input: DeviceAiRequest, options: DeviceAiFlowOptions = {}): Promise<TabletRecipeAnswer> {
  const authority = await authorize('ai.recipe', input, options);
  const docs = await householdRefOf(authority.householdId).collection('pantry-inventory').get();
  const products = tabletPantryProducts(docs.docs.map((doc) => ({ id: doc.id, ...doc.data() })), authority.timeZone);
  const items = usableRecipeItems(products, householdToday(authority.now, authority.timeZone));
  if (items.length < TABLET_RECIPE_MIN_ITEMS) return { status: 'too_few' };
  const generate = options.generateRecipe ?? generateRecipeFlow;
  const answer = await runTabletAi(authority, { flowName: 'recipe', maxRequestsPerMinute: 20 }, () => generate({ items }), { limits: options.aiLimits, now: options.clock?.() });
  if (answer.status === 'unavailable') return answer;
  return withoutEmails(JSON.parse(JSON.stringify({ status: 'ok', recipe: answer.data, items })) as TabletRecipeAnswer);
}

/** The view permissions the brief's facts may use: the person's own, and only for the tablet's sections that are on. */
export const tabletBriefPermissions = (
  actor: Readonly<Record<HouseholdPermission, boolean>>,
  sections: Readonly<Record<HouseholdPermission, boolean>>,
): Record<HouseholdPermission, boolean> => {
  const allowed = Object.fromEntries(Object.keys(actor).map((permission) => [permission, false])) as Record<HouseholdPermission, boolean>;
  for (const permission of ['chores.view', 'shopping.view', 'maintenance.view', 'pets.view'] as const) {
    allowed[permission] = actor[permission] === true && sections[permission] === true;
  }
  return allowed;
};

/**
 * `ai.overview` (OD-5 level 0: the household's facts, never a person's own; face so the request
 * is charged to someone): the overview's exact facts for the household (`scope: 'household'`:
 * everyone's chores, no notifications or membership facts), from the sections that are on for
 * this tablet and the person may view, then the model words them. The facts come back whatever
 * the AI answers; nothing is stored.
 */
export async function rewriteBriefFromTablet(input: DeviceAiRequest, options: DeviceAiFlowOptions = {}): Promise<TabletBriefAnswer> {
  const authority = await authorize('ai.overview', input, options);
  const actor = authority.actor;
  if (!actor) throw new DeviceActionError('actor_required');
  const record = await deviceRecordRef(householdRefOf(authority.householdId), authority.deviceId).get();
  const sections = devicePermissions(readDeviceSettings(record.data()).sections);
  const { generatedAt, facts } = await aggregateHomeOverviewFacts({
    uid: actor.uid,
    email: '',
    householdId: authority.householdId,
    timeZone: authority.timeZone,
    permissions: tabletBriefPermissions(actor.permissions, sections),
  }, { scope: 'household' });
  const narrate = options.narrate ?? generateHomeOverviewNarrativeFlow;
  const answer = await runTabletAi(authority, { flowName: 'overview', maxRequestsPerMinute: 12 }, () => narrate(facts), { limits: options.aiLimits, now: options.clock?.() });
  const result = answer.status === 'ok'
    ? { generatedAt, facts, narrative: answer.data, ai: { status: 'used' as const } }
    : { generatedAt, facts, narrative: null, ai: answer };
  return withoutEmails(JSON.parse(JSON.stringify(result)) as TabletBriefAnswer);
}
