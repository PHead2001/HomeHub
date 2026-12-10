'use client';

import { useEffect, useState } from 'react';
import { collection, limit as limitTo, onSnapshot, orderBy, query, where, type Query, type QuerySnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useSettledPetAccess } from './pet-access';
import { petListenerKey, petSnapshotListener, type LiveFailure } from '@/lib/pets/live-listener';
import { useLiveRecovery } from '@/lib/live/live-recovery';
import { behaviourEntries, headlineNote, pinnedNotes, PINNED_NOTES_MAX, readNote, type PetNote } from '@/lib/pets/notes';
import { readWeight, trendEntries, trendWindowStart, weightHistory, weightTrend, WEIGHT_TREND_POINTS, type WeightEntry, type WeightTrend, type WeightUnit } from '@/lib/pets/weights';
import { NoteChangedError } from '@/lib/pets/record-transaction';
import type { NoteDraft, NoteTag } from '@/lib/pets/notes';
import { deletePetLogPress, newPetsOpId, PetsRecordRefused, runPetsRecord, type PetsRecordOutcome } from '@/lib/pets/personal-records';

/* ------------------------------------------------------------------------- */
/* Writes: server operations through the personal queue (EH-23 part 2)        */
/* ------------------------------------------------------------------------- */
// Each is the operation a wall tablet runs (src/lib/server/pet-records.ts), sent through this
// device's personal offline queue (src/lib/pets/personal-records.ts): offline it is stored on
// this device and the notes and weights lists show it as pending (`pendingNotes`,
// `pendingWeights`, `pendingNoteChanges`, `pendingDeletes` in src/lib/pets/personal-writes.ts).

type Author = { uid: string; name: string };
type Where = { householdId: string; petId: string; petName?: string };
const sessionOf = (input: Where, author: Author) => ({ uid: author.uid, householdId: input.householdId });

/** A note or pinned fact, under the opened form's opId (one add, one note). */
export const createNote = (input: Where & { opId: string; draft: NoteDraft; author: Author }): Promise<PetsRecordOutcome> =>
  runPetsRecord({
    session: sessionOf(input, input.author),
    capability: 'pets.note.add',
    opId: input.opId,
    intent: { petId: input.petId, text: input.draft.text, tag: input.draft.tag || null, pinned: input.draft.pinned, ...(input.draft.pinned || !input.draft.day ? {} : { day: input.draft.day }) },
    display: { petName: input.petName, byName: input.author.name },
  });

/** A note changed or removed since the form opened (`changed`, `gone`): the dialog says so. */
const asNoteError = (error: unknown): never => {
  if (error instanceof PetsRecordRefused && (error.reason === 'changed' || error.reason === 'gone')) throw new NoteChangedError(error.reason === 'gone');
  throw error;
};

/** A note's text and tag, bound to what the form opened with. */
export const editNote = (input: Where & { noteId: string; expected: { text: string; tag: NoteTag | null }; text: string; tag: NoteTag | null; editor: Author }): Promise<PetsRecordOutcome> =>
  runPetsRecord({
    session: sessionOf(input, input.editor),
    capability: 'pets.note.editPinned',
    opId: newPetsOpId(),
    intent: { petId: input.petId, noteId: input.noteId, expected: input.expected, text: input.text, tag: input.tag },
    display: { petName: input.petName, byName: input.editor.name },
  }).catch(asNoteError);

/** Pin a note (a pinned one is shown first) or unpin it. */
export const setNotePinned = (input: Where & { noteId: string; pinned: boolean; author: Author }): Promise<PetsRecordOutcome> =>
  runPetsRecord({
    session: sessionOf(input, input.author),
    capability: input.pinned ? 'pets.note.pin' : 'pets.note.unpin',
    opId: newPetsOpId(),
    intent: { petId: input.petId, noteId: input.noteId },
    display: { petName: input.petName, byName: input.author.name },
  }).catch(asNoteError);

export const deleteNote = (input: Where & { noteId: string; author: Author }): Promise<PetsRecordOutcome> =>
  runPetsRecord({
    session: sessionOf(input, input.author),
    capability: 'pets.note.delete',
    opId: newPetsOpId(),
    intent: { petId: input.petId, noteId: input.noteId },
    display: { petName: input.petName, byName: input.author.name },
  });

