/**
 * What the add flows say about a product match (SH3-4): the line shown while
 * typing ("Whole milk is already on the list · +1"), the existing item
 * ("Whole milk, 1 gallon requested"), the result preview ("Whole milk: 1 → 2"),
 * pantry stock, and which entries of a submission must be asked about once.
 * Pure, so the Shopping list, its Add Item dialog and the command palette word
 * it the same way. Unit tested in tests/unit/product-matching.test.ts.
 */
import { formatQuantity } from '@/lib/quantity';
import { matchProducts, type HouseholdAlias, type ProductCandidate, type ProductMatch, type ProductQuery } from './matching';
import { productName, readSize } from './normalise';

/** The best match among still-needed shopping items, plus what the pantry holds of it. */
export type NeededSuggestion<C extends ProductCandidate = ProductCandidate> = {
  match: ProductMatch<C>;
  pantry: ProductMatch<C>[];
};

const isNeeded = (match: ProductMatch) => match.candidate.source === 'shopping' && match.candidate.status !== 'purchased';

/**
 * The still-needed shopping item a query points at (the strongest match), with
 * the pantry batches that match the same query (barcode, exact or alias only:
 * a "similar" pantry batch is not the same stock). Null when no needed item matches.
 */
export function neededSuggestion<C extends ProductCandidate>(
  query: ProductQuery,
  candidates: readonly C[],
  options: { aliases?: readonly HouseholdAlias[] } = {},
): NeededSuggestion<C> | null {
  const matches = matchProducts(query, candidates, options);
  const match = matches.find(isNeeded);
  if (!match) return null;
  const pantry = matches.filter((entry) => entry.candidate.source === 'pantry' && entry.kind !== 'similar');
  return { match, pantry };
}

/** The size of a candidate as written ("1 gallon"), from its stored size or its name, or null. */
function sizeLabel(candidate: ProductCandidate): string | null {
  const stored = readSize(candidate.size, candidate.unit);
  if (stored) return stored.label;
  return productName(candidate.name).size?.label ?? null;
}

/**
 * The existing item as the member asked for it: "Whole milk, 1 gallon
 * requested", "Large eggs (dozen), 2 requested", "Whole milk, 2 × 1 gallon requested".
 * A size already in the name is not repeated.
 */
export function requestedLine(candidate: ProductCandidate): string {
  const quantity = typeof candidate.quantity === 'number' && candidate.quantity > 0 ? candidate.quantity : 1;
  const stored = readSize(candidate.size, candidate.unit);
  const size = stored ? stored.label : null;
  if (size) return `${candidate.name}, ${quantity > 1 ? `${quantity} × ${size}` : size} requested`;
  return `${candidate.name}, ${quantity} requested`;
}

/** The line under the field while typing: "Whole milk is already on the list · +1". */
export function typingLine(match: ProductMatch, quantity: number): string {
  return `${match.candidate.name} is already on the list · +${Math.max(1, quantity)}`;
}

/** The result of "Increase quantity": "Whole milk: 1 → 2". */
export function mergePreview(candidate: ProductCandidate, quantity: number): string {
  const before = typeof candidate.quantity === 'number' && candidate.quantity > 0 ? candidate.quantity : 1;
  return `${candidate.name}: ${before} → ${before + Math.max(1, quantity)}`;
}

/** What the pantry holds of the product: "In the pantry: Whole milk (2 items)", or null. */
export function pantryLine(pantry: readonly ProductMatch[]): string | null {
  if (pantry.length === 0) return null;
  const parts = pantry.slice(0, 2).map(({ candidate }) => {
    if (typeof candidate.quantity !== 'number') return candidate.name;
    const size = sizeLabel(candidate);
    const count = candidate.quantity === 0 ? 'used up' : formatQuantity(candidate.quantity, 'items');
    return `${candidate.name} (${count}${size ? ` of ${size}` : ''})`;
  });
  return `In the pantry: ${parts.join(', ')}${pantry.length > 2 ? ` and ${pantry.length - 2} more` : ''}`;
}

/** The products one shopping list's additions compare against: that list's items and the pantry. */
export function forList<C extends ProductCandidate>(candidates: readonly C[], listId: string): C[] {
  return candidates.filter((candidate) => candidate.source !== 'shopping' || candidate.listId === listId);
}

/**
 * The first entry (in typed order) that points at a still-needed item, for the
 * line or option shown while typing, or null.
 */
export function firstSuggestion<E extends { name: string; quantity: number }, C extends ProductCandidate>(
  entries: readonly E[],
  candidates: readonly C[],
  options: { aliases?: readonly HouseholdAlias[] } = {},
): { index: number; entry: E; suggestion: NeededSuggestion<C> } | null {
  if (candidates.length === 0) return null;
  for (const [index, entry] of entries.entries()) {
    const suggestion = neededSuggestion({ name: entry.name }, candidates, options);
    if (suggestion) return { index, entry, suggestion };
  }
  return null;
}

/** An entry of a submission that needs the member's answer before it is saved. */
export type PendingChoice<E, C extends ProductCandidate = ProductCandidate> = { index: number; entry: E; suggestion: NeededSuggestion<C> };

/**
 * The entries to ask about once, before saving: those whose best still-needed
 * match is not safe to merge on its own (`similar` or `alias`, or an exact
 * name whose sizes differ). Entries that already carry a decision
 * (`mergeTargetId` set, or null for "Add as a new item") and entries that
 * merge without asking (`auto`) are left out.
 */
export function choicesToAsk<E extends { name: string; mergeTargetId?: string | null; size?: number; sizeUnit?: string }, C extends ProductCandidate>(
  entries: readonly E[],
  candidates: readonly C[],
  options: { aliases?: readonly HouseholdAlias[] } = {},
): PendingChoice<E, C>[] {
  const out: PendingChoice<E, C>[] = [];
  entries.forEach((entry, index) => {
    if (entry.mergeTargetId !== undefined) return;
    const suggestion = neededSuggestion({ name: entry.name, size: entry.size, unit: entry.sizeUnit }, candidates, options);
    if (!suggestion || suggestion.match.auto) return;
    out.push({ index, entry, suggestion });
  });
  return out;
}

/**
 * Whether a form draft is still the one a question was asked about (SH3-4): the
 * same name (case and spacing aside), quantity and category. Any edit while the
 * question is open makes the answer stale, so it is dropped and the member
 * submits the current draft again (which asks again if it still needs to).
 */
export function sameDraft(
  asked: { name: string; quantity: number | string; category?: string | null },
  current: { name?: string | null; quantity?: number | string | null; category?: string | null },
): boolean {
  const key = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  return key(asked.name) === key(current.name)
    && Number(asked.quantity) === Number(current.quantity)
    && (asked.category ?? '') === (current.category ?? '');
}

/**
 * The question for one entry: "Milk: Whole milk is already on the list.", or for a household
 * alias "Milk: you chose Whole milk before. It is already on the list."
 */
export function choiceQuestion(entryName: string, match: ProductMatch): string {
  if (match.kind === 'exact' && !match.sizesAgree) return `${match.candidate.name} is already on the list in another size.`;
  if (match.kind === 'alias') return `${entryName}: you chose ${match.candidate.name} before. It is already on the list.`;
  return `${entryName}: ${match.candidate.name} is already on the list.`;
}
