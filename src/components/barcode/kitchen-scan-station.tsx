'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ListPlus, Loader2, PackageMinus, PackagePlus } from 'lucide-react';
import { getAiActionContext, unwrapAiActionResult } from '@/ai/client';
import { lookupBarcode } from '@/ai/flows/lookup-barcode-flow';
import { Button } from '@/components/ui/button';
import { ToastAction } from '@/components/ui/toast';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { isBrowserOffline } from '@/lib/firestore-offline';
import { playFeedback } from '@/lib/feedback';
import { useLibraryPhotos } from '@/lib/barcode/use-library-photos';
import { localLibraryLookup } from '@/lib/barcode/library-fill';
import { countLibraryScan } from '@/lib/barcode/library-save';
import { lookupErrorMiss } from '@/lib/barcode/lookup-outcome';
import { chooseList, readListItems, type ListTarget } from '@/lib/barcode/product-stock';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { buildProductCard } from '@/lib/barcode/product-card';
import { cardCorrection, cardDraft, highlightedAction, listInput, listMatch, oneMore, type ListMatch, pendingSortItems, putInput, readLastShelf, rememberLastShelf, withAcceptedPhoto, withLaterRepeats, withLateSort, type ScanCardDraft } from '@/lib/barcode/scan-card';
import { cardClosed, cardOpened, decideScan, morePending, NO_CARD, pendingFor, queueWaiting, type PendingMore, type RepeatState, type WaitingScan } from '@/lib/barcode/scan-repeat';
import { createCardPhoto, NO_CARD_PHOTO, type CardPhotoState } from '@/lib/barcode/card-photo';
import { uploadLibraryPhoto } from '@/lib/barcode/library-photo-upload';
import { downscaleErrorCopy, downscaleImage, PRODUCT_PHOTO_MAX_BYTES } from '@/lib/images/downscale';
import { shoppingCandidates } from '@/lib/products/matching';
import { useProductAliases } from '@/lib/shopping/product-aliases';
import { addToListFromCard, categorizeLate, correctLibraryProduct, putInPantryFromCard, runScannerIntent, undoScannerIntent, type ScannerAnswer } from '@/lib/scanner/scanner-client';
import type { ScannerCapability } from '@/lib/scanner/personal-queue';
import { KEEP_PAGE_OPEN, scannerRefusalCopy, scannerUndoCopy, storedOnDevice } from '@/lib/scanner/copy';
import { addAnswerCopy, stationChangeConfirmed, forgetStationList, readStationList, readStationMode, rememberStationList, restockAnswerLine, stationDestinationGone, rememberStationMode, STATION_MODES, stationModeFrom, usedUpAnswerLine, type StationAddAnswer, type StationMode, type StationProduct, type StationRestockAnswer, type StationUseAnswer } from '@/lib/barcode/station';
import { readGroceryDestination } from '@/lib/shopping/destination-reads';
import { eligibleGroceryLists } from '@/lib/shopping/destination';
import { useLiveCategoryConfig, useLiveListItems, useLiveShoppingLists } from '@/lib/shopping/live';
import { localDay, safeTimeZone } from '@functions/shared/calendar';
import { browserStorage } from '@/lib/shopping/overview';
import { readShoppingLists } from '@/lib/shopping/pantry-batch-writes';
import { USED_UP_UNDO_MS, packageChangeToast } from '@/lib/shopping/pantry-batches';
import type { ShoppingList } from '@/lib/types';
import { cn } from '@/lib/utils';
import { BarcodeScanner, type ScanSource } from '../barcode-scanner';
import { ScanCard } from './scan-card';

const MODE_ICON: Record<StationMode, typeof PackageMinus> = { used: PackageMinus, restock: PackagePlus, list: ListPlus };

type Line = { tone: 'ok' | 'warn'; text: string };

/**
 * The kitchen scan station on a personal account (BL-20, BL-21): the camera stays
 * on and scans continuously (a repeat of the same code within 3 s is ignored),
 * and each product scanned gets the selected action: Used up (one package out of
 * the pantry, soonest expiry first; at zero "Add to list?"), Restock (one package
 * in) or Add to list. Writes are the server's scanner operations (audit 3 EH-23,
 * `scanner-client.ts`): stored on this device first, sent at once when online (else
 * when the connection is back, with the same opId), each with a server-checked 10 s
 * Undo by its opId. Members without `shopping.edit` are told they cannot change stock.
 *
 * BL3-1: the chosen action and the destination list stay until someone changes
 * them. The destination follows the shared order (`resolveGroceryDestination`):
 * the list chosen on this station with Change (remembered per household on this
 * device), then the household default, then the Grocery list used most recently
 * by anyone. The list's name and a Change control are shown before any scan, so a
 * scan never stops to ask which list.
 */
