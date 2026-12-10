'use client';

// Shopping on a registered wall tablet: kitchen mode (docs/modules/devices/README.md, "Shopping
// on the tablet"; audit SH-11, SH-28, HP-36). One tap from the rail: the chosen list (the one in
// the address, else the shared destination order as the personal overview picks it, SH3-15) with its
// needed items inline, grouped by aisle in two or three columns, each row ticked with one tap
// for the person chosen in "Who's here?" (`shopping.tick`, Undo for 10 s); a big quick-add field
// that is always on screen (`shopping.add`, "milk, eggs, 2 bread", a face tap first); who added
// each item ("Sam added · 2d", first names from the tablet's roster, never an email); a live
// "Alex is shopping · 7 left" line while a member ticks items elsewhere; and the pantry's
// expiring chips. Everything is read through the tablet's own listeners (`tabletListener`) under
// the tablet's read rules (the Shopping section switch); every write is a device action.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import dynamic from 'next/dynamic';
import { ChefHat, Circle, Clock, MoreHorizontal, Plus, Refrigerator, ScanLine, ShoppingBasket, ShoppingCart, X } from 'lucide-react';
import type { DocumentReference, DocumentSnapshot, Query, QuerySnapshot } from 'firebase/firestore';
import { Input } from '@/components/ui/input';
import { useUnsavedInput } from '@/hooks/use-shell-busy';
import { tabletListener } from '@/lib/devices/tablet-listener';
import { shoppingListsSection } from '@/lib/devices/tablet-sections';
import {
  kitchenActivity,
  kitchenAttribution,
  kitchenItems,
  kitchenListChoice,
  kitchenLists,
  rosterFirstNames,
  type KitchenItem,
  type KitchenList,
} from '@/lib/devices/tablet-shopping';
import { readCategoryConfig } from '@/lib/shopping/category-order';
import { parseQuickAdd, type QuickAddEntry } from '@/lib/shopping/items';
import { packageNoteOf } from '@/lib/shopping/scan';
import { expiringChips, neededAisleGroups, preferencesKnown } from '@/lib/shopping/overview';
import { DEFAULT_SHOPPING_CATEGORIES } from '@/lib/shopping-items';
import { localDay, safeTimeZone } from '@functions/shared/calendar';
import { cn } from '@/lib/utils';
import { PANTRY_HREF } from '@/lib/dashboard/links';
import { useTablet } from './tablet-context';
import { AskAddPrompt, PantryActionSheet, TabletPantryView, usePantryActions, type PantrySheetTarget } from './tablet-pantry';
import { TabletCart, TabletItemSheet } from './tablet-cart';
import { BarcodeScanner, preloadScannerProps, type ScanSource } from '../barcode-scanner';
import { preloadBarcodeScannerWhenIdle } from '@/lib/barcode/zxing-loader';
import { ScanCard } from '../barcode/scan-card';
import { localLibraryLookup, type LocalLibraryEntry } from '@/lib/barcode/library-fill';
import { playFeedback } from '@/lib/feedback';
import { readStationMode, rememberStationMode, stationChangeConfirmed, type StationMode } from '@/lib/barcode/station';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { buildProductCard } from '@/lib/barcode/product-card';
import { cardCorrection, cardDraft, highlightedAction, listInput, listMatch, oneMore, putInput, readLastShelf, rememberLastShelf, type ScanCardDraft } from '@/lib/barcode/scan-card';
import { cardClosed, cardOpened, decideScan, morePending, NO_CARD, pendingFor, queueWaiting, type PendingMore, type RepeatState, type WaitingScan } from '@/lib/barcode/scan-repeat';
import { formOpAfter } from '@/lib/devices/device-action-answers';
import { readTabletAiOutcome, tabletAiUnavailableCopy } from '@/lib/devices/tablet-ai';
import { cardProductFields, photoUrlAcceptedOnCreate } from '@/lib/barcode/library-writes';
import { storedNutrition } from '@/lib/barcode/nutrition';
import { cardListIntent, cardPantryIntent, libraryCorrectionIntent } from '@/lib/scanner/card-intents';
import { shoppingCandidates, type HouseholdAlias, type ProductCandidate } from '@/lib/products/matching';
import { aliasesFromDocs } from '@/lib/products/aliases';
import { choiceQuestion, choicesToAsk, firstSuggestion, mergePreview, requestedLine, typingLine, type PendingChoice } from '@/lib/products/suggestion';
import { browserStorage } from '@/lib/shopping/overview';
import { discardLibraryPhotoFromTabletAction, lookupBarcodeFromTabletAction, uploadLibraryPhotoFromTabletAction } from '@/app/shopping/device-actions';
import { createCardPhoto, NO_CARD_PHOTO, type CardPhotoState } from '@/lib/barcode/card-photo';
import { downscaleImage } from '@/lib/images/downscale';
import { base64Of } from '@/lib/images/base64';
import { TABLET_PHOTO_MAX_BYTES, TABLET_PHOTO_MAX_EDGE, tabletPhotoSendable } from '@/lib/barcode/tablet-photo';
import type { DeviceRefusal } from '@/lib/devices/action-policy';
import type { TabletActor } from './tablet-context';

// SH3-24: the recipe dialog, loaded only when someone asks for a recipe.
const TabletRecipeDialog = dynamic(() => import('./tablet-recipe'), { ssr: false });

/** How long the kitchen view waits for the lists' use before treating unheard lists as unused. */
const KITCHEN_ACTIVITY_GRACE_MS = 3_000;

type Snapshot = DocumentSnapshot | QuerySnapshot;
type Firestore = typeof import('firebase/firestore');
type Live<V> = { key: string; value: V | null; fromCache: boolean; failed: boolean };

/**
 * One live document or query through the tablet's listener, keyed (a new key shows loading,
 * never the previous target's data). `target` builds the reference once Firestore is loaded.
 */
function useTabletLive<V>(
  key: string | null,
  target: (fs: Firestore, db: import('firebase/firestore').Firestore) => DocumentReference | Query,
  read: (snapshot: Snapshot) => V,
): Live<V> | null {
  const [state, setState] = useState<Live<V> | null>(null);
  const latest = useRef({ target, read });
  useEffect(() => { latest.current = { target, read }; });
  useEffect(() => {
    if (!key) return;
    let stop: (() => void) | null = null;
    let stopped = false;
    void Promise.all([import('@/lib/firebase'), import('firebase/firestore')]).then(([{ db }, fs]) => {
      if (stopped) return;
      const { onSnapshot } = fs;
      const ref = latest.current.target(fs, db);
      const subscribe: (next: (value: Snapshot) => void, error: (error: unknown) => void) => () => void = ref.type === 'document'
        ? (next, error) => onSnapshot(ref as DocumentReference, { includeMetadataChanges: true }, next, error)
        : (next, error) => onSnapshot(ref as Query, { includeMetadataChanges: true }, next, error);
      stop = tabletListener<Snapshot>(subscribe, {
        confirmed: (snapshot) => !snapshot.metadata.fromCache,
        next: (snapshot) => setState({ key, value: latest.current.read(snapshot), fromCache: snapshot.metadata.fromCache, failed: false }),
        onDenied: () => setState((previous) => ({ key, value: previous?.key === key ? previous.value : null, fromCache: true, failed: true })),
      }).stop;
    });
    return () => {
      stopped = true;
      stop?.();
    };
  }, [key]);
  return state && state.key === key ? state : null;
}

