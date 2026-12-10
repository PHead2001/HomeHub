'use client';

// The household brief's AI rewrite on a registered wall tablet (audit 3 SH3-24, owner decision
// OD-5 level 0; docs/modules/devices/README.md, "AI on tablets"). Loaded only on a tablet's
// dashboard (next/dynamic from the morning brief), so the personal dashboard never carries it.
// The sparkle asks "Who's here?" (the request is charged to that person's AI quota and the
// household's tablet cap) and runs `ai.overview` on the server: HomeHub's exact household facts
// (everyone's chores, shopping, pantry, maintenance, pets; only sections on for this tablet that
// the person may view; never their notifications or membership facts), worded by the model. The
// line shows the AI text with an "AI-written" marker and "Show plain brief"; unavailable AI says
// why and the plain brief stays. Nothing is stored.

import { useEffect, useRef, useState } from 'react';
import { Loader2, RotateCcw, Sparkles } from 'lucide-react';
import { rewriteBriefFromTabletAction } from '@/app/devices/ai-actions';
import { tabletAiUnavailableCopy, type TabletBriefAnswer } from '@/lib/devices/tablet-ai';
import { useTablet } from './tablet-context';

export default function TabletBriefAi({ onNarrative }: {
  /** The AI wording to show in the brief's place, or null for the plain brief. */
  onNarrative: (summary: string | null) => void;
}) {
  const { runAction, idToken, householdId, person, shell } = useTablet();
  const [loading, setLoading] = useState(false);
  const [shown, setShown] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // "Show plain brief" makes a late answer stale.
  const revision = useRef(0);
  useEffect(() => () => onNarrative(null), [onNarrative]);

  const rewrite = async () => {
    if (loading) return;
    const mine = ++revision.current;
    setLoading(true);
    setNote(null);
    let answer: TabletBriefAnswer | null = null;
    let actorUid: string | undefined;
    try {
      await runAction({
        capability: 'ai.overview',
        label: 'Rewrite the brief with AI',
        execute: async (actor) => {
          actorUid = actor.actorUid;
          const reply = await rewriteBriefFromTabletAction({ idToken: await idToken(), householdId, actorUid: actor.actorUid, ...(actor.pinSessionId ? { pinSessionId: actor.pinSessionId } : {}) })
            .catch(() => ({ ok: false as const, code: 'failed' as const }));
          if (!reply.ok) return reply;
          answer = reply.data;
          return { ok: true };
        },
      });
      if (mine !== revision.current) return;
      const result = answer as TabletBriefAnswer | null;
      if (result?.narrative) {
        onNarrative(result.narrative.summary);
        setShown(true);
      } else if (result?.ai.status === 'unavailable') {
        setNote(tabletAiUnavailableCopy(result.ai.reason, person(actorUid)?.name));
      }
    } finally {
      if (mine === revision.current) setLoading(false);
    }
  };
  const reset = () => {
    revision.current += 1;
    setLoading(false);
    setShown(false);
    setNote(null);
    onNarrative(null);
  };
  // The resting view stays up for days: the AI wording goes when the person is forgotten (Done,
  // the idle return, ambient), so a morning's rewrite never stands in for the evening's brief.
  // Forgetting also voids a rewrite still on its way (Codex #376): its late answer is dropped,
  // whether or not anything was shown yet. (While "Who's here?" is asking nobody is chosen yet,
  // but nothing changes then, so a first rewrite is never voided by its own question.)
  const faceGone = !shell.face;
  useEffect(() => {
    // Follows the shell's face memory (external to this component): forgetting the person ends the rewrite.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (faceGone) reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [faceGone]);
  const label = loading ? 'Rewriting the brief with AI' : 'Rewrite the brief with AI';
  return (
    <>
      <button
        type="button"
        onClick={() => void rewrite()}
        disabled={loading}
        aria-label={label}
        title={label}
        data-testid="brief-ai-rewrite"
        className="-mt-2 inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-primary disabled:opacity-60"
      >
        {loading ? <Loader2 aria-hidden className="h-5 w-5 animate-spin" /> : <Sparkles aria-hidden className="h-5 w-5" />}
      </button>
      <div className="basis-full" role="status" aria-live="polite">
        {shown && (
          <p className="flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground">
            <span className="inline-flex items-center gap-1" data-testid="brief-ai-marker"><Sparkles aria-hidden className="h-3.5 w-3.5" /> AI-written from HomeHub&apos;s exact counts</span>
            <button type="button" onClick={reset} className="inline-flex min-h-12 items-center gap-1 underline-offset-4 hover:underline" data-testid="brief-ai-plain">
              <RotateCcw aria-hidden className="h-3.5 w-3.5" /> Show plain brief
            </button>
          </p>
        )}
        {note && <p className="text-sm text-muted-foreground" data-testid="brief-ai-unavailable">{note}</p>}
      </div>
    </>
  );
}
