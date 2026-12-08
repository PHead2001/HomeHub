'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getAiActionContext, unwrapAiActionResult } from '@/ai/client';
import { lookupBarcode } from '@/ai/flows/lookup-barcode-flow';
import { Button } from '@/components/ui/button';
import { ToastAction } from '@/components/ui/toast';
import { useToast } from '@/hooks/use-toast';
import { isBrowserOffline } from '@/lib/firestore-offline';
import { playFeedback } from '@/lib/feedback';
import { localLibraryLookup, type LocalLibraryEntry } from '@/lib/barcode/library-fill';
import { countLibraryScan } from '@/lib/barcode/library-save';
import { lookupErrorMiss } from '@/lib/barcode/lookup-outcome';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { buildProductCard } from '@/lib/barcode/product-card';
import { cardCorrection, cardDraft, listInput, listMatch, oneMore, type ListMatch, pendingSortItems, putInput, readLastShelf, rememberLastShelf, withAcceptedPhoto, withLaterRepeats, withLateSort, type ScanCardDraft } from '@/lib/barcode/scan-card';
import { cardClosed, cardOpened, decideScan, morePending, NO_CARD, pendingFor, queueWaiting, type PendingMore, type RepeatState, type WaitingScan } from '@/lib/barcode/scan-repeat';
import { createCardPhoto, NO_CARD_PHOTO, type CardPhotoState } from '@/lib/barcode/card-photo';
import { readListItems } from '@/lib/barcode/product-stock';
import { uploadLibraryPhoto } from '@/lib/barcode/library-photo-upload';
import { addAnswerCopy, restockAnswerLine, type StationAddAnswer } from '@/lib/barcode/station';
import { downscaleErrorCopy, downscaleImage, PRODUCT_PHOTO_MAX_BYTES } from '@/lib/images/downscale';
import { shoppingCandidates } from '@/lib/products/matching';
import { useProductAliases } from '@/lib/shopping/product-aliases';
import { addToListFromCard, categorizeLate, correctLibraryProduct, putInPantryFromCard, undoScannerIntent, type ScannerAnswer } from '@/lib/scanner/scanner-client';
import { KEEP_PAGE_OPEN, scannerRefusalCopy, scannerUndoCopy, storedOnDevice } from '@/lib/scanner/copy';
import { browserStorage } from '@/lib/shopping/overview';
import { USED_UP_UNDO_MS, packageChangeToast } from '@/lib/shopping/pantry-batches';
import type { BarcodeLookupOutput } from '@/lib/server/barcode-lookup';
import type { ShoppingListItem } from '@/lib/types';
import { localDay, safeTimeZone } from '@functions/shared/calendar';
import type { ScanSource } from '../barcode-scanner';
import { ScanCard } from './scan-card';

const scanKey = (code: string) => {
  const normalized = normalizeGtin(code);
  return normalized.ok ? normalized.id : code;
};

export type ListScanCardOptions = {
  householdId: string | null;
  uid: string | null;
  timeZone: string | null;
  /** Where Add to list sends (null: Add to list is unavailable on this card). */
  list: { id: string; name: string } | null;
  /** The button drawn as the primary one: Add to list on the shopping list, Put in pantry on the pantry form. */
  highlighted?: 'pantry' | 'list';
  items: readonly ShoppingListItem[];
  /** False while `items` is still loading: Add to list then reads the list's items before it sends (never "no match" by default). */
  itemsReady?: boolean;
  aisles: readonly string[];
  library: ReadonlyMap<string, LocalLibraryEntry> | null;
  /** Before any lookup: true when the host dealt with the scan itself (Scan to tick's tick). */
  beforeLookup?: (code: string) => boolean;
  /** After the lookup: true when the host dealt with it (a tick); false opens the card. */
  afterLookup?: (code: string, result: BarcodeLookupOutput) => boolean;
};

/**
 * The scan card on the shopping list's and the pantry form's scanners (SH3-22, SH3-23, BL3-3,
 * BL3-1): Add Item's Scan Barcode, Scan to tick's product that is not on the list, and the pantry
 * form's Scan Barcode. A scan the host does not handle itself opens the card under the camera with
 * the host's action highlighted (Add to list to the open list, or Put in pantry); its tap goes through the personal offline queue (`card.list`,
 * `card.pantry`, `library.update`) with a 10 s Undo toast, and the scanner keeps scanning.
 * Repeats follow `decideScan`: one card per product in view, a typed second scan is one more.
 */