const docsOf = (snapshot: Snapshot) => (snapshot as QuerySnapshot).docs.map((doc) => ({ id: doc.id, ...doc.data() }));

/** A clock for "2d" ages and the 10-minute "is shopping" window (each minute). */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** One needed item: a single tap ticks it for the person chosen in "Who's here?". */
function KitchenRow({ item, attribution, busy, onTick, onMore }: { item: KitchenItem; attribution: string | null; busy: boolean; onTick: (item: KitchenItem) => void; onMore: (item: KitchenItem) => void }) {
  return (
    <li className="flex items-stretch gap-1.5">
      <button
        type="button"
        onClick={() => onTick(item)}
        disabled={busy}
        aria-label={`Tick ${item.name}`}
        className="flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-xl border border-border bg-card px-4 py-2 text-left disabled:opacity-60"
        data-testid={`tablet-shopping-item-${item.id}`}
      >
        <Circle aria-hidden className="h-6 w-6 shrink-0 text-primary" />
        <span className="min-w-0">
          <span className="block text-lg font-medium">
            {item.name}
            {item.quantity > 1 && <span className="font-normal text-muted-foreground"> ×{item.quantity}</span>}
            {/* The package as scanned, never the count (BL-1, SH3-22): "3 × 150 g", or as written when unresolved ("100 cups"). */}
            {packageNoteOf(item) && <span className="font-normal text-muted-foreground" data-testid={`tablet-shopping-package-${item.id}`}> · {packageNoteOf(item)}</span>}
          </span>
          {attribution && <span className="block text-sm text-muted-foreground" data-testid={`tablet-shopping-attribution-${item.id}`}>{attribution}</span>}
        </span>
      </button>
      {/* SH3-8: the item sheet (quantity, name, aisle, Remove), a visible button rather than a long press. */}
      <button
        type="button"
        onClick={() => onMore(item)}
        aria-label={`Change ${item.name}`}
        className="inline-flex min-h-14 w-12 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground"
        data-testid={`tablet-shopping-more-${item.id}`}
      >
        <MoreHorizontal aria-hidden className="h-6 w-6" />
      </button>
    </li>
  );
}

const subscribeConnection = (onChange: () => void) => {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
};

const NO_ALIASES: readonly HouseholdAlias[] = [];

/** The kitchen quick add's open question (SH3-4): the text it was asked about and the answers so far. */
type KitchenChoiceRound = { text: string; pending: PendingChoice<QuickAddEntry, ProductCandidate>[]; answers: Record<number, string | null> };

/**
 * The always-visible quick add: "milk, eggs, 2 bread" onto the shown list (`shopping.add`).
 * SH3-4: as the phone's quick add, a typed name that matches a still-needed item says so under
 * the field, and one that only resembles one (or that the household's aliases point at) is
 * asked about once before anything is sent: "Increase quantity" (`mergeInto`, remembering the
 * alias) or "Add as a new item" (`forceNew`). Online only (offline the add is queued and the
 * server's automatic merge decides when it is sent). New text drops the question.
 */
function KitchenQuickAdd({ list, items, aliases }: { list: KitchenList; items: readonly KitchenItem[] | null; aliases: readonly HouseholdAlias[] }) {
  const { runAction, person, shell } = useTablet();
  const [text, setText] = useState('');
  // SH3-24: why the last add's unfamiliar names went under Other instead of an AI aisle.
  const [aiNote, setAiNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState<KitchenChoiceRound | null>(null);
  // One opId per text and answers: a retry of the same words after a lost answer replays on
  // the server (never adding twice); new words or other answers are a new add.
  const attempt = useRef<{ text: string; listId: string; answers: string; opId: string } | null>(null);
  useUnsavedInput(text.trim().length > 0);
  const entries = parseQuickAdd(text);
  const candidates = useMemo(() => (items ? shoppingCandidates(items, list.id) : []), [items, list.id]);
  // A question applies only to the text it was asked about.
  const asking = round && round.text === text ? round : null;
  const typing = useMemo(() => {
    const first = firstSuggestion(parseQuickAdd(text), candidates, { aliases });
    return first ? typingLine(first.suggestion.match, first.entry.quantity) : null;
  }, [text, candidates, aliases]);

  const send = async (answers: Record<number, string | null>) => {
    const submitted = text;
    const answerKey = JSON.stringify(answers);
    if (!attempt.current || attempt.current.text !== text || attempt.current.listId !== list.id || attempt.current.answers !== answerKey) {
      attempt.current = { text, listId: list.id, answers: answerKey, opId: crypto.randomUUID() };
    }
    // "Increase quantity" raises the chosen item and remembers the name for it; "Add as a new item" never merges.
    const sent = entries.map((entry, at) => (!(at in answers) ? entry
      : answers[at] === null ? { ...entry, forceNew: true as const }
        : { ...entry, mergeInto: answers[at] as string, rememberAlias: true as const }));
    setBusy(true);
    setAiNote(null);
    try {
      // SH3-24: names nothing on the tablet knows are sorted into aisles by AI on the server, as the
      // person adding (their quota, the household's tablet cap); a queued add is saved as it is.
      const outcome = await runAction({ capability: 'shopping.add', label: `Add to ${list.name}`, opId: attempt.current.opId, intent: { listId: list.id, entries: sent, sortWithAi: true } });
      const data = (outcome.data ?? {}) as { result?: { status?: string }; aiSort?: unknown };
      const aiSort = readTabletAiOutcome(data.aiSort);
      if (aiSort?.status === 'unavailable') {
        setAiNote(`Saved under Other. ${tabletAiUnavailableCopy(aiSort.reason, person(shell.face?.memberUid)?.name)}`);
      }
      const status = data.result?.status;
      if (status === 'target_changed') {
        // The chosen item was bought or removed meanwhile: nothing was added (the tablet's notice
        // says so); the text stays and the next Add asks again, as a new add.
        attempt.current = null;
        return;
      }
      if (outcome.ok || outcome.queued) {
        attempt.current = null;
        // Only the words that were sent: anything typed while it ran stays.
        setText((current) => (current === submitted ? '' : current.startsWith(submitted) ? current.slice(submitted.length).replace(/^[\s,]+/, '') : current));
      }
    } finally {
      setBusy(false);
    }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || entries.length === 0 || asking) return;
    // Ask once, before anything is sent, about entries that only resemble a needed item.
    const pending = items && navigator.onLine !== false ? choicesToAsk(entries, candidates, { aliases }) : [];
    if (pending.length > 0) {
      setRound({ text, pending, answers: {} });
      return;
    }
    await send({});
  };
  const answer = (index: number, mergeTargetId: string | null) => {
    if (!asking || busy) return;
    const answers = { ...asking.answers, [index]: mergeTargetId };
    if (asking.pending.some((choice) => !(choice.index in answers))) {
      setRound({ ...asking, answers });
      return;
    }
    setRound(null);
    void send(answers);
  };
  return (
    <div className="space-y-2">
    <form onSubmit={(event) => void submit(event)} className="flex gap-2" data-testid="tablet-shopping-add-form">
      <Input
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={`Add to ${list.name}: milk, eggs, 2 bread`}
        aria-label={`Add items to ${list.name}`}
        className="min-h-14 flex-1 text-xl"
        maxLength={2000}
        data-testid="tablet-shopping-add-input"
      />
      <button
        type="submit"
        disabled={busy || entries.length === 0}
        className="inline-flex min-h-14 min-w-14 items-center justify-center gap-2 rounded-xl bg-primary px-5 text-lg font-medium text-primary-foreground disabled:opacity-60"
        data-testid="tablet-shopping-add"
      >
        <Plus aria-hidden className="h-6 w-6" /> Add
      </button>
    </form>
    {asking && (
      <div className="space-y-2" role="group" aria-label="Already on the list" data-testid="tablet-quick-add-choices">
        {asking.pending.filter((choice) => !(choice.index in asking.answers)).map((choice) => {
          const { match } = choice.suggestion;
          return (
            <div key={choice.index} className="rounded-xl border bg-card p-4" data-testid="tablet-quick-add-choice">
              <p className="text-lg font-medium">{choiceQuestion(choice.entry.name, match)}</p>
              <p className="text-base text-muted-foreground">{requestedLine(match.candidate)}</p>
              <div className="mt-3 flex flex-wrap gap-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => answer(choice.index, match.candidate.id)}
                  aria-label={`Increase quantity: ${mergePreview(match.candidate, choice.entry.quantity)}`}
                  className="inline-flex min-h-14 items-center rounded-xl bg-primary px-5 text-lg font-medium text-primary-foreground disabled:opacity-60"
                  data-testid="tablet-quick-add-increase"
                >
                  Increase quantity
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => answer(choice.index, null)}
                  aria-label={`Add ${choice.entry.name} as a new item`}
                  className="inline-flex min-h-14 items-center rounded-xl border bg-card px-5 text-lg font-medium disabled:opacity-60"
                  data-testid="tablet-quick-add-new"
                >
                  Add as a new item
                </button>
              </div>
              <p className="mt-2 text-base text-muted-foreground">Increase quantity: {mergePreview(match.candidate, choice.entry.quantity)}</p>
            </div>
          );
        })}
      </div>
    )}
    {typing && !asking && <p role="status" aria-live="polite" className="px-1 text-base text-muted-foreground" data-testid="tablet-quick-add-suggestion">{typing}</p>}
    {aiNote && !typing && !asking && <p role="status" aria-live="polite" className="px-1 text-base text-muted-foreground" data-testid="tablet-quick-add-ai-note">{aiNote}</p>}
    </div>
  );
}