/** A weighing, under the opened form's opId. `day`: an earlier household day, or blank for now. */
export const createWeight = (input: Where & { opId: string; value: number; unit: WeightUnit; day: string; author: Author }): Promise<PetsRecordOutcome> =>
  runPetsRecord({
    session: sessionOf(input, input.author),
    capability: 'pets.weight.add',
    opId: input.opId,
    intent: { petId: input.petId, value: input.value, unit: input.unit, ...(input.day ? { day: input.day } : {}) },
    display: { petName: input.petName, byName: input.author.name },
  });

export const deleteWeight = (input: Where & { weightId: string; author: Author }): Promise<PetsRecordOutcome> =>
  deletePetLogPress({ session: sessionOf(input, input.author), petId: input.petId, kind: 'weights', logId: input.weightId, petName: input.petName });

/* ------------------------------------------------------------------------- */
/* Live reads                                                                 */
/* ------------------------------------------------------------------------- */

type LiveDocs<T> = {
  /** `base#limit` of the subscription that answered. */
  key: string | null;
  items: T[];
  size: number;
  loaded: boolean;
  failed: LiveFailure;
  error: unknown;
};

export type LiveList<T> = {
  items: T[];
  loading: boolean;
  error: unknown;
  failure?: LiveFailure;
  hasMore: boolean;
  loadingMore: boolean;
};

/**
 * One live, limited query with the Pets resilient listener (PE-8g): a failed
 * read resubscribes on its own and is reported (never as an empty list); a
 * larger limit of the same query keeps the items already shown while it loads
 * ("Load more", PE-21h); another pet's items never show.
 */
