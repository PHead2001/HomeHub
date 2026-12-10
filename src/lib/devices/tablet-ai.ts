// AI on wall tablets (audit 3 SH3-24, owner decision OD-5; docs/modules/devices/README.md, "AI on
// tablets"). Pure and client-safe: the reasons a tablet AI request was not answered, and the
// tablet's words for each. A tablet AI request is never a refusal of the action it belongs to:
// the add is saved (under Other), and the tablet says why the AI did not help.

import type { GenerateRecipeOutput } from '@/ai/tasks/generate-recipe';
import type { HomeOverviewFacts, HomeOverviewNarrative } from '@/ai/overview-types';
import type { RecipeStockItem } from '@/lib/shopping/pantry-batches';

/**
 * Why AI did not answer on a tablet:
 * - `member_quota`: the person chosen in "Who's here?" used today's AI requests (shared with their phone);
 * - `household_quota`: the household used today's AI requests;
 * - `tablet_cap`: the household's wall tablets together used today's tablet AI requests;
 * - `busy`: one of this person's requests of the same kind is running, or they asked too often this minute;
 * - `not_allowed`: this person may not use this AI from the tablet;
 * - `unavailable`: AI is not configured, timed out, or could not answer.
 */
export type TabletAiUnavailable = 'member_quota' | 'household_quota' | 'tablet_cap' | 'busy' | 'not_allowed' | 'unavailable';

export const TABLET_AI_UNAVAILABLE: readonly TabletAiUnavailable[] = ['member_quota', 'household_quota', 'tablet_cap', 'busy', 'not_allowed', 'unavailable'];

/** A tablet AI request's outcome, as data (never a refusal code). */
export type TabletAiOutcome = { status: 'used' } | { status: 'unavailable'; reason: TabletAiUnavailable };

/** The tablet's words for an unavailable AI request; `name` is the person chosen in "Who's here?". */
export const tabletAiUnavailableCopy = (reason: TabletAiUnavailable, name?: string): string => {
  const who = name?.trim() || 'This person';
  switch (reason) {
    case 'member_quota':
      return `${who} has used today's AI requests. They reset at midnight UTC.`;
    case 'household_quota':
      return "The household has used today's AI requests. They reset at midnight UTC.";
    case 'tablet_cap':
      return "The wall tablets have used today's AI requests. They reset at midnight UTC.";
    case 'busy':
      return 'AI is busy. Try again in a moment.';
    case 'not_allowed':
      return `${who} can't use AI from this tablet.`;
    case 'unavailable':
    default:
      return "AI isn't available right now.";
  }
};

/** A recipe on a tablet: the recipe and the stock it was made from, too little usable stock, or why AI did not answer. */
export type TabletRecipeAnswer =
  | { status: 'ok'; recipe: GenerateRecipeOutput; items: RecipeStockItem[] }
  | { status: 'too_few' }
  | { status: 'unavailable'; reason: TabletAiUnavailable };

/** The brief's rewrite on a tablet: HomeHub's exact household facts, the model's wording when AI answered, and the outcome. */
export type TabletBriefAnswer = {
  generatedAt: string;
  facts: HomeOverviewFacts;
  narrative: HomeOverviewNarrative | null;
  ai: TabletAiOutcome;
};

/** Reads a server answer's AI outcome (untrusted shape) back into a TabletAiOutcome, or null. */
export const readTabletAiOutcome = (value: unknown): TabletAiOutcome | null => {
  if (!value || typeof value !== 'object') return null;
  const { status, reason } = value as { status?: unknown; reason?: unknown };
  if (status === 'used') return { status: 'used' };
  if (status === 'unavailable' && TABLET_AI_UNAVAILABLE.includes(reason as TabletAiUnavailable)) {
    return { status: 'unavailable', reason: reason as TabletAiUnavailable };
  }
  return null;
};