/**
 * Scanning on the kitchen tablet (BL-20, BL-21, SH3-22, SH3-23): the camera from the device record
 * (front by default, WT-4) scans continuously. The chosen action (Used up, Restock, Add to list) is
 * kept on this tablet until someone changes it (BL3-1). Used up takes one package of a product the
 * household library holds at once (`pantry.useUp`, a face tap, with its Undo; at zero "Add to
 * list?", D-8). Everything else opens the scan card (`ScanCard`, see the barcode-library README,
 * "The scan card"): a library product from the tablet's own copy of the library, else the tablet's
 * `barcode.lookup` (face level, never queued: Open Food Facts within the tablet's budgets), else,
 * offline or when the lookup cannot answer, an empty card to name by hand. Its Put in pantry is
 * `pantry.restock` with `card: true` and its Add to list `shopping.add` (with the SH3-4
 * matcher's answer), both face level with their Undo toast and "Remember this barcode" in the same
 * operation; an edit to a saved product is `library.update` afterwards, at PIN level (a cancelled
 * PIN leaves the action done). SH3-23: a product nobody knows can get an optional photo ("Take
 * photo", the tablet's own camera through the browser's capture input): shrunk here, sent through
 * the server (`library.photo`; the tablet has no Storage access) when the action is tapped, and
 * named by the action's "Remember" (`photoUpload`), so the product takes it in the action's own
 * transaction; Skip discards it (`library.photo.discard`). A photo that cannot be sent never
 * stops the action: it goes without it and the line says so.
 */
/** Refusals of a photo upload that only leave the photo out (the action still goes). */
const PHOTO_SOFT_REFUSALS: ReadonlySet<DeviceRefusal> = new Set<DeviceRefusal>(['rate_limited', 'unavailable', 'failed', 'invalid_input', 'busy', 'conflict']);

const TABLET_SCAN_MODES: readonly { id: StationMode; label: string }[] = [
  { id: 'used', label: 'Used up' },
  { id: 'restock', label: 'Restock' },
  { id: 'list', label: 'Add to list' },
];

const scanKey = (code: string) => {
  const normalized = normalizeGtin(code);
  return normalized.ok ? normalized.id : code;
};

type TabletCard = { draft: ScanCardDraft; note: string | null };

/**
 * A product scanned while another product's card is open, waiting its turn (`queueWaiting`): the
 * action chosen when it was scanned, its deliberate repeats, and `asCard` for a repeat of the card
 * being sent (it opens a card whatever the action: in Used up it must not take out what was just put in).
 */
type TabletWaiting = WaitingScan & { mode: StationMode; asCard: boolean };
type Carried = Pick<TabletWaiting, 'more' | 'mode' | 'asCard'>;

