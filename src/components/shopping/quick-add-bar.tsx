'use client';

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FieldError, fieldErrorProps } from '@/components/field-error';
import { toast } from '@/hooks/use-toast';
import { MAX_QUICK_ADD_ITEMS, mergeRetryText, parseQuickAdd, quickAddFailureMessage, type QuickAddEntry } from '@/lib/shopping/items';
import { failedEntries, notAddedNotice, type QuickAddOutcome } from '@/lib/shopping/quick-add-outcome';
import { isBrowserOffline } from '@/lib/firestore-offline';
import type { HouseholdAlias, ProductCandidate } from '@/lib/products/matching';
import { choicesToAsk, firstSuggestion, typingLine, type PendingChoice } from '@/lib/products/suggestion';
import { ProductChoice } from './product-choice';

/** A quick-add entry with the member's answer to a product-match question (SH3-4; see `AddEntry`). */
export type QuickAddSubmission = QuickAddEntry & { mergeTargetId?: string | null };

/** The question asked once for a submission: its entries and an answer per entry that needs one. */
type ChoiceRound = { text: string; entries: QuickAddEntry[]; pending: PendingChoice<QuickAddEntry>[]; answers: Record<number, string | null> };

export type { QuickAddOutcome };

type PendingChip = { id: number; names: string; label: string };

/**
 * The inline quick-add field pinned to the bottom of an open list (H07). It takes
 * one or several items in one go ("milk, eggs, 2 bread"); duplicates merge into
 * the existing needed item.
 *
 * Contract:
 * - Submitting parses the text into entries and clears the field at once. Those
 *   entries are the submission; anything typed afterwards is new input.
 * - While a save runs, another submit is ignored (the text stays in the field) and
 *   the button shows a spinner; Enter on an empty field shows an inline hint only
 *   when nothing is saving.
 * - When the save finishes, entries that failed are put back in front of whatever
 *   is in the field now, with an inline message naming them; on full success the
 *   field is left as the member has it. Saved entries are never put back.
 * - The wait is bounded (SH-4c): entries the save could not confirm in time leave
 *   the spinner and show in a "Still sending…" / "Checking…" chip under the field,
 *   so further adds work at once. When they settle, the chip goes; entries that
 *   finally failed are put back into the field with the inline message (Retry =
 *   press Add), so typed input is never lost and nothing is added twice.
 * - Focus stays in the field. Mount it with a key per list: if it unmounts while
 *   saving (another list or page was opened), failed entries are reported in a
 *   toast instead, since there is no field to put them back into.
 *
 * - Product matching (SH3-4), with `products` (the list's items and the pantry):
 *   while typing, the first entry that matches a still-needed item says so
 *   under the field ("Whole milk is already on the list · +1"). On submit, an
 *   entry that only resembles a needed item ("milk" for "Whole milk") is asked
 *   about once, before anything is saved or the field is cleared: "Increase
 *   quantity" or "Add as a new item", for every such entry in one panel.
 *   Names that differ only in case, punctuation or plurals merge on their own,
 *   as same-name merges always did. Offline nothing merges, so
 *   nothing is asked. Typing again drops the question. With `aliases` (the
 *   household's, learned from earlier "Increase quantity" answers) a name
 *   confirmed before is suggested as that product and asked with one tap; its
 *   question offers "Not the same? Forget" (`onForgetAlias`), which drops the
 *   question (Enter asks again without the alias).
 *
 * The Undo snackbar (SH-15a) is passed as `above` and drawn in the same sticky
 * dock, directly above the field (outside the form).
 */
/**
 * The dock under an open list: sticky above the phone tab bar, near the thumb.
 * `--dock-clearance` (globals.css) clears the tab bar, and its raised "+" where shown.
 */
const DOCK_CLASSES = 'sticky bottom-[var(--dock-clearance)] z-10 -mx-2 mt-4 space-y-2 md:bottom-2';