export function useListScanCard(options: ListScanCardOptions): {
  onScan: (code: string, source?: ScanSource) => void;
  cardOpen: boolean;
  reset: () => void;
  panel: ReactNode;
} {
  const { householdId, uid, timeZone, list, items, aisles } = options;
  const { toast, toastError } = useToast();
  const [card, setCard] = useState<{ draft: ScanCardDraft; note: string | null } | null>(null);
  const [cardBusy, setCardBusy] = useState(false);
  const [looking, setLooking] = useState(false);
  const [line, setLine] = useState<string | null>(null);
  // The last action's Undo, also inside the scanner: a toast behind the modal scanner cannot be tapped.
  const [lastUndo, setLastUndo] = useState<{ title: string; run: () => void } | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (undoTimer.current) clearTimeout(undoTimer.current); }, []);
  // The card's optional photo, scoped to its card (`createCardPhoto`): a photo still being shrunk
  // goes with its card's action, and never onto the next card.
  const [photoState, setPhotoState] = useState<CardPhotoState>(NO_CARD_PHOTO);
  const cardPhoto = useMemo(() => createCardPhoto(setPhotoState), []);
  const repeat = useRef<RepeatState>(NO_CARD);
  // Products scanned while a card is open, each once with its deliberate repeats (`queueWaiting`).
  const waitingCodes = useRef<WaitingScan[]>([]);
  // Deliberate second scans of the product being looked up before its card is up: kept for that
  // product only (`morePending`), never handed to the next product's card.
  const pendingMore = useRef<PendingMore>(null);
  const cardShown = useRef(false);
  // Deliberate repeats on the open card, counted as they come: an action still getting ready (its
  // photo shrinking or uploading) sends the ones after its tap too (`withLaterRepeats`). One counter
  // per card (a new one when a card opens or the scanner closes): a later card's repeats never
  // change an earlier card's action.
  const cardRepeats = useRef({ count: 0 });
  // The matcher's question for an Add to list whose list was read only at the tap (its items were
  // still loading): asked on the card before anything is sent.
  const [askedMatch, setAskedMatch] = useState<ListMatch | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const generation = useRef(0);
  const handleScanRef = useRef<(code: string, source: ScanSource, carried?: number) => void>(() => undefined);
  // The host's latest callbacks and data (a lookup takes a moment; the list may change meanwhile).
  const latest = useRef(options);
  useEffect(() => { latest.current = options; });

  const session = useMemo(() => (householdId && uid ? { uid, householdId } : null), [householdId, uid]);
  const candidates = useMemo(() => shoppingCandidates(items, list?.id), [items, list?.id]);
  const aliases = useProductAliases(householdId);
  const liveMatch = useMemo(() => (card ? listMatch(card.draft, candidates, aliases) : ({ kind: 'none' } as const)), [card, candidates, aliases]);
  const match = askedMatch ?? liveMatch;

  const drainWaiting = useCallback(() => {
    const next = waitingCodes.current.shift();
    // A scanner closed before it runs drops it (its waiting list went with it).
    const session = generation.current;
    if (next) setTimeout(() => { if (session === generation.current) handleScanRef.current(next.code, 'typed', next.more); }, 0);
  }, []);
  const closeCard = useCallback(() => {
    repeat.current = cardClosed(repeat.current, Date.now());
    cardShown.current = false;
    cardPhoto.next();
    setCard(null);
    setAskedMatch(null);
    setCardBusy(false);
    drainWaiting();
  }, [drainWaiting, cardPhoto]);
  // The scanner closed: nothing waits, nothing is left open.
  const reset = useCallback(() => {
    generation.current += 1;
    repeat.current = NO_CARD;
    waitingCodes.current = [];
    pendingMore.current = null;
    cardShown.current = false;
    cardRepeats.current = { count: 0 };
    cardPhoto.next();
    setCard(null);
    setAskedMatch(null);
    setCardBusy(false);
    setLooking(false);
    setLine(null);
    setLastUndo(null);
  }, [cardPhoto]);

  // `started`: the scanner the scan was made on (taken when it was queued). A scan still queued
  // when that scanner closed is dropped before anything runs: no lookup, no tick, no card.
  const handleOne = useCallback(async (barcode: string, started: number) => {
    if (started !== generation.current) return;
    const host = latest.current;
    let opened = false;
    try {
      if (!host.householdId || ((host.highlighted ?? 'list') === 'list' && !host.list)) return;
      if (host.beforeLookup?.(barcode)) return;
      setLooking(true);
      let lookupFailed = false;
      let result: BarcodeLookupOutput | null = localLibraryLookup(host.library, barcode) as BarcodeLookupOutput | null;
      if (!result) {
        try {
          result = unwrapAiActionResult(await lookupBarcode({ barcode }, await getAiActionContext(host.householdId)));
        } catch (error) {
          // Offline, or the lookup could not answer: the card still opens, to be named by hand.
          if (!lookupErrorMiss(error, isBrowserOffline())) throw error;
          lookupFailed = true;
        }
      }
      // The scanner closed meanwhile: drop it.
      if (started !== generation.current) return;
      if (result?.source === 'unavailable') lookupFailed = true;
      if (result && latest.current.afterLookup?.(barcode, result)) return;
      const fromLibrary = result?.source === 'household' && result.libraryItem ? result.libraryItem : null;
      // BL-23: a scan that found a saved product counts toward its favourites.
      if (fromLibrary) countLibraryScan(host.householdId, fromLibrary.id);
      const fromOpenFoodFacts = result?.source === 'open_food_facts' && result.productName ? result : null;
      const prefill = buildProductCard({
        barcode: fromLibrary?.id ?? scanKey(barcode),
        library: fromLibrary as unknown as Record<string, unknown> | null,
        openFoodFacts: fromOpenFoodFacts as unknown as Record<string, unknown> | null,
        householdAisles: latest.current.aisles,
      });
      let draft = cardDraft(prefill, { lastShelf: readLastShelf(browserStorage()) });
      for (let more = pendingFor(pendingMore.current, scanKey(barcode)); more > 0; more -= 1) draft = oneMore(draft);
      pendingMore.current = null;
      cardShown.current = true;
      cardRepeats.current = { count: 0 };
      cardPhoto.next();
      setAskedMatch(null);
      const note = lookupFailed
        ? 'Open Food Facts could not answer: name it yourself.'
        : fromLibrary || fromOpenFoodFacts ? null : 'Nobody knows this barcode yet: give it a name.';
      setCard({ draft, note });
      setLine(null);
      opened = true;
      // BL3-1: the opt-in sound and buzz say the card is up (once).
      playFeedback('add');
    } catch (error) {
      toastError(error, 'Could not finish that scan');
    } finally {
      setLooking(false);
      if (!opened && started === generation.current) {
        // Nothing is left pending for a product whose scan is over (a tick, a failure).
        pendingMore.current = null;
        repeat.current = cardClosed(repeat.current, Date.now());
        drainWaiting();
      }
    }
  }, [toastError, drainWaiting, cardPhoto]);

  // `carried`: deliberate repeats a waiting product brought with it (`queueWaiting`).
  const onScan = useCallback((barcode: string, source: ScanSource = 'typed', carried = 0) => {
    const key = scanKey(barcode);
    const decision = decideScan(repeat.current, { code: key, source, now: Date.now() });
    if (decision === 'ignore') return;
    if (decision === 'more') {
      // Before its card is up it is kept for that product.
      for (let more = 1 + carried; more > 0; more -= 1) {
        if (cardShown.current) {
          cardRepeats.current.count += 1;
          setCard((current) => (current ? { ...current, draft: oneMore(current.draft) } : current));
        } else pendingMore.current = morePending(pendingMore.current, key);
      }
      return;
    }
    if (decision === 'wait') {
      waitingCodes.current = queueWaiting(waitingCodes.current, { code: barcode, key, more: carried }, source);
      return;
    }
    repeat.current = cardOpened(repeat.current, key);
    // The repeats it waited with are its card's (or more Used ups).
    if (carried > 0) pendingMore.current = { code: key, count: carried };
    const started = generation.current;
    queue.current = queue.current.then(() => handleOne(barcode, started));
  }, [handleOne]);
  useEffect(() => { handleScanRef.current = onScan; }, [onScan]);

  const sayRefused = useCallback((title: string, answer: ScannerAnswer<unknown>) => {
    if (answer.state !== 'refused') return false;
    toast({ variant: 'destructive', title, description: scannerRefusalCopy(answer.code) });
    setLine(scannerRefusalCopy(answer.code));
    return true;
  }, [toast]);

  const offerUndo = useCallback((title: string, description: string, outcome: 'saved' | 'queued', capability: 'card.pantry' | 'card.list', opId: string) => {
    const shown = packageChangeToast(outcome, title, description);
    if (!session || !shown.offerUndo) {
      toast({ title: shown.title, description: shown.description });
      return;
    }
    let dismissOwn: (() => void) | null = null;
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      dismissOwn?.();
      setLastUndo((current) => (current?.run === run ? null : current));
      void undoScannerIntent({ session, capability, opId }).then((answer) => {
        const copy = scannerUndoCopy(answer);
        if (copy) toast(copy);
        setLine(copy?.description ?? `Undone: ${title}.`);
      }, (error: unknown) => toastError(error, 'Could not undo'));
    };
    if (undoTimer.current) clearTimeout(undoTimer.current);
    setLastUndo({ title, run });
    undoTimer.current = setTimeout(() => setLastUndo((current) => (current?.run === run ? null : current)), USED_UP_UNDO_MS);
    const handle = toast({
      title: shown.title,
      description: shown.description,
      duration: USED_UP_UNDO_MS,
      action: (
        <ToastAction altText={`Undo: ${title}`} onClick={run}>
          Undo
        </ToastAction>
      ),
    });
    dismissOwn = handle.dismiss;
  }, [session, toast, toastError]);

  const pickPhoto = useCallback((picked: File | null) => cardPhoto.pick(picked, async (chosen) => {
    const result = await downscaleImage(chosen, { maxBytes: PRODUCT_PHOTO_MAX_BYTES });
    return result.ok ? { ok: true as const, file: result.file } : { ok: false as const, error: downscaleErrorCopy(result.reason) };
  }), [cardPhoto]);
  const uploadedPhoto = useCallback(async (draft: ScanCardDraft, picked: File | null) => {
    if (!picked || !householdId || !draft.remember || draft.source === 'library') return null;
    if (isBrowserOffline()) {
      toast({ title: 'Photo not saved', description: `${draft.name.trim()} is saved without its photo (offline). Add one on the Library page.` });
      return null;
    }
    try {
      return await uploadLibraryPhoto(householdId, picked);
    } catch {
      toast({ title: 'Photo not saved', description: `${draft.name.trim()} is saved without its photo. Add one on the Library page.` });
      return null;
    }
  }, [householdId, toast]);

  const sendCorrection = useCallback((draft: ScanCardDraft) => {
    const correction = cardCorrection(draft);
    if (!correction || !session) return;
    void correctLibraryProduct({ session, correction }).then((answer) => {
      if (answer.state === 'refused') toast({ variant: 'destructive', title: 'Library not updated', description: scannerRefusalCopy(answer.code) });
    }, () => undefined);
  }, [session, toast]);

  const putFromCard = useCallback(async () => {
    if (!card || !session) return;
    const { draft } = card;
    // This card's own repeat counter (a later card has its own).
    const repeats = cardRepeats.current;
    const repeatsAtTap = repeats.count;
    // The scanner this card is on (closing it mid-action resets the hook; a card opened after that is not this one).
    const started = generation.current;
    setCardBusy(true);
    let closed = false;
    const photoCard = cardPhoto.current();
    try {
      rememberLastShelf(browserStorage(), draft.shelf);
      const photo = await uploadedPhoto(draft, await cardPhoto.forCard(photoCard));
      const input = putInput(withLaterRepeats(draft, repeats.count - repeatsAtTap), localDay(new Date(), safeTimeZone(timeZone ?? undefined)), photo);
      sendCorrection(draft);
      // The action still goes (it was tapped); only a card still on this scanner is closed.
      if (started === generation.current) closeCard();
      closed = true;
      const name = input.name;
      setLine(`Putting ${name} in the pantry…`);
      const answer = await putInPantryFromCard({ session, card: input });
      if (sayRefused('Not put in the pantry', answer)) return;
      if (answer.state === 'queued') {
        const text = storedOnDevice(answer) ? `${name}: saved on this device, will sync.` : `${name} is waiting to send. ${KEEP_PAGE_OPEN}`;
        setLine(text);
        offerUndo(`Put ${name} in the pantry`, text, 'queued', 'card.pantry', answer.opId);
        return;
      }
      if (answer.state !== 'saved') return;
      const data = answer.data;
      if (data.status !== 'restocked') {
        setLine(restockAnswerLine(data));
        return;
      }
      const where = (input.location ?? 'Pantry').toLowerCase();
      const text = (data.created ? `${data.name} is in the ${where} (${input.packages ?? 1}).` : `${data.name}: ${data.before} → ${data.after} in the ${where}.`)
        + (data.library?.status === 'saved' ? ' Remembered in the library.' : '');
      setLine(text);
      offerUndo(`Put ${data.name} in the pantry`, text, 'saved', 'card.pantry', answer.opId);
    } catch (error) {
      toastError(error, 'Could not put it in the pantry');
    } finally {
      if (!closed) setCardBusy(false);
    }
  }, [card, session, cardPhoto, uploadedPhoto, timeZone, sendCorrection, closeCard, sayRefused, offerUndo, toastError]);

  const listFromCard = useCallback(async (choice?: 'merge' | 'new') => {
    if (!card || !session || !list || !householdId) return;
    const { draft } = card;
    const repeats = cardRepeats.current;
    const repeatsAtTap = repeats.count;
    // The scanner this card is on (closing it mid-action resets the hook; a card opened after that is not this one).
    const started = generation.current;
    setCardBusy(true);
    let closed = false;
    const photoCard = cardPhoto.current();
    try {
      // The list's items still loading: read them now, so a similar item is asked about, never
      // merged by name alone on the server.
      const currentMatch = latest.current.itemsReady === false
        ? listMatch(draft, shoppingCandidates(await readListItems(householdId, list.id), list.id), aliases)
        : listMatch(draft, candidates, aliases);
      if (currentMatch.kind === 'ask' && !choice) {
        if (started === generation.current) setAskedMatch(currentMatch);
        return;
      }
      const photo = await uploadedPhoto(draft, await cardPhoto.forCard(photoCard));
      const input = withAcceptedPhoto(withLateSort(listInput(withLaterRepeats(draft, repeats.count - repeatsAtTap), list.id, currentMatch, choice, photo), !isBrowserOffline()), householdId);
      sendCorrection(draft);
      // The action still goes (it was tapped); only a card still on this scanner is closed.
      if (started === generation.current) closeCard();
      closed = true;
      const name = input.name;
      setLine(`Adding ${name} to ${list.name}…`);
      const answer = await addToListFromCard({ session, card: input });
      if (sayRefused('Not added', answer)) return;
      // No aisle: the AI sort a typed add gets, for the item the server saved as pending.
      if (answer.state === 'saved') {
        const pending = pendingSortItems(answer.data);
        if (pending.length > 0) void categorizeLate({ uid: session.uid, householdId: session.householdId, listId: list.id, items: pending });
      }
      const copy = addAnswerCopy(name, list.name, answer as { state: 'saved'; data: StationAddAnswer } | { state: 'queued'; durable: boolean });
      const added = answer.state === 'saved' && answer.data.status === 'added';
      const remembered = added && answer.state === 'saved' && (answer.data as { library?: { status?: string } }).library?.status === 'saved';
      const description = remembered ? `${copy.description} Remembered in the library.` : copy.description;
      setLine(description);
      if (added || answer.state === 'queued') offerUndo(copy.title, description, answer.state === 'queued' ? 'queued' : 'saved', 'card.list', answer.opId);
      else toast({ title: copy.title, description });
    } catch (error) {
      toastError(error, 'Could not add to the shopping list');
    } finally {
      if (!closed) setCardBusy(false);
    }
  }, [card, session, list, householdId, cardPhoto, uploadedPhoto, candidates, sendCorrection, closeCard, sayRefused, offerUndo, toast, toastError]);

  const panel = (
    <div className="space-y-2">
      <div className="flex min-h-12 items-center gap-2">
        <p aria-live="polite" className="min-w-0 flex-1 text-base" data-testid="scan-card-line">{looking ? 'Looking it up…' : line}</p>
        {lastUndo && !looking && (
          <Button type="button" variant="outline" className="min-h-12 shrink-0" aria-label={`Undo: ${lastUndo.title}`} onClick={lastUndo.run} data-testid="scan-card-undo">
            Undo
          </Button>
        )}
      </div>
      {card && (
        <div className="space-y-2">
          {card.note && <p className="text-base font-medium" data-testid="scan-card-note">{card.note}</p>}
          <ScanCard
            draft={card.draft}
            onChange={(draft) => setCard((current) => (current ? { ...current, draft } : current))}
            highlighted={options.highlighted ?? 'list'}
            listDisabled={!list}
            aisles={aisles}
            match={match}
            listName={list?.name ?? null}
            busy={cardBusy}
            onPantry={() => void putFromCard()}
            onList={(choice) => void listFromCard(choice)}
            onSkip={() => { setLine(`Skipped ${card.draft.name.trim() || card.draft.barcode}.`); closeCard(); }}
            photo={{ file: photoState.file, onFile: (picked) => void pickPhoto(picked), error: photoState.error }}
          />
        </div>
      )}
    </div>
  );

  return { onScan, cardOpen: card !== null, reset, panel };
}