function KitchenScanPanel({ list, library, items, aliases, aisles, timeZone, onClose }: {
  list: KitchenList;
  library: ReadonlyMap<string, LocalLibraryEntry> | null;
  items: readonly KitchenItem[];
  /** The household's product aliases (SH3-4), for the card's "already on the list" match. */
  aliases: readonly HouseholdAlias[];
  aisles: readonly string[];
  timeZone: string;
  onClose: () => void;
}) {
  const { settings, runAction, householdId, idToken } = useTablet();
  // BL3-1: the action chosen on this tablet stays until someone changes it.
  const [mode, setModeState] = useState<StationMode>(() => (typeof window === 'undefined' ? 'used' : readStationMode(browserStorage()) ?? 'used'));
  const setMode = (next: StationMode) => {
    setModeState(next);
    rememberStationMode(browserStorage(), next);
  };
  const [line, setLine] = useState<string | null>(null);
  // The last-package question (D-8), tied to the scan that asked it: that scan's Undo withdraws it, a newer scan's stays.
  const [askAdd, setAskAdd] = useState<{ name: string; scan: number } | null>(null);
  const [card, setCard] = useState<TabletCard | null>(null);
  const [cardBusy, setCardBusy] = useState(false);
  // SH3-23: the card's optional photo, scoped to the card it was taken on (`createCardPhoto`), and
  // its upload once sent (reused by a retry of the card's action; discarded on Skip).
  const [photoState, setPhotoState] = useState<CardPhotoState>(NO_CARD_PHOTO);
  const [cardPhoto] = useState(() => createCardPhoto(setPhotoState));
  const cardUpload = useRef<{ scope: number; uploadId: string; actor: TabletActor } | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const scans = useRef(0);
  const repeat = useRef<RepeatState>(NO_CARD);
  const waitingCodes = useRef<TabletWaiting[]>([]);
  // Deliberate second scans of the product being handled before its card is up, or while its
  // cardless Used up is sent: kept for that product only (`morePending`).
  const pendingMore = useRef<PendingMore>(null);
  const cardShown = useRef(false);
  // The card's action is on its way (its input is already built): a deliberate repeat of the
  // product now is another one, after this card (a new card), never a count this card loses.
  const cardSending = useRef(false);
  // One opId per card and action, kept across retries until the action is applied or saved on the
  // tablet (`formOpAfter`, as `useTabletSubmit`): a retry after a lost answer replays on the
  // server, never a second restock or addition.
  const cardOps = useRef<Partial<Record<'pantry.restock' | 'shopping.add', string>>>({});
  const cardOp = (capability: 'pantry.restock' | 'shopping.add') => (cardOps.current[capability] ??= crypto.randomUUID());
  // An open card holds the tablet's unsaved-input mark: the idle return to the start page never
  // drops a card someone is checking (cleared once it is sent or skipped).
  useUnsavedInput(card !== null);
  const takeMore = (code: string) => {
    const count = pendingFor(pendingMore.current, code);
    pendingMore.current = null;
    return count;
  };
  const handleScanRef = useRef<(code: string, source: ScanSource, carried?: Carried) => void>(() => undefined);
  // The latest library, for scans queued before it arrived (a scan waits up to 10 s for it).
  const libraryRef = useRef(library);
  useEffect(() => { libraryRef.current = library; }, [library]);
  // The mode as the scanner reads it: each scan keeps the mode selected when it was scanned.
  const modeRef = useRef(mode);
  useEffect(() => { modeRef.current = mode; }, [mode]);
  const candidates = useMemo(() => shoppingCandidates(items, list.id), [items, list.id]);
  const match = useMemo(() => (card ? listMatch(card.draft, candidates, aliases) : ({ kind: 'none' } as const)), [card, candidates, aliases]);

  const loadedLibrary = async () => {
    for (let waited = 0; !libraryRef.current && waited < 10_000; waited += 250) {
      setLine('Loading the household library…');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return libraryRef.current;
  };
  const addToList = async (name: string) => {
    const outcome = await runAction({ capability: 'shopping.add', label: `Add ${name}`, intent: { listId: list.id, entries: [{ name, quantity: 1 }] } });
    setLine(outcome.ok || outcome.queued ? `${name} is on ${list.name}.` : `${name} was not added.`);
    // BL3-1: the success sound and buzz follow the applied add, never the read itself.
    if (stationChangeConfirmed(outcome)) playFeedback('add');
  };

  const drainWaiting = () => {
    const next = waitingCodes.current.shift();
    if (next) setTimeout(() => handleScanRef.current(next.code, 'typed', { more: next.more, mode: next.mode, asCard: next.asCard }), 0);
  };
  /** Removes the card's uploaded photo on the server (Skip, a retake, a refused action). Best effort: upkeep removes what is left. */
  const discardCardUpload = () => {
    const upload = cardUpload.current;
    cardUpload.current = null;
    if (!upload) return;
    void (async () => {
      try {
        await discardLibraryPhotoFromTabletAction({ idToken: await idToken(), householdId, actorUid: upload.actor.actorUid, ...(upload.actor.pinSessionId ? { pinSessionId: upload.actor.pinSessionId } : {}), uploadId: upload.uploadId });
      } catch {
        // Upkeep removes an upload nobody took.
      }
    })();
  };
  const discardRef = useRef(discardCardUpload);
  useEffect(() => { discardRef.current = discardCardUpload; });
  // Leaving the scanner with a card open: its photo is not used.
  useEffect(() => () => discardRef.current(), []);
  // `skipped`: the card closed without its action (Skip), so its uploaded photo is discarded; after
  // an action the server has taken it or removed it already.
  const closeCard = (skipped = false) => {
    if (skipped) discardCardUpload();
    else cardUpload.current = null;
    cardPhoto.next();
    cardShown.current = false;
    cardSending.current = false;
    cardOps.current = {};
    repeat.current = cardClosed(repeat.current, Date.now());
    setCard(null);
    setCardBusy(false);
    drainWaiting();
  };

  /**
   * The tablet's product lookup (`barcode.lookup`, face level, never queued): the person chosen in
   * "Who's here?" (asked when no face is active). Null when it cannot answer (offline, a budget
   * spent, Open Food Facts down): the card is then named by hand.
   */
  const lookUp = async (code: string): Promise<{ answer: Record<string, unknown> | null; failed: boolean; dropped?: boolean }> => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { answer: null, failed: true };
    let answer: Record<string, unknown> | null = null;
    let failed = false;
    const outcome = await runAction({
      capability: 'barcode.lookup',
      label: 'Look up a product',
      execute: async (actor) => {
        const reply = await lookupBarcodeFromTabletAction({ idToken: await idToken(), householdId, actorUid: actor.actorUid, ...(actor.pinSessionId ? { pinSessionId: actor.pinSessionId } : {}), barcode: code })
          .catch(() => ({ ok: false as const, code: 'failed' as const }));
        if (reply.ok) {
          answer = (reply.data as { result?: Record<string, unknown> }).result ?? null;
          return { ok: true };
        }
        // A budget spent or an outage is not the person's problem: the card is named by hand.
        if (reply.code === 'rate_limited' || reply.code === 'unavailable' || reply.code === 'failed' || reply.code === 'invalid_input') {
          failed = true;
          return { ok: true };
        }
        return reply;
      },
    });
    // Nobody chosen (Who's here? closed) or refused: nothing was looked up, so no card.
    if (!outcome.ok) return { answer: null, failed: false, dropped: true };
    return { answer, failed };
  };

  /** One Used up of a library product (`pantry.useUp`, face level, with Undo). */
  const sendUsedUp = async (local: { productName: string; libraryItem: { id: string } }, scan: number) => {
    const name = local.productName;
    const outcome = await runAction({
      capability: 'pantry.useUp',
      label: name,
      intent: { barcode: local.libraryItem.id, name },
      // Undone: the package is back, so this scan's "Add to list?" no longer applies.
      onReverted: () => setAskAdd((asked) => (asked?.scan === scan ? null : asked)),
    });
    const result = ((outcome.data ?? {}) as { result?: { status?: string; remaining?: number; askAddToList?: boolean } }).result;
    if (outcome.queued) setLine(`Saved on this tablet: ${name} syncs when the connection is back.`);
    else if (!outcome.ok) setLine(result?.status === 'not_stocked' ? `${name} is not in the pantry.` : `${name} was not changed.`);
    else setLine(result?.remaining === 0 ? `Used the last ${name}.` : `Used one ${name}.${typeof result?.remaining === 'number' ? ` ${result.remaining} left.` : ''}`);
    // BL3-1: the success sound and buzz follow the applied change, never the read itself.
    if (stationChangeConfirmed(outcome)) playFeedback('add');
    // D-8: at zero, ask; nothing goes on the list without the tap.
    if (outcome.ok && result?.askAddToList) setAskAdd({ name, scan });
  };

  // `carried`: what a product that waited brings (its repeats; a card whatever the action).
  const openFor = async (code: string, action: StationMode, scan: number, carried?: Carried) => {
    setAskAdd(null);
    const current = await loadedLibrary();
    const local = current ? localLibraryLookup(current, code) : null;
    const extra = carried?.more ?? 0;
    if (local && action === 'used' && !carried?.asCard) {
      await sendUsedUp(local, scan);
      for (let i = 0; i < extra; i += 1) await sendUsedUp(local, (scans.current += 1));
      // A deliberate repeat typed while it was sent is one more Used up each, never a card's quantity.
      for (let more = takeMore(scanKey(code)); more > 0; more = takeMore(scanKey(code))) {
        for (let i = 0; i < more; i += 1) await sendUsedUp(local, (scans.current += 1));
      }
      return false;
    }
    let library: Record<string, unknown> | null = local ? local.libraryItem as unknown as Record<string, unknown> : null;
    let openFoodFacts: Record<string, unknown> | null = null;
    let failed = false;
    if (!local) {
      setLine('Looking it up…');
      const looked = await lookUp(code);
      if (looked.dropped) {
        setLine(`Not looked up: scan ${code} again.`);
        return false;
      }
      failed = looked.failed;
      const answer = looked.answer;
      if (answer?.source === 'household' && answer.libraryItem) library = answer.libraryItem as Record<string, unknown>;
      else if (answer?.source === 'open_food_facts') openFoodFacts = answer;
      else if (answer?.source === 'unavailable') failed = true;
    }
    const prefill = buildProductCard({ barcode: (library?.id as string | undefined) ?? scanKey(code), library, openFoodFacts, householdAisles: aisles });
    let draft = cardDraft(prefill, { lastShelf: readLastShelf(browserStorage()) });
    for (let more = extra + takeMore(scanKey(code)); more > 0; more -= 1) draft = oneMore(draft);
    cardShown.current = true;
    cardPhoto.next();
    cardUpload.current = null;
    const note = failed
      ? 'The product lookup could not answer: name it yourself.'
      : library || openFoodFacts ? null : 'Nobody knows this barcode yet: give it a name.';
    setCard({ draft, note });
    setLine(null);
    // BL3-1: the opt-in sound and buzz say the scan was read and the card is up (once).
    playFeedback('add');
    return true;
  };

  // `carried`: a product that waited, with the action it was scanned in and its repeats.
  const onScan = (code: string, source: ScanSource = 'typed', carried?: Carried) => {
    const key = scanKey(code);
    const decision = decideScan(repeat.current, { code: key, source, now: Date.now() });
    if (decision === 'ignore') return;
    if (decision === 'more') {
      // Before its card is up (or during its cardless Used up) it is kept for that product.
      if (cardShown.current && cardSending.current) {
        // Its card's action is being sent: this repeat is the next card's (one more on it if it waits already).
        waitingCodes.current = queueWaiting(waitingCodes.current, { code, key, more: carried?.more ?? 0, mode: modeRef.current, asCard: true }, 'typed');
      } else {
        for (let more = 1 + (carried?.more ?? 0); more > 0; more -= 1) {
          if (cardShown.current) setCard((current) => (current ? { ...current, draft: oneMore(current.draft) } : current));
          else pendingMore.current = morePending(pendingMore.current, key);
        }
      }
      return;
    }
    if (decision === 'wait') {
      waitingCodes.current = queueWaiting(waitingCodes.current, { code, key, more: carried?.more ?? 0, mode: carried?.mode ?? modeRef.current, asCard: carried?.asCard ?? false }, source);
      return;
    }
    repeat.current = cardOpened(repeat.current, key);
    const action = carried?.mode ?? modeRef.current;
    const scan = (scans.current += 1);
    queue.current = queue.current.then(async () => {
      let opened = false;
      try {
        opened = await openFor(code, action, scan, carried);
      } finally {
        if (!opened) {
          // Nothing is left pending for a product whose scan is over.
          pendingMore.current = null;
          repeat.current = cardClosed(repeat.current, Date.now());
          drainWaiting();
        }
      }
    });
  };
  useEffect(() => { handleScanRef.current = onScan; });

  // An edit to a saved product, after the action: PIN level on a tablet (cancelled: the action stands).
  const correct = async (draft: ScanCardDraft) => {
    const correction = cardCorrection(draft);
    if (!correction) return;
    await runAction({ capability: 'library.update', label: `Update ${correction.name ?? draft.name.trim()} in the library`, intent: libraryCorrectionIntent(correction) });
  };

  // SH3-23: "Take photo" on a card of a product the library does not hold. Shrunk here to what
  // the upload takes (JPEG, PNG or WebP, at most 1024 px and 640 KB); a retake or Remove replaces
  // an upload already made for this card.
  const pickPhoto = (picked: File | null) => {
    discardCardUpload();
    void cardPhoto.pick(picked, async (chosen) => {
      const result = await downscaleImage(chosen, { maxBytes: TABLET_PHOTO_MAX_BYTES, maxEdge: TABLET_PHOTO_MAX_EDGE, force: true });
      if (!result.ok) return { ok: false as const, error: result.reason === 'too-large' ? 'This photo is still too large after shrinking it. Take it again.' : 'That photo could not be read. Take it again.' };
      return tabletPhotoSendable(result.file) ? { ok: true as const, file: result.file } : { ok: false as const, error: 'That photo could not be read. Take it again.' };
    });
  };

  /**
   * The card's photo for its action (SH3-23): uploaded once per card (`library.photo`, face level,
   * never queued), reused by a retry. `note` says why it goes without one (offline, refused).
   */
  const photoUploadFor = async (draft: ScanCardDraft, scope: number): Promise<{ uploadId?: string; note?: string }> => {
    if (!draft.remember || draft.source === 'library' || draft.photo) return {};
    const picked = await cardPhoto.forCard(scope);
    if (!picked) return {};
    if (cardUpload.current?.scope === scope) return { uploadId: cardUpload.current.uploadId };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { note: ' Saved without its photo (offline).' };
    if (!tabletPhotoSendable(picked)) return { note: ' Saved without its photo.' };
    let data: string;
    try {
      data = await base64Of(picked);
    } catch {
      return { note: ' Saved without its photo.' };
    }
    const uploadId = crypto.randomUUID();
    let uploader = null as TabletActor | null;
    await runAction({
      capability: 'library.photo',
      label: `Photo of ${draft.name.trim()}`,
      execute: async (actor) => {
        const reply = await uploadLibraryPhotoFromTabletAction({ idToken: await idToken(), householdId, actorUid: actor.actorUid, ...(actor.pinSessionId ? { pinSessionId: actor.pinSessionId } : {}), uploadId, contentType: picked.type, data })
          .catch(() => ({ ok: false as const, code: 'failed' as const }));
        if (reply.ok) {
          uploader = actor;
          return { ok: true };
        }
        // A photo the server will not take only leaves the photo out: the action still goes.
        if (PHOTO_SOFT_REFUSALS.has(reply.code)) return { ok: true };
        return reply;
      },
    });
    if (!uploader) return { note: ' Saved without its photo.' };
    cardUpload.current = { scope, uploadId, actor: uploader };
    return { uploadId };
  };
  /** The line's photo part: the server's answer about the photo, or why none was sent. */
  const photoLine = (library: { status?: string; photo?: string } | undefined, note: string | undefined) => {
    if (library?.photo === 'saved') return ' Remembered in the library with its photo.';
    const remembered = library?.status === 'saved' ? ' Remembered in the library.' : '';
    return remembered + (library?.photo === 'dropped' ? ' Saved without its photo.' : note ?? '');
  };

  const putFromCard = async () => {
    if (!card) return;
    const { draft } = card;
    setCardBusy(true);
    cardSending.current = true;
    rememberLastShelf(browserStorage(), draft.shelf);
    const scope = cardPhoto.current();
    const built = putInput(draft, localDay(new Date(), timeZone));
    const photo = await photoUploadFor(draft, scope);
    const input = photo.uploadId && built.remember ? { ...built, remember: { ...built.remember, photoUpload: photo.uploadId } } : built;
    const outcome = await runAction({ capability: 'pantry.restock', label: input.name, opId: cardOp('pantry.restock'), intent: { card: true, ...cardPantryIntent(input) } });
    if (formOpAfter(outcome) === 'renew') delete cardOps.current['pantry.restock'];
    if (!outcome.ok && !outcome.queued) {
      // Not done (no one chosen, or refused): the card stays for another try or Skip; its photo
      // is sent again with the next try (the server removed or keeps nothing of this one).
      discardCardUpload();
      cardSending.current = false;
      setCardBusy(false);
      return;
    }
    closeCard();
    const result = ((outcome.data ?? {}) as { result?: { status?: string; created?: boolean; before?: number; after?: number; library?: { status?: string; photo?: string } } }).result;
    const where = (input.location ?? 'Pantry').toLowerCase();
    if (outcome.queued) setLine(`Saved on this tablet: ${input.name} syncs when the connection is back.`);
    else if (result?.status !== 'restocked') setLine(`${input.name} was not changed.`);
    else setLine((result.created ? `${input.name} is in the ${where} (${input.packages ?? 1}).` : `${input.name}: ${result.before} → ${result.after} in the ${where}.`) + photoLine(result.library, photo.note));
    await correct(draft);
  };

  const listFromCard = async (choice?: 'merge' | 'new') => {
    if (!card) return;
    const { draft } = card;
    setCardBusy(true);
    cardSending.current = true;
    const scope = cardPhoto.current();
    const built = listInput(draft, list.id, listMatch(draft, candidates, aliases), choice);
    // A saved product's photo from an older source would be refused: the item goes without it (EH-23).
    const { imageUrl: _refused, ...withoutPhoto } = built;
    void _refused;
    const shown = built.imageUrl && !photoUrlAcceptedOnCreate(householdId, built.imageUrl) ? withoutPhoto : built;
    const photo = await photoUploadFor(draft, scope);
    const input = photo.uploadId && shown.remember ? { ...shown, remember: { ...shown.remember, photoUpload: photo.uploadId } } : shown;
    const outcome = await runAction({ capability: 'shopping.add', label: `Add ${input.name}`, opId: cardOp('shopping.add'), intent: cardListIntent(input) });
    if (formOpAfter(outcome) === 'renew') delete cardOps.current['shopping.add'];
    if (!outcome.ok && !outcome.queued) {
      discardCardUpload();
      cardSending.current = false;
      setCardBusy(false);
      return;
    }
    closeCard();
    const result = ((outcome.data ?? {}) as { result?: { status?: string; items?: Array<{ created?: boolean }>; library?: { status?: string; photo?: string } } }).result;
    if (outcome.queued) setLine(`Saved on this tablet: ${input.name} syncs when the connection is back.`);
    else if (result?.status === 'added') {
      const merged = result.items?.[0]?.created === false;
      setLine((merged ? `${input.name} was already on ${list.name}; it now needs more.` : `${input.name} is on ${list.name}.`) + photoLine(result.library, photo.note));
    } else setLine(`${input.name} was not added.`);
    await correct(draft);
  };

  return (
    <section className="grid gap-4 rounded-xl border bg-card p-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" aria-label="Scan" data-testid="tablet-scan-panel">
      <BarcodeScanner onScan={onScan} deviceCamera={settings.camera} continuous feedbackOnRead={false} />
      <div className="space-y-3">
        <div role="radiogroup" aria-label="What a scan does" className="grid grid-cols-3 gap-2">
          {TABLET_SCAN_MODES.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={mode === option.id}
              onClick={() => setMode(option.id)}
              className={cn('min-h-14 rounded-xl border-2 px-2 text-lg font-semibold', mode === option.id ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-background')}
              data-testid={`tablet-scan-mode-${option.id}`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p aria-live="polite" className="min-h-8 text-lg" data-testid="tablet-scan-line">{line}</p>
        {card && (
          <div className="space-y-2">
            {card.note && <p className="text-base font-medium" data-testid="scan-card-note">{card.note}</p>}
            <ScanCard
              draft={card.draft}
              onChange={(draft) => setCard((current) => (current ? { ...current, draft } : current))}
              highlighted={highlightedAction(mode)}
              aisles={aisles}
              match={match}
              listName={list.name}
              busy={cardBusy}
              onPantry={() => void putFromCard()}
              onList={(choice) => void listFromCard(choice)}
              onSkip={() => { setLine(`Skipped ${card.draft.name.trim() || card.draft.barcode}.`); closeCard(true); }}
              photo={{ file: photoState.file, onFile: pickPhoto, error: photoState.error, label: 'Take photo', capture: settings.camera === 'rear' ? 'environment' : 'user' }}
            />
          </div>
        )}
        {askAdd && (
          <div role="alert" className="space-y-2 rounded-xl border p-3" data-testid="tablet-scan-ask">
            <p className="text-lg font-medium">That was the last {askAdd.name}. Add to {list.name}?</p>
            <div className="flex gap-2">
              <button type="button" className="min-h-14 flex-1 rounded-xl bg-primary px-4 text-lg font-medium text-primary-foreground" onClick={() => { const { name } = askAdd; setAskAdd(null); void addToList(name); }}>Add</button>
              <button type="button" className="min-h-14 flex-1 rounded-xl border px-4 text-lg" onClick={() => setAskAdd(null)}>Not now</button>
            </div>
          </div>
        )}
        {!card && (
          <button type="button" onClick={onClose} className="inline-flex min-h-14 items-center gap-2 rounded-xl border px-5 text-lg">
            <X aria-hidden className="h-5 w-5" /> Done scanning
          </button>
        )}
      </div>
    </section>
  );
}

export function TabletShoppingView({ listId, pantry: pantryMode = false, focusItemId }: { listId?: string; pantry?: boolean; focusItemId?: string }) {
  const { householdId, household, data, roster, runAction, navigate } = useTablet();
  const now = useMinuteClock();
  // SH3-24: "Cook something" / "What can I cook?" (the recipe dialog loads only when opened).
  const [cooking, setCooking] = useState(false);
  const timeZone = safeTimeZone(household?.timeZone ?? 'UTC');

  const lists = useTabletLive(`lists:${householdId}`, (fs, db) => fs.collection(db, 'households', householdId, 'shopping-lists'), (snapshot) => kitchenLists(docsOf(snapshot)));
  const preferences = useTabletLive(`prefs:${householdId}`, (fs, db) => fs.doc(db, 'households', householdId, 'shopping-settings', 'preferences'), (snapshot) => {
    const value = (snapshot as DocumentSnapshot).get('defaultGroceryListId');
    return typeof value === 'string' && value ? value : null;
  });
  // As the personal Shopping view: offline, the cached preferences decide (a fallback list
  // when they name none), so the kitchen never waits on "Loading…" without a connection.
  const offline = useSyncExternalStore(subscribeConnection, () => navigator.onLine === false, () => false);
  const defaultKnown = preferencesKnown({
    status: !preferences ? 'loading' : preferences.failed ? 'error' : 'ready',
    fromCache: preferences?.fromCache ?? true,
    offline,
    defaultListId: preferences?.value ?? null,
  });
  // No list in the address and no household default: the list anyone used most recently
  // decides (SH3-15), read once (again only when the chosen list is gone), so a tick
  // elsewhere never swaps the view mid-visit. A read that has not answered after a few
  // seconds counts as nothing known.
  const listIds = (lists?.value ?? []).map((entry) => entry.id).join(',');
  const activityKey = `${householdId}:${listIds}`;
  const [activityRead, setActivityRead] = useState<{ key: string; value: Record<string, number | null> } | null>(null);
  const activityKnown = activityRead?.key === activityKey;
  const resolved = kitchenListChoice({
    lists: lists?.value ?? [],
    pickedId: listId,
    defaultListId: preferences?.value ?? null,
    defaultKnown,
    activity: activityKnown ? activityRead.value : undefined,
    activityKnown,
  });
  // A list chosen by use stays for this visit while it exists, so a list made or removed
  // elsewhere never blanks the view (and its typed quick add or open scanner) to re-read.
  const [latched, setLatched] = useState<{ householdId: string; listId: string } | null>(null);
  const latchedList = resolved.needsActivity && latched?.householdId === householdId
    ? (lists?.value ?? []).find((entry) => entry.id === latched.listId) ?? null
    : null;
  const choice = latchedList ? { list: latchedList, waiting: false } : resolved;
  const toLatch = !latchedList && resolved.needsActivity && resolved.list ? resolved.list.id : null;
  useEffect(() => {
    if (toLatch) setLatched({ householdId, listId: toLatch });
  }, [toLatch, householdId]);
  const readActivity = Boolean(lists?.value) && resolved.needsActivity && !activityKnown && !latchedList;
  useEffect(() => {
    if (!readActivity) return;
    let done = false;
    const finish = (value: Record<string, number | null>) => {
      if (done) return;
      done = true;
      setActivityRead({ key: activityKey, value });
    };
    const timer = window.setTimeout(() => finish({}), KITCHEN_ACTIVITY_GRACE_MS);
    void import('@/lib/shopping/destination-reads')
      .then(({ readListActivity }) => readListActivity(householdId, listIds.split(',').filter(Boolean)))
      .then(finish, () => finish({}));
    return () => {
      done = true;
      window.clearTimeout(timer);
    };
  }, [readActivity, activityKey, householdId, listIds]);
  const list = choice.list;

  const items = useTabletLive(list ? `items:${householdId}:${list.id}` : null, (fs, db) => fs.collection(db, 'households', householdId, 'shopping-lists', list!.id, 'items'), (snapshot) => kitchenItems(docsOf(snapshot)));
  const config = useTabletLive(list ? `config:${householdId}:${list.id}` : null, (fs, db) => fs.doc(db, 'households', householdId, 'shopping-lists', list!.id, 'config', 'categories'),
    (snapshot) => readCategoryConfig((snapshot as DocumentSnapshot).data(), (snapshot as DocumentSnapshot).exists(), DEFAULT_SHOPPING_CATEGORIES));
  const store = useTabletLive(list?.storeId ? `store:${householdId}:${list.storeId}` : null, (fs, db) => fs.doc(db, 'households', householdId, 'stores', list!.storeId!),
    (snapshot) => ((snapshot as DocumentSnapshot).exists() ? { aisleOrder: Array.isArray((snapshot as DocumentSnapshot).get('aisleOrder')) ? (snapshot as DocumentSnapshot).get('aisleOrder') as unknown[] : [] } : null));
  const pantry = useTabletLive(`pantry:${householdId}`, (fs, db) => fs.collection(db, 'households', householdId, 'pantry-inventory'), docsOf);
  // The household's product aliases (SH3-4): the quick add and the scan card suggest a name confirmed before as that product.
  const aliasState = useTabletLive(`aliases:${householdId}`, (fs, db) => fs.collection(db, 'households', householdId, 'product-aliases'), (snapshot) => aliasesFromDocs((snapshot as QuerySnapshot).docs));
  const aliases = aliasState?.value ?? NO_ALIASES;

  const names = useMemo(() => rosterFirstNames(roster), [roster]);
  const liveItems = items?.value ?? null;
  const groups = useMemo(() => (liveItems ? neededAisleGroups(liveItems, config?.value ?? readCategoryConfig(null, false, DEFAULT_SHOPPING_CATEGORIES), store?.value ?? null) : []), [liveItems, config?.value, store?.value]);
  const activity = useMemo(() => (liveItems ? kitchenActivity(liveItems, names, now) : null), [liveItems, names, now]);
  const inCart = liveItems ? liveItems.filter((item) => item.status === 'purchased').length : 0;
  const pantryDocs = pantry?.value ?? null;
  const today = localDay(new Date(now), timeZone);
  const expiring = useMemo(() => (pantryDocs ? expiringChips(pantryDocs, today, { timeZone, limit: 6 }) : { chips: [], more: 0 }), [pantryDocs, today, timeZone]);
  // SH3-9: a Use soon chip opens the pantry's action sheet for its batch.
  const pantryActions = usePantryActions(list);
  const [chipSheet, setChipSheet] = useState<PantrySheetTarget | null>(null);
  // SH3-7 / SH3-8: the cart (from "3 in the cart") and a row's item sheet (from its "⋯").
  const [cartOpen, setCartOpen] = useState(false);
  const [sheetItemId, setSheetItemId] = useState<string | null>(null);
  const counts = new Map((shoppingListsSection(data.sectionFacts ?? {}) ?? []).map((entry) => [entry.id, entry.needed]));

  // One tick per row at a time (a double tap credits once); the live list removes a ticked row.
  const [ticking, setTicking] = useState<ReadonlySet<string>>(new Set());
  const tick = async (item: KitchenItem) => {
    if (!list || ticking.has(item.id)) return;
    setTicking((current) => new Set(current).add(item.id));
    try {
      await runAction({ capability: 'shopping.tick', label: item.name, intent: { listId: list.id, itemId: item.id } });
    } finally {
      setTicking((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
  };

  // The household library for Scan (BL-20), opened with the view so it is ready before a scan.
  const library = useTabletLive(`library:${householdId}`, (fs, db) => fs.collection(db, 'households', householdId, 'barcode-library'), (snapshot) => {
    const map = new Map<string, LocalLibraryEntry>();
    for (const doc of (snapshot as QuerySnapshot).docs) {
      const name = doc.get('name');
      if (typeof name !== 'string') continue;
      // The scan card's prefill (SH3-22): the photo, allergens, Nutri-Score and the household's
      // brand, package text, aisle and shelf, as the personal on-device library holds them.
      const imageUrl = doc.get('imageUrl');
      const { allergens, nutriScore } = storedNutrition({ allergens: doc.get('allergens'), nutriScore: doc.get('nutriScore') });
      map.set(doc.id, { name, imageUrl: typeof imageUrl === 'string' ? imageUrl : '', allergens, nutriScore, ...cardProductFields(doc.data()) });
    }
    return map;
  });
  const [scanning, setScanning] = useState(false);
  // The kitchen tablet's Shopping and Pantry are where groceries get scanned: the decoder
  // downloads once the screen is idle, so the first Scan opens at once (EH-7).
  useEffect(() => preloadBarcodeScannerWhenIdle(), []);
  const listsReady = Boolean(lists?.value);
  const status = lists?.failed && !listsReady ? "This couldn't be loaded right now. It tries again on its own." : !listsReady || choice.waiting ? 'Loading…' : null;
  // The list chips (only with more than one list) and, always last, the Pantry (SH3-1).
  const nav = (
    <nav aria-label="Shopping lists and pantry" className="flex flex-wrap gap-2">
      {(lists?.value?.length ?? 0) > 1 && lists!.value!.map((entry) => {
        const current = !pantryMode && entry.id === list?.id;
        return (
          <button
            key={entry.id}
            type="button"
            aria-current={current ? 'true' : undefined}
            onClick={() => navigate(`/shopping?list=${encodeURIComponent(entry.id)}`)}
            className={cn('min-h-12 rounded-full border px-4 text-base', current ? 'border-primary bg-primary/10 font-semibold text-primary' : 'border-border bg-card')}
            data-testid={`tablet-shopping-list-${entry.id}`}
          >
            {entry.name}{counts.has(entry.id) ? <span className="ml-2 text-sm text-muted-foreground">{counts.get(entry.id)}</span> : null}
          </button>
        );
      })}
      <button
        type="button"
        aria-current={pantryMode ? 'true' : undefined}
        onClick={() => navigate(pantryMode && list ? `/shopping?list=${encodeURIComponent(list.id)}` : PANTRY_HREF)}
        className={cn('inline-flex min-h-12 items-center gap-2 rounded-full border px-4 text-base', pantryMode ? 'border-primary bg-primary/10 font-semibold text-primary' : 'border-border bg-card')}
        data-testid="tablet-shopping-pantry"
      >
        <Refrigerator aria-hidden className="h-5 w-5" /> Pantry
      </button>
    </nav>
  );
  const scanPanel = scanning && list && (
    <KitchenScanPanel
      key={list.id}
      list={list}
      library={library?.value ?? null}
      items={liveItems ?? []}
      aliases={aliases}
      aisles={config?.value?.list ?? []}
      timeZone={timeZone}
      onClose={() => setScanning(false)}
    />
  );
  if (pantryMode) {
    return (
      <section className="mx-auto max-w-7xl space-y-4 p-6" data-testid="tablet-view-shopping" aria-labelledby="tablet-view-shopping-title">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <h1 id="tablet-view-shopping-title" className="flex items-center gap-3 font-headline text-3xl font-bold">
            <Refrigerator aria-hidden className="h-7 w-7 text-primary" />
            Pantry
          </h1>
          {nav}
        </div>
        {scanPanel}
        <TabletPantryView
          docs={pantryDocs}
          failed={pantry?.failed === true}
          timeZone={timeZone}
          today={today}
          list={list}
          focusItemId={focusItemId}
          onScan={list && !scanning ? () => setScanning(true) : undefined}
          onCook={() => setCooking(true)}
        />
        {cooking && <TabletRecipeDialog open onOpenChange={setCooking} list={list} />}
      </section>
    );
  }
  return (
    <section className="mx-auto max-w-6xl space-y-4 p-6" data-testid="tablet-view-shopping" aria-labelledby="tablet-view-shopping-title">
      {/* The list chips and the Pantry chip share the title's row, so one list costs no extra height. */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <h1 id="tablet-view-shopping-title" className="flex items-center gap-3 font-headline text-3xl font-bold">
          <ShoppingCart aria-hidden className="h-7 w-7 text-primary" />
          {list ? list.name : 'Shopping'}
        </h1>
        {!status && nav}
      </div>
      {status ? <p className="text-lg text-muted-foreground">{status}</p> : !list ? (
        <p className="text-lg text-muted-foreground">No shopping lists yet. Make one on a phone.</p>
      ) : (
        <>
          {/* Always on screen while the rows scroll under it. */}
          <div className="sticky top-0 z-10 space-y-2 bg-background pb-2">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1"><KitchenQuickAdd key={list.id} list={list} items={liveItems} aliases={aliases} /></div>
              {!scanning && (
                <button
                  type="button"
                  onClick={() => setScanning(true)}
                  {...preloadScannerProps}
                  className="inline-flex min-h-14 items-center gap-2 rounded-xl border bg-card px-5 text-lg font-medium"
                  data-testid="tablet-shopping-scan"
                >
                  <ScanLine aria-hidden className="h-6 w-6" /> Scan
                </button>
              )}
            </div>
            {scanPanel}
            {activity && (
              <p role="status" className="rounded-lg bg-success/10 px-3 py-1.5 text-base font-medium text-success" data-testid="tablet-shopping-activity">
                <ShoppingBasket aria-hidden className="mr-1.5 inline h-5 w-5 align-[-0.2em]" />
                {activity.label}
              </p>
            )}
            {expiring.chips.length > 0 && (
              <ul className="flex flex-wrap items-center gap-2" aria-label="Use soon from the pantry" data-testid="tablet-shopping-expiring">
                <li className="text-sm font-medium text-muted-foreground"><Clock aria-hidden className="mr-1 inline h-4 w-4 align-[-0.15em]" />Use soon</li>
                {expiring.chips.map((chip) => (
                  <li key={chip.id}>
                    <button
                      type="button"
                      onClick={() => setChipSheet({ productKey: '', batchId: chip.id, fromChip: true })}
                      className={cn('min-h-12 rounded-full border px-4 text-base', chip.days <= 0 ? 'border-destructive/40 text-destructive' : 'border-warning/40 text-warning')}
                      data-testid="tablet-shopping-expiring-chip"
                    >
                      {chip.name} · {chip.when}
                    </button>
                  </li>
                ))}
                {expiring.more > 0 && (
                  <li>
                    <button type="button" onClick={() => navigate(PANTRY_HREF)} className="min-h-12 rounded-full px-3 text-sm text-muted-foreground underline" data-testid="tablet-shopping-expiring-more">+{expiring.more} more</button>
                  </li>
                )}
                <li>
                  <button type="button" onClick={() => setCooking(true)} className="inline-flex min-h-12 items-center gap-1.5 rounded-full border bg-card px-4 text-base font-medium" data-testid="tablet-shopping-cook">
                    <ChefHat aria-hidden className="h-5 w-5" /> Cook something
                  </button>
                </li>
              </ul>
            )}
            <AskAddPrompt actions={pantryActions} list={list} />
            {cooking && <TabletRecipeDialog open onOpenChange={setCooking} list={list} />}
          </div>
          {!liveItems ? (
            <p className="text-lg text-muted-foreground">{items?.failed ? "This list couldn't be loaded right now. It tries again on its own." : 'Loading…'}</p>
          ) : groups.length === 0 ? (
            <p className="text-lg text-muted-foreground">{liveItems.length === 0 ? 'This list is empty. Add something above.' : 'Nothing left to buy. Everything is in the cart.'}</p>
          ) : (
            <div className="columns-2 gap-4 lg:columns-3" data-testid="tablet-shopping-items">
              {groups.map((group) => (
                <section key={group.category.toLowerCase()} className="mb-4 break-inside-avoid" data-testid="tablet-shopping-aisle">
                  <h2 className="mb-1 px-1 text-sm font-semibold uppercase tracking-wide text-primary">{group.category}</h2>
                  <ul className="space-y-2">
                    {group.items.map((item) => (
                      <KitchenRow key={item.id} item={item} attribution={kitchenAttribution(item, names, now)} busy={ticking.has(item.id)} onTick={(target) => void tick(target)} onMore={(target) => setSheetItemId(target.id)} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
          {inCart > 0 && (
            <button
              type="button"
              onClick={() => setCartOpen(true)}
              className="inline-flex min-h-12 items-center gap-2 rounded-full border border-border bg-card px-4 text-base font-medium"
              data-testid="tablet-shopping-in-cart"
            >
              <ShoppingBasket aria-hidden className="h-5 w-5 text-primary" /> {inCart} in the cart
            </button>
          )}
          <TabletCart open={cartOpen} onOpenChange={setCartOpen} list={list} items={liveItems ?? []} today={today} offline={offline} />
          <TabletItemSheet
            itemId={sheetItemId}
            list={list}
            items={liveItems ?? []}
            categories={config?.value?.list ?? DEFAULT_SHOPPING_CATEGORIES}
            onClose={() => setSheetItemId(null)}
          />
        </>
      )}
      <PantryActionSheet
        target={chipSheet}
        docs={pantryDocs ?? []}
        list={list}
        today={today}
        timeZone={timeZone}
        onClose={() => setChipSheet(null)}
        actions={pantryActions}
        onOpenInPantry={(batchId) => navigate(`${PANTRY_HREF}&item=${encodeURIComponent(batchId)}`)}
      />
    </section>
  );
}