export function QuickAddBar({
  listName,
  onAdd,
  above,
  className,
  large = false,
  loading = false,
  placeholder = 'milk, eggs, 2 bread',
  onTextChange,
  hint,
  loadingText,
  products,
  aliases,
  onForgetAlias,
}: {
  listName: string;
  onAdd: (entries: QuickAddSubmission[]) => Promise<QuickAddOutcome>;
  /** The household's products to match against (SH3-4): the list's items and the pantry. Without it nothing is suggested or asked. */
  products?: readonly ProductCandidate[];
  /** The household's product aliases (SH3-4), passed to the matcher. */
  aliases?: readonly HouseholdAlias[];
  /** "Not the same? Forget" under an alias question: removes the alias typed as `entryName`. */
  onForgetAlias?: (entryName: string) => void;
  above?: ReactNode;
  /** Replaces the sticky dock's placement (the overview places the field itself). */
  className?: string;
  /** A taller field and button (the overview's always-visible quick add, SH-11b). */
  large?: boolean;
  /**
   * The list's items or categories are still loading: the field stays usable for
   * typing, but submitting waits ("Loading {list}…"), since a merge into an
   * already-needed item can only be found once the items are known.
   */
  loading?: boolean;
  placeholder?: string;
  /** The text as the member types it, and '' on submit (the open list filters its needed items by it, SH-18c). Never called for entries put back after a failed save. */
  onTextChange?: (text: string) => void;
  /** A status line under the field ("2 needed items match. Press Enter to add milk."). */
  hint?: string | null;
  /** The status line while `loading` (default "Loading {list}…"). */
  loadingText?: string;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [chips, setChips] = useState<PendingChip[]>([]);
  const [round, setRound] = useState<ChoiceRound | null>(null);
  // A question applies only to the text it was asked about: any change to the field,
  // typed or put back after a late failure, retires it, so an answer never saves the
  // captured entries over (and clears) different text.
  const asking = round && round.text === value ? round : null;
  // The first typed entry that matches a still-needed item (SH3-4): deterministic, no AI.
  const typing = useMemo(() => {
    const first = products ? firstSuggestion(parseQuickAdd(value), products, { aliases }) : null;
    return first ? typingLine(first.suggestion.match, first.entry.quantity) : null;
  }, [products, aliases, value]);
  const busyRef = useRef(false);
  const chipIdRef = useRef(0);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldId = `quick-add-${useId().replace(/:/g, '')}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    // One save at a time; the ref also blocks a second Enter before re-render.
    if (busyRef.current) return;
    // Not yet: the text stays in the field and the status line says why.
    if (loading) return;
    const entries = parseQuickAdd(value);
    if (entries.length === 0) {
      setError('Type an item, or several separated by commas.');
      inputRef.current?.focus();
      return;
    }
    // A question is open for this text: it waits for the answers.
    if (asking) return;
    // Ask once, before anything is saved, about entries that only resemble a needed item.
    const pending = products && !isBrowserOffline() ? choicesToAsk(entries, products, { aliases }) : [];
    if (pending.length > 0) {
      setError(null);
      setRound({ text: value, entries, pending, answers: {} });
      return;
    }
    await save(entries);
  };

  /** One answer; once every question has one, the submission is saved with them. */
  const answer = (index: number, mergeTargetId: string | null) => {
    if (!asking) {
      setRound(null);
      return;
    }
    const answers = { ...asking.answers, [index]: mergeTargetId };
    if (asking.pending.some((choice) => !(choice.index in answers))) {
      setRound({ ...asking, answers });
      return;
    }
    setRound(null);
    void save(asking.entries.map((entry, at) => (at in answers ? { ...entry, mergeTargetId: answers[at] } : entry)));
  };

  const save = async (entries: QuickAddSubmission[]) => {
    if (busyRef.current) return;
    // The submitted entries are a snapshot; the field is free for new input.
    setValue('');
    onTextChange?.('');
    setError(null);
    busyRef.current = true;
    setBusy(true);
    let failed: QuickAddEntry[] = entries;
    try {
      const outcome = await onAdd(entries);
      failed = failedEntries(outcome, entries);
      if (outcome?.pending) trackPending(outcome.pending);
    } catch {
      failed = entries;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
        setValue((current) => mergeRetryText(failed, current));
        setError(quickAddFailureMessage(failed));
        inputRef.current?.focus();
      } else {
        const notice = notAddedNotice(listName, failed);
        if (notice) toast(notice);
      }
    }
  };

  // Entries still waiting for an answer: a chip until they settle; late failures
  // go back into the field like any failure.
  const trackPending = (pending: NonNullable<QuickAddOutcome>['pending'] & object) => {
    chipIdRef.current += 1;
    const id = chipIdRef.current;
    setChips((current) => [...current, { id, names: pending.entries.map((entry) => entry.name).join(', '), label: pending.label }]);
    void pending.settled.catch(() => pending.entries).then((lateFailed) => {
      if (!mountedRef.current) {
        const notice = notAddedNotice(listName, lateFailed);
        if (notice) toast(notice);
        return;
      }
      setChips((current) => current.filter((chip) => chip.id !== id));
      if (lateFailed.length > 0) {
        // The field changes under an open question: it no longer applies (asked again on Enter).
        setRound(null);
        setValue((current) => mergeRetryText(lateFailed, current));
        setError(quickAddFailureMessage(lateFailed));
      }
    });
  };

  return (
    <div className={className ?? DOCK_CLASSES}>
    {above}
    <form
      onSubmit={submit}
      className="surface-glass rounded-xl border p-2 shadow-overlay"
      aria-label={`Quick add to ${listName}`}
      aria-busy={busy}
    >
      <label htmlFor={fieldId} className="sr-only">Items to add to {listName}</label>
      <div className="flex items-center gap-2">
        <Input
          ref={inputRef}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            // New text is a new submission: an open question no longer applies.
            if (round) setRound(null);
            // Only what the member types filters the list: entries put back after a
            // failed save are shown with their error, never as a filter.
            onTextChange?.(event.target.value);
            if (error) setError(null);
          }}
          placeholder={placeholder}
          autoComplete="off"
          enterKeyHint="done"
          maxLength={MAX_QUICK_ADD_ITEMS * 40}
          className={large ? 'h-14 flex-1 text-lg md:text-lg coarse:text-lg' : 'h-11 flex-1 [@media(pointer:coarse)]:h-12'}
          {...fieldErrorProps(fieldId, error)}
        />
        <Button type="submit" disabled={busy || loading} aria-label={`Add to ${listName}`} className={large ? 'h-14 min-w-14 shrink-0 px-5 text-base' : 'h-11 min-w-11 shrink-0 [@media(pointer:coarse)]:h-12 [@media(pointer:coarse)]:min-w-12'}>
          {busy || loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
          <span className="ml-1 hidden sm:inline">Add</span>
        </Button>
      </div>
      <FieldError id={fieldId} className="mt-1.5 px-1">{error}</FieldError>
      {asking && (
        <div className="mt-2 space-y-2" role="group" aria-label="Already on the list" data-testid="quick-add-choices">
          {asking.pending.filter((choice) => !(choice.index in asking.answers)).map((choice) => (
            <ProductChoice
              key={choice.index}
              entryName={choice.entry.name}
              quantity={choice.entry.quantity}
              suggestion={choice.suggestion}
              // Focus stays in the field (the phone keyboard stays up); the answers are a tap away.
              disabled={busy}
              onIncrease={() => answer(choice.index, choice.suggestion.match.candidate.id)}
              onAddNew={() => answer(choice.index, null)}
              onForget={onForgetAlias ? () => {
                // The question came from the alias: it no longer applies (Enter asks again).
                setRound(null);
                inputRef.current?.focus();
                onForgetAlias(choice.entry.name);
              } : undefined}
            />
          ))}
        </div>
      )}
      {typing && !asking && !error && <p role="status" aria-live="polite" className="mt-1.5 px-1 text-sm text-muted-foreground" data-testid="quick-add-suggestion">{typing}</p>}
      {hint && !error && <p role="status" aria-live="polite" className="mt-1.5 px-1 text-sm text-muted-foreground" data-testid="quick-add-hint">{hint}</p>}
      {loading && <p role="status" className="mt-1.5 px-1 text-sm text-muted-foreground" data-testid="quick-add-loading">{loadingText ?? `Loading ${listName}…`}</p>}
      {chips.length > 0 && (
        <ul className="mt-1.5 flex flex-wrap gap-1.5 px-1" role="status" aria-live="polite" data-testid="quick-add-pending">
          {chips.map((chip) => (
            <li key={chip.id} className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
              <span>{chip.label} {chip.names}</span>
            </li>
          ))}
        </ul>
      )}
    </form>
    </div>
  );
}
