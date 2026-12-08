'use client';

import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import type { ProductCandidate } from '@/lib/products/matching';
import { choiceQuestion, mergePreview, pantryLine, requestedLine, type NeededSuggestion } from '@/lib/products/suggestion';

/**
 * The question asked once before an entry that only resembles a needed item is
 * saved (SH3-4): which item it resembles ("Whole milk, 1 gallon requested"),
 * what the pantry holds, and two answers. "Increase quantity" shows its result
 * ("Whole milk: 1 → 2"); "Add as a new item" keeps them apart. Nothing is
 * merged without one of these taps. `focusQuestion` moves focus to the
 * question itself (never to a button), so a second Enter answers nothing.
 * A question that comes from a household alias ("you chose Whole milk before")
 * also offers "Not the same? Forget" (`onForget`), which removes the alias.
 */
export function ProductChoice({
  entryName,
  quantity,
  suggestion,
  onIncrease,
  onAddNew,
  onForget,
  focusQuestion = false,
  disabled = false,
}: {
  entryName: string;
  quantity: number;
  suggestion: NeededSuggestion<ProductCandidate>;
  onIncrease: () => void;
  onAddNew: () => void;
  /** Removes the household alias this question came from (shown only for an alias match). */
  onForget?: () => void;
  focusQuestion?: boolean;
  disabled?: boolean;
}) {
  const { match, pantry } = suggestion;
  const questionRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (focusQuestion) questionRef.current?.focus();
    // Only when it appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const stock = pantryLine(pantry);
  return (
    <div className="rounded-lg border bg-muted/40 p-3 text-sm" data-testid="product-choice">
      <p ref={questionRef} tabIndex={-1} className="font-medium outline-none">{choiceQuestion(entryName, match)}</p>
      <p className="text-muted-foreground" data-testid="product-choice-existing">{requestedLine(match.candidate)}</p>
      {stock && <p className="text-muted-foreground" data-testid="product-choice-pantry">{stock}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" size="sm" className="touch-target" disabled={disabled} onClick={onIncrease} aria-label={`Increase quantity: ${mergePreview(match.candidate, quantity)}`}>
          Increase quantity
        </Button>
        <Button type="button" size="sm" variant="outline" className="touch-target" disabled={disabled} onClick={onAddNew} aria-label={`Add ${entryName} as a new item`}>
          Add as a new item
        </Button>
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground" data-testid="product-choice-preview">Increase quantity: {mergePreview(match.candidate, quantity)}</p>
      {match.kind === 'alias' && onForget && (
        <p className="mt-1 text-xs text-muted-foreground">
          Not the same?{' '}
          <Button type="button" variant="link" size="sm" className="touch-target h-auto px-0 text-xs" disabled={disabled} onClick={onForget} aria-label={`Forget that ${entryName} means ${match.candidate.name}`} data-testid="product-choice-forget">
            Forget
          </Button>
        </p>
      )}
    </div>
  );
}
