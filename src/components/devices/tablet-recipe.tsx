'use client';

// "Cook something" on a registered wall tablet (audit 3 SH3-24, owner decision OD-5 level 1;
// docs/modules/devices/README.md, "AI on tablets"). Opened from the Use soon row in Shopping and
// from the Pantry view's "What can I cook?", and loaded only then (next/dynamic), so neither view
// carries it. One recipe from the household's usable pantry stock, made on the server as the
// person chosen in "Who's here?" (`ai.recipe`, face, their own shopping.view; charged to their AI
// quota and the household's tablet cap). The tablet sends no pantry data: the server reads it,
// soonest expiry first, so what is about to go off leads, and expired stock is left out. Missing
// ingredients go onto the list one tap each through the ordinary `shopping.add` (with its Undo).
// Nothing else is saved. Unavailable AI says why; too little stock says so before any AI.

import { useEffect, useRef, useState } from 'react';
import { Loader2, Plus, RotateCcw } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { generateRecipeFromTabletAction } from '@/app/devices/ai-actions';
import { tabletAiUnavailableCopy, type TabletRecipeAnswer } from '@/lib/devices/tablet-ai';
import type { KitchenList } from '@/lib/devices/tablet-shopping';
import { formOpAfter } from '@/lib/devices/device-action-answers';
import { useBackCloses } from '@/hooks/use-back-closes';
import { useTablet } from './tablet-context';

type State =
  | { kind: 'asking' }
  | { kind: 'answer'; answer: TabletRecipeAnswer; name: string | undefined }
  | { kind: 'stopped' };

const BIG = 'inline-flex min-h-14 items-center justify-center gap-2 rounded-xl px-4 text-lg font-medium disabled:opacity-60';