function useLiveDocs<T>(scope: string | null, max: number, build: (() => Query) | null, read: (id: string, data: Record<string, unknown>) => T): LiveList<T> {
  const [state, setState] = useState<LiveDocs<T>>({ key: null, items: [], size: 0, loaded: false, failed: false, error: null });
  // Keyed on the settled access (`useSettledPetAccess`, P3's pattern): nothing subscribes
  // until membership has loaded (the list reads as loading, never empty), and a listener
  // refused before access returned, or for another member, is recreated, never kept refused.
  const access = useSettledPetAccess();
  const base = access ? petListenerKey(scope, access) : null;
  const key = base ? `${base}#${max}` : null;

  const revalidate = useLiveRecovery();
  useEffect(() => {
    if (!key || !build) return;
    const handle = petSnapshotListener<QuerySnapshot>(
      (next, error) => onSnapshot(build(), { includeMetadataChanges: true }, next, error),
      {
        revalidate,
        next: (snapshot) => {
          setState({
            key,
            items: snapshot.docs.map((entry) => read(entry.id, entry.data({ serverTimestamps: 'estimate' }))),
            size: snapshot.size,
            loaded: true,
            failed: false,
            error: null,
          });
        },
        status: (status) => {
          if (status.kind === 'live') return;
          console.error('Error loading pet records:', status.error);
          setState((previous) => ({ ...previous, key, failed: status.kind, error: status.error ?? new Error('unavailable'), loaded: previous.key === key && previous.loaded }));
        },
      },
    );
    return () => handle.stop();
    // `build` and `read` are derived from the key's parts; the key identifies the query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, revalidate]);

  if (scope && !access) return { items: [], loading: true, error: null, hasMore: false, loadingMore: false };
  if (!key) return { items: [], loading: false, error: null, hasMore: false, loadingMore: false };
  if (state.key !== key) {
    const previousMax = base && state.key?.startsWith(`${base}#`) ? Number(state.key.slice(base.length + 1)) : Number.NaN;
    if (!state.error && state.loaded && Number.isFinite(previousMax) && previousMax < max) {
      return { items: state.items, loading: false, error: null, hasMore: true, loadingMore: true };
    }
    return { items: [], loading: true, error: null, hasMore: false, loadingMore: false };
  }
  if (state.error) return { items: [], loading: false, error: state.error, failure: state.failed || 'retrying', hasMore: false, loadingMore: false };
  return { items: state.items, loading: false, error: null, hasMore: state.size >= max, loadingMore: false };
}

const notesRef = (householdId: string, petId: string) => collection(db, 'households', householdId, 'pets', petId, 'notes');
const weightsRef = (householdId: string, petId: string) => collection(db, 'households', householdId, 'pets', petId, 'weights');

/** One page of pinned notes (more than the cap, so a race past it still shows on the first page). */
export const PINNED_PAGE = PINNED_NOTES_MAX * 2;

/**
 * A pet's pinned notes, live (PE-29b/c), newest pin first: ordered by
 * `pinnedAt` (single-field index). The rules keep `pinnedAt` on exactly the
 * pinned notes (stamped on pin, removed on unpin), so this query returns every
 * pinned note and nothing else, and the newest pin (the card's headline) is
 * always on the first page. More than a page is paged (`hasMore`, "Load
 * more"), never silently cut: the behaviour list leaves pinned notes out, so a
 * dropped one would be in neither list. The card line and the Notes tab's
 * first page are the same query (one listener target).
 */
export function usePinnedNotes(householdId: string | null | undefined, petId: string, max: number = PINNED_PAGE): LiveList<PetNote> & { headline: PetNote | null } {
  const base = householdId ? `${householdId}/${petId}/pinned` : null;
  const list = useLiveDocs(base, max, householdId ? () => query(notesRef(householdId, petId), orderBy('pinnedAt', 'desc'), limitTo(max)) : null, readNote);
  const items = pinnedNotes(list.items);
  return { ...list, items, headline: headlineNote(items) };
}

/** A pet's behaviour entries (unpinned notes), newest first, live, paginated (PE-29d, PE-21h). */
export function useBehaviourEntries(householdId: string | null | undefined, petId: string, max: number): LiveList<PetNote> {
  const base = householdId ? `${householdId}/${petId}/notes` : null;
  // Ordered by `date` (one field); pinned notes in the window are left out here, as the pinned list shows them.
  const list = useLiveDocs(base, max, householdId ? () => query(notesRef(householdId, petId), orderBy('date', 'desc'), limitTo(max)) : null, readNote);
  return { ...list, items: behaviourEntries(list.items) };
}

/** A pet's weights, newest first, live, paginated (PE-28b/c, PE-21h). */
export function usePetWeights(householdId: string | null | undefined, petId: string, max: number): LiveList<WeightEntry> {
  const base = householdId ? `${householdId}/${petId}/weights` : null;
  return useLiveDocs(base, max, householdId ? () => query(weightsRef(householdId, petId), orderBy('date', 'desc'), limitTo(max)) : null, readWeight);
}

export type LiveTrend = { trend: WeightTrend | null; loading: boolean; error: unknown; failure?: LiveFailure };

/**
 * A pet's weight trend, live (PE-28c), independent of the paged history: the
 * newest `WEIGHT_TREND_POINTS` weighings (the latest, the one before it and the
 * sparkline) and the earliest weighing in the 90 days before the latest
 * (`trendWindowStart`, one document), so the baseline and direction never change
 * when "Load more" grows the history. Both queries are bounded and on `date`
 * alone (single-field index). While a query reloads (a new latest weighing
 * moves the window) the last settled trend for this pet and unit stays shown,
 * so the card never flickers to a skeleton.
 */
export function useWeightTrend(householdId: string | null | undefined, petId: string, unit: WeightUnit, timeZone: string | null): LiveTrend {
  const recent = useLiveDocs(householdId ? `${householdId}/${petId}/weight-trend` : null, WEIGHT_TREND_POINTS, householdId ? () => query(weightsRef(householdId, petId), orderBy('date', 'desc'), limitTo(WEIGHT_TREND_POINTS)) : null, readWeight);
  const newest = recent.loading || recent.error ? null : (weightHistory(recent.items)[0]?.date ?? null);
  const since = newest ? trendWindowStart(newest).getTime() : null;
  const baseline = useLiveDocs(
    householdId && since !== null ? `${householdId}/${petId}/weight-trend-since-${since}` : null,
    1,
    householdId && since !== null ? () => query(weightsRef(householdId, petId), where('date', '>=', new Date(since)), orderBy('date', 'asc'), limitTo(1)) : null,
    readWeight,
  );
  const error = recent.error || baseline.error;
  const loading = !error && (recent.loading || (since !== null && baseline.loading));
  const trend = loading || error ? null : weightTrend(trendEntries(recent.items, baseline.items), unit, { timeZone });

  const signature = `${householdId}|${petId}|${unit}`;
  const [kept, setKept] = useState<{ signature: string; trend: WeightTrend | null; text: string } | null>(null);
  const text = loading || error ? null : JSON.stringify(trend);
  if (text !== null && (kept?.signature !== signature || kept.text !== text)) setKept({ signature, trend, text });
  if (error) return { trend: null, loading: false, error, failure: recent.failure || baseline.failure || 'retrying' };
  if (loading && kept?.signature === signature) return { trend: kept.trend, loading: false, error: null };
  return { trend, loading, error: null };
}