export function KitchenScanStation() {
  const { currentUser, household, permissions } = useAuth();
  const { toast, toastError } = useToast();
  const householdId = currentUser?.householdId ?? null;
  const uid = currentUser?.uid ?? null;
  const canEdit = Boolean(permissions['shopping.edit']);
  const library = useLibraryPhotos(householdId);
  // The address picks the starting action (`/library/scan?mode=restock`); the station renders only once signed in, on the client.
  // The address picks the action (`?mode=`), else the one last chosen on this device.
  const [mode, setModeState] = useState<StationMode>(() => (typeof window === 'undefined' ? 'used' : stationModeFrom(window.location.search, readStationMode(browserStorage()))));
  const setMode = useCallback((next: StationMode) => {
    setModeState(next);
    rememberStationMode(browserStorage(), next);
  }, []);
  // Where "Add to list" sends items: resolved once when the station opens (never
  // swapped mid-run by someone else's add), changed only by Change.
  const [destination, setDestination] = useState<{ list: ShoppingList | null; lists: ShoppingList[]; failed?: boolean } | null>(null);
  const [changing, setChanging] = useState(false);
  const [destinationAttempt, setDestinationAttempt] = useState(0);
  useEffect(() => {
    if (!householdId || !canEdit) return;
    let cancelled = false;
    readShoppingLists(householdId)
      .then(async (lists) => ({ lists, choice: await readGroceryDestination(householdId, lists, { stationId: readStationList(browserStorage(), householdId) }) }))
      .then(({ lists, choice }) => {
        if (!cancelled) setDestination({ list: choice.list, lists: choice.groceries });
      }, () => {
        // Unreadable: Add to list resolves (or asks) when a scan needs it.
        if (!cancelled) setDestination({ list: null, lists: [], failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [householdId, canEdit, destinationAttempt]);
  // The lists, live: a destination deleted elsewhere while the station is open is
  // resolved again (and forgotten if it was this station's choice) before the next
  // scan writes to it; a valid choice is never touched. Change offers the live lists.
  const liveLists = useLiveShoppingLists(canEdit ? householdId : null);
  const listsConfirmed = liveLists.status === 'ready' && !liveLists.fromCache;
  const confirmedIds = useMemo(() => (listsConfirmed ? liveLists.value.map((list) => list.id) : null), [listsConfirmed, liveLists.value]);
  const confirmedGroceries = useMemo(() => (listsConfirmed ? eligibleGroceryLists(liveLists.value) : null), [listsConfirmed, liveLists.value]);
  const goneId = stationDestinationGone(destination?.list?.id, confirmedIds) ? destination?.list?.id ?? null : null;
  useEffect(() => {
    if (!goneId) return;
    forgetStationList(browserStorage(), householdId, goneId);
    setDestination(null);
    setChanging(false);
    setDestinationAttempt((value) => value + 1);
  }, [goneId, householdId]);
  const chooseDestination = useCallback((list: ShoppingList) => {
    rememberStationList(browserStorage(), householdId, list.id);
    setDestination((current) => ({ list, lists: current?.lists ?? [list] }));
    setChanging(false);
  }, [householdId]);
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<Line | null>(null);
  // The scan card (SH3-22): the product a scan identified, checked and sent with one tap.
  const [card, setCard] = useState<{ draft: ScanCardDraft; note: string | null } | null>(null);
  const [cardBusy, setCardBusy] = useState(false);
  // The card's optional photo, scoped to its card (`createCardPhoto`): a photo still being shrunk
  // goes with its card's action, and never onto the next card.
  const [photoState, setPhotoState] = useState<CardPhotoState>(NO_CARD_PHOTO);
  const cardPhoto = useMemo(() => createCardPhoto(setPhotoState), []);
  // Which camera reads open a card (`decideScan`): one card per product in view, a typed second
  // scan of it is one more, another product waits for this card to close.
  const repeat = useRef<RepeatState>(NO_CARD);
  // Each waiting product once, with the action chosen when it was scanned and its deliberate
  // repeats (`queueWaiting`): changing the action meanwhile, or typing it twice, loses nothing.
  const waitingCodes = useRef<Array<WaitingScan & { mode: StationMode }>>([]);
  // Deliberate second scans of the product being handled before its card is up, or while its
  // cardless Used up is sent: kept for that product only (`morePending`).
  const pendingMore = useRef<PendingMore>(null);
  const cardShown = useRef(false);
  // Deliberate repeats on the open card, counted as they come: an action that is still getting
  // ready (a photo, the list) sends the ones that came after its tap too (`withLaterRepeats`).
  // One counter per card: a later card's repeats never change an earlier card's action.
  const cardRepeats = useRef({ count: 0 });
  // The matcher's question for a list read only at the tap (picked then, or its items still
  // loading): asked on the card before anything is sent.
  const [askedMatch, setAskedMatch] = useState<ListMatch | null>(null);
  const takeMore = useCallback((code: string) => {
    const count = pendingFor(pendingMore.current, code);
    pendingMore.current = null;
    return count;
  }, []);
  // The scan handler, for a product that waited while a card was open (set once it exists, below).
  const handleScanRef = useRef<(code: string, source: ScanSource, carried?: { more: number; mode: StationMode }) => void>(() => undefined);
  const [askAdd, setAskAdd] = useState<string | null>(null);
  const [notStocked, setNotStocked] = useState<StationProduct | null>(null);
  // "Which list?" (only when the lists could not be read when the station opened); `card`: asked for the card's Add to list.
  const [pick, setPick] = useState<{ name: string; lists: ShoppingList[]; card?: 'merge' | 'new' | 'none' } | null>(null);
  // Scans are handled one after another, in order (a quick second scan waits its turn).
  const queue = useRef<Promise<void>>(Promise.resolve());

  const timeZone = household?.timeZone ?? null;
  const context = useMemo(() => (householdId && uid
    ? { householdId, uid, timeZone, session: { uid, householdId }, onLateError: (error: unknown) => toastError(error, 'Could not sync the change') }
    : null), [householdId, uid, timeZone, toastError]);
  // A refused scanner write says why, in plain words.
  const sayRefused = useCallback((title: string, answer: ScannerAnswer<unknown>) => {
    if (answer.state !== 'refused') return false;
    toast({ variant: 'destructive', title, description: scannerRefusalCopy(answer.code) });
    setLine({ tone: 'warn', text: scannerRefusalCopy(answer.code) });
    return true;
  }, [toast]);

  const offerUndo = useCallback((title: string, description: string, outcome: 'saved' | 'queued', capability: Extract<ScannerCapability, 'pantry.useUp' | 'pantry.restock' | 'card.pantry' | 'card.list'>, opId: string) => {
    const shown = packageChangeToast(outcome, title, description);
    if (!context || !shown.offerUndo) {
      toast({ title: shown.title, description: shown.description });
      return;
    }
    // Each applied scan has its own Undo for its own opId: pressing it closes that toast only
    // (several scans in a row each keep theirs for their 10 s), and only a Used up's Undo
    // takes back the "Add to list?" it raised.
    let dismissOwn: (() => void) | null = null;
    const handle = toast({
      title: shown.title,
      description: shown.description,
      duration: USED_UP_UNDO_MS,
      action: (
        <ToastAction altText={`Undo: ${title}`} onClick={() => {
          dismissOwn?.();
          if (capability === 'pantry.useUp') setAskAdd(null);
          void undoScannerIntent({ session: context.session, capability, opId }).then((answer) => {
            const copy = scannerUndoCopy(answer);
            if (copy) toast(copy);
          }, (error: unknown) => toastError(error, 'Could not undo'));
        }}>
          Undo
        </ToastAction>
      ),
    });
    dismissOwn = handle.dismiss;
  }, [context, toast, toastError]);

  // A destination already known to be gone is never written to: the fresh lookup decides.
  const destinationList = goneId ? null : destination?.list ?? null;
  const changeLists = confirmedGroceries ?? destination?.lists ?? [];
  const addToList = useCallback(async (name: string, list?: ListTarget) => {
    if (!context) return;
    const choice = await chooseList(context, list ?? destinationList ?? undefined);
    if (choice.kind === 'pick') {
      setPick({ name, lists: choice.lists });
      return;
    }
    setPick(null);
    // No Grocery list yet: "Groceries" was just made; read the destination again.
    if (choice.created) setDestinationAttempt((value) => value + 1);
    const answer = await runScannerIntent<StationAddAnswer>({
      session: context.session,
      capability: 'shopping.add',
      intent: { listId: choice.list.id, entries: [{ name, quantity: 1 }] },
    });
    if (sayRefused('Not added', answer)) return;
    if (answer.state === 'saved' && answer.data.status === 'gone') setDestinationAttempt((value) => value + 1);
    // BL3-1: the success sound and buzz follow a confirmed add (or raised quantity), never the read.
    if (answer.state === 'saved' && answer.data.status === 'added' && stationChangeConfirmed(answer.state)) playFeedback('add');
    const copy = addAnswerCopy(name, choice.list.name, answer as { state: 'saved'; data: StationAddAnswer } | { state: 'queued'; durable: boolean });
    toast(copy);
    const warn = (answer.state === 'saved' && answer.data.status !== 'added') || (answer.state === 'queued' && !storedOnDevice(answer));
    setLine({ tone: warn ? 'warn' : 'ok', text: copy.description });
  }, [context, toast, destinationList, sayRefused]);

  const apply = useCallback(async (product: StationProduct, action: StationMode) => {
    if (!context) return;
    if (action === 'list') {
      await addToList(product.name);
      return;
    }
    const scan = { barcode: product.barcode, name: product.name };
    if (action === 'restock') {
      const answer = await runScannerIntent<StationRestockAnswer>({ session: context.session, capability: 'pantry.restock', intent: scan });
      if (sayRefused('Not restocked', answer)) return;
      if (answer.state === 'queued') {
        const text = storedOnDevice(answer) ? `Restock of ${product.name} saved on this device.` : `Restock of ${product.name} is waiting to send. ${KEEP_PAGE_OPEN}`;
        setLine({ tone: storedOnDevice(answer) ? 'ok' : 'warn', text });
        offerUndo(`Restocked ${product.name}`, text, 'queued', 'pantry.restock', answer.opId);
        return;
      }
      if (answer.state !== 'saved') return;
      const text = restockAnswerLine(answer.data);
      if (answer.data.status !== 'restocked') {
        setLine({ tone: 'warn', text });
        return;
      }
      if (stationChangeConfirmed(answer.state)) playFeedback('add');
      setLine({ tone: 'ok', text });
      offerUndo(`Restocked ${answer.data.name}`, text, 'saved', 'pantry.restock', answer.opId);
      return;
    }
    const answer = await runScannerIntent<StationUseAnswer>({ session: context.session, capability: 'pantry.useUp', intent: scan });
    if (sayRefused('Not used up', answer)) return;
    if (answer.state === 'queued') {
      const text = storedOnDevice(answer) ? `Used one ${product.name}: saved on this device.` : `Used one ${product.name}: waiting to send. ${KEEP_PAGE_OPEN}`;
      setLine({ tone: storedOnDevice(answer) ? 'ok' : 'warn', text });
      offerUndo(`Used one ${product.name}`, text, 'queued', 'pantry.useUp', answer.opId);
      return;
    }
    if (answer.state !== 'saved') return;
    const used = answer.data;
    const text = usedUpAnswerLine(used);
    if (used.status !== 'used') {
      setLine({ tone: 'warn', text });
      if (used.status === 'not_stocked') setNotStocked(product);
      return;
    }
    if (stationChangeConfirmed(answer.state)) playFeedback('add');
    setLine({ tone: 'ok', text });
    offerUndo(`Used one ${used.name}`, text, 'saved', 'pantry.useUp', answer.opId);
    // D-8: ask, never add by itself.
    if (used.askAddToList) setAskAdd(used.name);
  }, [context, addToList, offerUndo, sayRefused]);

  // The destination list's items (the SH3-4 matcher's candidates) and aisles, live.
  const listItems = useLiveListItems(canEdit && destinationList ? householdId : null, destinationList?.id ?? null);
  const categoryConfig = useLiveCategoryConfig(canEdit && destinationList ? householdId : null, destinationList?.id ?? null);
  const aisles = useMemo(() => (categoryConfig.status === 'ready' ? categoryConfig.value.list : []), [categoryConfig]);
  const candidates = useMemo(() => shoppingCandidates(listItems.status === 'ready' ? listItems.value : [], destinationList?.id), [listItems, destinationList?.id]);
  const aliases = useProductAliases(canEdit ? householdId : null);
  const liveMatch = useMemo(() => (card ? listMatch(card.draft, candidates, aliases) : ({ kind: 'none' } as const)), [card, candidates, aliases]);
  const match = askedMatch ?? liveMatch;

  const scanKey = (code: string) => {
    const normalized = normalizeGtin(code);
    return normalized.ok ? normalized.id : code;
  };

  // The next product that waited while a card was open (or while a scan was looked up).
  const drainWaiting = useCallback(() => {
    const next = waitingCodes.current.shift();
    if (next) setTimeout(() => handleScanRef.current(next.code, 'typed', { more: next.more, mode: next.mode }), 0);
  }, []);

  // The card closed (an action, Skip): back to scanning (the next card's buttons are free at once,
  // whatever this one's answer still takes), and the next product that waited opens.
  const closeCard = useCallback(() => {
    repeat.current = cardClosed(repeat.current, Date.now());
    cardShown.current = false;
    cardPhoto.next();
    setCard(null);
    setAskedMatch(null);
    setCardBusy(false);
    drainWaiting();
  }, [drainWaiting, cardPhoto]);

  const openCard = useCallback((draft: ScanCardDraft, note: string | null, code: string) => {
    const more = takeMore(code);
    cardShown.current = true;
    cardRepeats.current = { count: 0 };
    cardPhoto.next();
    setAskedMatch(null);
    let next = draft;
    for (let i = 0; i < more; i += 1) next = oneMore(next);
    setCard({ draft: next, note });
    // BL3-1: the opt-in sound and buzz say the scan was read and the card is up (once: not again
    // when its action is confirmed).
    playFeedback('add');
  }, [takeMore, cardPhoto]);

  // `action`: the mode chosen when the product was scanned.
  const handleOne = useCallback(async (barcode: string, action: StationMode) => {
    if (!householdId || !canEdit) return;
    setBusy(true);
    setAskAdd(null);
    setNotStocked(null);
    setPick(null);
    const key = scanKey(barcode);
    const lastShelf = readLastShelf(browserStorage());
    let opened = false;
    try {
      let lookupFailed = false;
      const local = localLibraryLookup(library, barcode);
      let found: { name: string; libraryItem: { id: string } | null; source: string; raw: Record<string, unknown> | null } | null = null;
      if (local) {
        found = { name: local.productName, libraryItem: local.libraryItem, source: 'household', raw: local.libraryItem as unknown as Record<string, unknown> };
      } else {
        try {
          const answer = unwrapAiActionResult(await lookupBarcode({ barcode }, await getAiActionContext(householdId)));
          if (answer.source === 'household' && answer.libraryItem) {
            found = { name: answer.libraryItem.name, libraryItem: answer.libraryItem, source: 'household', raw: answer.libraryItem as unknown as Record<string, unknown> };
          } else if (answer.source === 'open_food_facts' && answer.productName) {
            found = { name: answer.productName, libraryItem: null, source: 'open_food_facts', raw: answer as unknown as Record<string, unknown> };
          } else if (answer.source === 'unavailable') {
            lookupFailed = true;
          }
        } catch (error) {
          // Offline, or the lookup could not answer: the card still opens, to be named by hand.
          if (!lookupErrorMiss(error, isBrowserOffline())) throw error;
          lookupFailed = true;
        }
      }
      if (found?.source === 'household' && found.libraryItem) countLibraryScan(householdId, found.libraryItem.id);
      // Used up: a product the library holds is taken out at once (nothing to check).
      if (action === 'used' && found?.source === 'household') {
        const product = { barcode: found.libraryItem?.id ?? key, name: found.name, libraryId: found.libraryItem?.id ?? null };
        await apply(product, 'used');
        // A deliberate repeat typed while it was sent is one more Used up each, never a card's quantity.
        for (let more = takeMore(key); more > 0; more = takeMore(key)) {
          for (let i = 0; i < more; i += 1) await apply(product, 'used');
        }
        return;
      }
      const prefill = buildProductCard({
        barcode: found?.libraryItem?.id ?? key,
        library: found?.source === 'household' ? found.raw : null,
        openFoodFacts: found?.source === 'open_food_facts' ? found.raw : null,
        householdAisles: aisles,
      });
      const note = lookupFailed
        ? 'Open Food Facts could not answer: name it yourself.'
        : found ? null : 'Nobody knows this barcode yet: give it a name.';
      openCard(cardDraft(prefill, { lastShelf }), note, key);
      opened = true;
      setLine(null);
    } catch (error) {
      toastError(error, 'Could not finish that scan');
    } finally {
      // Not opened (Used up, or a failure): the scan is done, back to scanning, and the next waits no more.
      if (!opened) {
        // Nothing is left pending for a product whose scan is over.
        pendingMore.current = null;
        repeat.current = cardClosed(repeat.current, Date.now());
        drainWaiting();
      }
      setBusy(false);
    }
  }, [householdId, canEdit, library, apply, toastError, aisles, openCard, drainWaiting, takeMore]);

  // `carried`: a product that waited, with the action it was scanned in and its deliberate repeats.
  const handleScan = useCallback((barcode: string, source: ScanSource = 'typed', carried?: { more: number; mode: StationMode }) => {
    const key = scanKey(barcode);
    const decision = decideScan(repeat.current, { code: key, source, now: Date.now() });
    if (decision === 'ignore') return;
    if (decision === 'more') {
      // A deliberate second scan of the product on the card: one more. Before its card is up (or
      // during its cardless Used up) it is kept for that product.
      for (let more = 1 + (carried?.more ?? 0); more > 0; more -= 1) {
        if (cardShown.current) {
          cardRepeats.current.count += 1;
          setCard((current) => (current ? { ...current, draft: oneMore(current.draft) } : current));
        } else pendingMore.current = morePending(pendingMore.current, key);
      }
      return;
    }
    if (decision === 'wait') {
      waitingCodes.current = queueWaiting(waitingCodes.current, { code: barcode, key, more: carried?.more ?? 0, mode: carried?.mode ?? mode }, source);
      return;
    }
    repeat.current = cardOpened(repeat.current, key);
    // The repeats it waited with are its card's (or more Used ups).
    if (carried && carried.more > 0) pendingMore.current = { code: key, count: carried.more };
    const action = carried?.mode ?? mode;
    queue.current = queue.current.then(() => handleOne(barcode, action));
  }, [handleOne, mode]);
  useEffect(() => { handleScanRef.current = handleScan; }, [handleScan]);

  // The optional photo of a product without one (SH3-23): shrunk on the device, uploaded with the
  // Library page's path when the card's action is sent; a failed upload sends the action without it.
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

  // A correction to a saved product (its name, shelf, aisle or package text), beside the action.
  const sendCorrection = useCallback((draft: ScanCardDraft) => {
    const correction = cardCorrection(draft);
    if (!correction || !context) return;
    void correctLibraryProduct({ session: context.session, correction }).then((answer) => {
      if (answer.state === 'refused') toast({ variant: 'destructive', title: 'Library not updated', description: scannerRefusalCopy(answer.code) });
    }, () => undefined);
  }, [context, toast]);

  const putFromCard = useCallback(async () => {
    if (!card || !context) return;
    const { draft } = card;
    // This card's own repeat counter (a later card has its own).
    const repeats = cardRepeats.current;
    const repeatsAtTap = repeats.count;
    setCardBusy(true);
    let closed = false;
    const photoCard = cardPhoto.current();
    try {
      rememberLastShelf(browserStorage(), draft.shelf);
      const photo = await uploadedPhoto(draft, await cardPhoto.forCard(photoCard));
      const today = localDay(new Date(), safeTimeZone(timeZone ?? undefined));
      const input = putInput(withLaterRepeats(draft, repeats.count - repeatsAtTap), today, photo);
      sendCorrection(draft);
      closeCard();
      closed = true;
      const name = input.name;
      setLine({ tone: 'ok', text: `Putting ${name} in the pantry…` });
      const answer = await putInPantryFromCard({ session: context.session, card: input });
      if (sayRefused('Not put in the pantry', answer)) return;
      if (answer.state === 'queued') {
        const text = storedOnDevice(answer) ? `${name}: saved on this device, will sync.` : `${name} is waiting to send. ${KEEP_PAGE_OPEN}`;
        setLine({ tone: storedOnDevice(answer) ? 'ok' : 'warn', text });
        offerUndo(`Put ${name} in the pantry`, text, 'queued', 'card.pantry', answer.opId);
        return;
      }
      if (answer.state !== 'saved') return;
      const data = answer.data;
      if (data.status !== 'restocked') {
        setLine({ tone: 'warn', text: restockAnswerLine(data) });
        return;
      }
      const where = input.location ?? 'Pantry';
      const text = (data.created ? `${data.name} is in the ${where.toLowerCase()} (${input.packages ?? 1}).` : `${data.name}: ${data.before} → ${data.after} in the ${where.toLowerCase()}.`)
        + (data.library?.status === 'saved' ? ' Remembered in the library.' : '');
      setLine({ tone: 'ok', text });
      offerUndo(`Put ${data.name} in the pantry`, text, 'saved', 'card.pantry', answer.opId);
    } catch (error) {
      toastError(error, 'Could not put it in the pantry');
    } finally {
      // A card already closed has handed its buttons to the next card.
      if (!closed) setCardBusy(false);
    }
  }, [card, context, cardPhoto, uploadedPhoto, timeZone, sendCorrection, closeCard, sayRefused, offerUndo, toastError]);

  const listFromCard = useCallback(async (choice?: 'merge' | 'new', list?: ListTarget) => {
    if (!card || !context) return;
    const { draft } = card;
    const repeats = cardRepeats.current;
    const repeatsAtTap = repeats.count;
    setCardBusy(true);
    let closed = false;
    const photoCard = cardPhoto.current();
    try {
      const target = await chooseList(context, list ?? destinationList ?? undefined);
      if (target.kind === 'pick') {
        setPick({ name: draft.name.trim(), lists: target.lists, card: choice ?? 'none' });
        return;
      }
      setPick(null);
      if (target.created) setDestinationAttempt((value) => value + 1);
      // The matcher over the list the card goes to: the live items when they are that list's and
      // loaded, else that list read now (a list just picked, or still loading). A similar item is
      // asked about on the card first, never merged by name alone on the server.
      const currentMatch = target.list.id === destinationList?.id && listItems.status === 'ready'
        ? listMatch(draft, candidates, aliases)
        : listMatch(draft, shoppingCandidates(await readListItems(context.householdId, target.list.id), target.list.id), aliases);
      if (currentMatch.kind === 'ask' && !choice) {
        setAskedMatch(currentMatch);
        return;
      }
      const photo = await uploadedPhoto(draft, await cardPhoto.forCard(photoCard));
      const input = withAcceptedPhoto(withLateSort(listInput(withLaterRepeats(draft, repeats.count - repeatsAtTap), target.list.id, currentMatch, choice, photo), !isBrowserOffline()), context.householdId);
      sendCorrection(draft);
      closeCard();
      closed = true;
      const name = input.name;
      setLine({ tone: 'ok', text: `Adding ${name} to ${target.list.name}…` });
      const answer = await addToListFromCard({ session: context.session, card: input });
      if (sayRefused('Not added', answer)) return;
      if (answer.state === 'saved' && answer.data.status === 'gone') setDestinationAttempt((value) => value + 1);
      // No aisle: the AI sort a typed add gets, for the item the server saved as pending.
      if (answer.state === 'saved') {
        const pending = pendingSortItems(answer.data);
        if (pending.length > 0) void categorizeLate({ uid: context.uid, householdId: context.householdId, listId: target.list.id, items: pending });
      }
      const copy = addAnswerCopy(name, target.list.name, answer as { state: 'saved'; data: StationAddAnswer } | { state: 'queued'; durable: boolean });
      const remembered = answer.state === 'saved' && answer.data.status === 'added' && answer.data.library?.status === 'saved';
      const description = remembered ? `${copy.description} Remembered in the library.` : copy.description;
      const added = answer.state === 'saved' && answer.data.status === 'added';
      const warn = (answer.state === 'saved' && !added) || (answer.state === 'queued' && !storedOnDevice(answer));
      setLine({ tone: warn ? 'warn' : 'ok', text: description });
      if (added || answer.state === 'queued') offerUndo(copy.title, description, answer.state === 'queued' ? 'queued' : 'saved', 'card.list', answer.opId);
      else toast({ title: copy.title, description });
    } catch (error) {
      toastError(error, 'Could not add to the shopping list');
    } finally {
      if (!closed) setCardBusy(false);
    }
  }, [card, context, cardPhoto, destinationList, listItems.status, uploadedPhoto, candidates, sendCorrection, closeCard, sayRefused, offerUndo, toast, toastError]);

  if (!canEdit) {
    return <p className="rounded-xl border border-dashed p-6 text-muted-foreground">The scan station changes the pantry and the shopping list. Ask a household admin for shopping access.</p>;
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" data-testid="scan-station">
      <div className="space-y-3">
        <BarcodeScanner onScan={handleScan} continuous feedbackOnRead={false} />
      </div>
      <div className="space-y-4">
        <div role="radiogroup" aria-label="What a scan does" className="grid grid-cols-3 gap-2">
          {STATION_MODES.map((option) => {
            const Icon = MODE_ICON[option.id];
            const selected = option.id === mode;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setMode(option.id)}
                className={cn(
                  'flex min-h-20 flex-col items-center justify-center gap-1 rounded-xl border-2 px-2 text-base font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card',
                )}
              >
                <Icon className="h-6 w-6" aria-hidden />
                {option.label}
              </button>
            );
          })}
        </div>
        {!card && <p className="text-sm text-muted-foreground">{STATION_MODES.find((option) => option.id === mode)?.hint}</p>}
        {/* Where Add to list sends items, visible before any scan (BL3-1). */}
        {(mode === 'list' || askAdd || notStocked || card) && destination && !destination.failed && (
          <div className="space-y-2" data-testid="scan-station-destination">
            <p className="flex flex-wrap items-center gap-x-2 text-base">
              <span>{destination.list ? <>Adding to <span className="font-semibold">{destination.list.name}</span></> : 'Adding to a new Groceries list'}</span>
              {changeLists.length > 1 && (
                <>
                  <span aria-hidden>·</span>
                  <Button variant="link" className="h-auto min-h-11 p-0 text-base" aria-expanded={changing} onClick={() => setChanging((value) => !value)}>
                    Change
                  </Button>
                </>
              )}
            </p>
            {changing && (
              <div role="radiogroup" aria-label="Where Add to list sends items" className="grid gap-2">
                {changeLists.map((list) => (
                  <button
                    key={list.id}
                    type="button"
                    role="radio"
                    aria-checked={list.id === destination.list?.id}
                    onClick={() => chooseDestination(list)}
                    className={cn(
                      'min-h-12 rounded-xl border-2 px-3 text-left text-base font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      list.id === destination.list?.id ? 'border-primary bg-primary/10' : 'border-border bg-card',
                    )}
                  >
                    {list.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div aria-live="polite" className="min-h-12" data-testid="scan-station-line">
          {busy ? (
            <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Working…</p>
          ) : line ? (
            <p className={cn('text-lg font-medium', line.tone === 'warn' && 'text-muted-foreground')}>{line.text}</p>
          ) : (
            <p className="text-muted-foreground">Scan a product.</p>
          )}
        </div>
        {askAdd && (
          <div role="alert" className="space-y-2 rounded-xl border p-4" data-testid="scan-station-ask">
            <p className="font-medium">That was the last {askAdd}. Add to list?</p>
            <div className="flex gap-2">
              <Button className="min-h-12 flex-1" onClick={() => { const name = askAdd; setAskAdd(null); void addToList(name).catch((error: unknown) => toastError(error, 'Could not add to the shopping list')); }}>Add</Button>
              <Button variant="outline" className="min-h-12 flex-1" onClick={() => setAskAdd(null)}>Not now</Button>
            </div>
          </div>
        )}
        {notStocked && (
          <div className="flex gap-2">
            <Button variant="outline" className="min-h-12 flex-1" onClick={() => { const product = notStocked; setNotStocked(null); void apply(product, 'restock').catch((error: unknown) => toastError(error, 'Could not add to the pantry')); }}>Restock instead</Button>
            <Button variant="outline" className="min-h-12 flex-1" onClick={() => { const product = notStocked; setNotStocked(null); void addToList(product.name).catch((error: unknown) => toastError(error, 'Could not add to the shopping list')); }}>Add to list</Button>
          </div>
        )}
        {pick && (
          <div className="space-y-2">
            <p className="font-medium">Which list for {pick.name}?</p>
            {pick.lists.map((list) => (
              <Button key={list.id} variant="outline" className="min-h-12 w-full justify-start" onClick={() => {
                chooseDestination(list);
                if (pick.card) void listFromCard(pick.card === 'none' ? undefined : pick.card, list);
                else void addToList(pick.name, list).catch((error: unknown) => toastError(error, 'Could not add to the shopping list'));
              }}>
                {list.name}
              </Button>
            ))}
          </div>
        )}
        {card && (
          <div className="space-y-2">
            {card.note && <p className="text-base font-medium" data-testid="scan-card-note">{card.note}</p>}
            <ScanCard
              draft={card.draft}
              onChange={(draft) => setCard((current) => (current ? { ...current, draft } : current))}
              highlighted={highlightedAction(mode)}
              aisles={aisles}
              match={match}
              listName={destinationList?.name ?? null}
              busy={cardBusy}
              onPantry={() => void putFromCard()}
              onList={(choice) => void listFromCard(choice)}
              onSkip={() => { setLine({ tone: 'ok', text: `Skipped ${card.draft.name.trim() || card.draft.barcode}.` }); closeCard(); }}
              photo={{ file: photoState.file, onFile: (picked) => void pickPhoto(picked), error: photoState.error }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