export default function TabletRecipeDialog({ open, onOpenChange, list }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The list missing ingredients go onto (Shopping's chosen list), or null when there is none. */
  list: KitchenList | null;
}) {
  const { runAction, idToken, householdId, person, prompting } = useTablet();
  const [state, setState] = useState<State>({ kind: 'asking' });
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());
  const inFlight = useRef(false);

  const ask = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setState({ kind: 'asking' });
    setAdded(new Set());
    let answer: TabletRecipeAnswer | null = null;
    let actorUid: string | undefined;
    try {
      const outcome = await runAction({
        capability: 'ai.recipe',
        label: 'Cook something',
        execute: async (actor) => {
          actorUid = actor.actorUid;
          const reply = await generateRecipeFromTabletAction({ idToken: await idToken(), householdId, actorUid: actor.actorUid, ...(actor.pinSessionId ? { pinSessionId: actor.pinSessionId } : {}) })
            .catch(() => ({ ok: false as const, code: 'failed' as const }));
          if (!reply.ok) return reply;
          answer = reply.data;
          return { ok: true };
        },
      });
      // Nobody chosen, or refused (the shell said why): nothing more to show.
      setState(outcome.ok && answer ? { kind: 'answer', answer, name: person(actorUid)?.name } : { kind: 'stopped' });
    } finally {
      inFlight.current = false;
    }
  };

  // One request each time the dialog opens; "Try again" asks for another.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) void ask();
    wasOpen.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // One add per missing ingredient at a time (Codex #376): a second tap while it is on its way
  // does nothing, and its opId is kept across retries until the add is applied or saved on the
  // tablet (`formOpAfter`), so a retry after a lost answer replays on the server instead of
  // raising the item's quantity a second time. Keyed by list and name (a list id has no "/").
  const adding = useRef(new Set<string>());
  const [pendingAdds, setPendingAdds] = useState<ReadonlySet<string>>(new Set());
  const addOps = useRef(new Map<string, string>());
  const addMissing = async (name: string) => {
    if (!list) return;
    const key = `${list.id}/${name}`;
    if (adding.current.has(key)) return;
    adding.current.add(key);
    setPendingAdds(new Set(adding.current));
    const opId = addOps.current.get(key) ?? crypto.randomUUID();
    addOps.current.set(key, opId);
    try {
      const outcome = await runAction({ capability: 'shopping.add', label: `Add ${name}`, opId, intent: { listId: list.id, entries: [{ name, quantity: 1 }] },
        // Undone (the Undo toast), or a queued add dropped at sync: the ingredient is off the list
        // again, so its Add button comes back (Codex #376).
        onReverted: () => setAdded((current) => {
          const next = new Set(current);
          next.delete(name);
          return next;
        }),
      });
      if (formOpAfter(outcome) === 'renew') addOps.current.delete(key);
      if (outcome.ok || outcome.queued) setAdded((current) => new Set(current).add(name));
    } finally {
      adding.current.delete(key);
      setPendingAdds(new Set(adding.current));
    }
  };

  // Android Back closes the recipe (Codex #376), as it does the tablet's other dialogs. The entry
  // is held while the dialog steps aside for "Who's here?" or the PIN pad, which open above it,
  // so Back first cancels the question and then closes the recipe.
  useBackCloses(open, () => onOpenChange(false));

  const answer = state.kind === 'answer' ? state.answer : null;
  const recipe = answer?.status === 'ok' ? answer.recipe : null;
  return (
    // "Who's here?" or the PIN pad asked by this dialog's own request steps in front: the dialog
    // steps aside meanwhile (its state stays) and comes back when the question is answered.
    <Dialog open={open && !prompting} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[min(90vh,calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px)))] max-w-3xl overflow-y-auto" data-testid="tablet-recipe">
        <DialogHeader>
          <DialogTitle className="text-2xl">{recipe ? recipe.recipeTitle : 'Cook something'}</DialogTitle>
          <DialogDescription className="text-base">
            {recipe ? recipe.description : 'A recipe from what is in the pantry, using what goes off soonest first. Uses one AI request.'}
          </DialogDescription>
        </DialogHeader>
        <div role="status" aria-live="polite">
          {state.kind === 'asking' && (
            <p className="flex items-center gap-2 text-lg text-muted-foreground"><Loader2 aria-hidden className="h-5 w-5 animate-spin" /> Looking in the pantry…</p>
          )}
          {answer?.status === 'too_few' && (
            <p className="text-lg" data-testid="tablet-recipe-too-few">A recipe needs at least two things in the pantry that haven&apos;t expired.</p>
          )}
          {answer?.status === 'unavailable' && state.kind === 'answer' && (
            <p className="text-lg" data-testid="tablet-recipe-unavailable">{tabletAiUnavailableCopy(answer.reason, state.name)}</p>
          )}
        </div>
        {recipe && (
          <div className="space-y-4 text-lg" data-testid="tablet-recipe-card">
            <p className="text-base text-muted-foreground">Prep {recipe.prepTime} · Cook {recipe.cookTime}</p>
            {recipe.ingredients.used.length > 0 && (
              <section>
                <h3 className="font-semibold">From the pantry</h3>
                <ul className="list-disc pl-6">
                  {recipe.ingredients.used.map((item) => <li key={item.pantryItem}>{item.line}</li>)}
                </ul>
              </section>
            )}
            {recipe.ingredients.needed.length > 0 && (
              <section>
                <h3 className="font-semibold">Missing</h3>
                <ul className="space-y-2">
                  {recipe.ingredients.needed.map((item) => (
                    <li key={item.name} className="flex items-center justify-between gap-3" data-testid="tablet-recipe-needed">
                      <span>{item.line}</span>
                      {list && (
                        <button
                          type="button"
                          disabled={added.has(item.name) || pendingAdds.has(`${list.id}/${item.name}`)}
                          onClick={() => void addMissing(item.name)}
                          className={`${BIG} border bg-card`}
                          data-testid="tablet-recipe-add"
                        >
                          {added.has(item.name) ? 'On the list' : <><Plus aria-hidden className="h-5 w-5" /> Add to {list.name}</>}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <section>
              <h3 className="font-semibold">Steps</h3>
              <ol className="list-decimal space-y-1 pl-6">
                {recipe.instructions.map((step, index) => <li key={index}>{step}</li>)}
              </ol>
            </section>
            <p className="text-sm text-muted-foreground">AI-written. Check allergies and food safety yourself.</p>
          </div>
        )}
        {state.kind !== 'asking' && (
          <div className="flex justify-end">
            <button type="button" onClick={() => void ask()} className={`${BIG} border bg-card`} data-testid="tablet-recipe-again">
              <RotateCcw aria-hidden className="h-5 w-5" /> Try again
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
