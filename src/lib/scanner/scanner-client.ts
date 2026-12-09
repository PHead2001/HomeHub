/**
 * The browser side of a person's scanner writes (docs/modules/shopping/README.md, "Personal
 * offline queue"; audit 3 EH-23). Every scanner write goes through the durable queue
 * (`personal-queue.ts`): the intent is stored in IndexedDB (`homehub-personal`) first, then
 * the queue is sent oldest first under the Web Lock `homehub-personal-queue`, and the
 * caller gets an honest answer: `saved` (the server applied it and answered), `refused`
 * (with the server's code; nothing was applied) or `queued` (stored on this device; it is
 * sent with the same opId when the connection is back). Late answers of queued entries
 * (refusals, and operations that turned out to do nothing) reach `onScannerLateNotice`
 * listeners (`ScannerOutbox` shows them as one toast).
 */
import { waitForPendingWrites } from 'firebase/firestore';
import { versionSkewDetected } from '@/lib/shell/version-skew';
import { markBusy } from '@/lib/shell/busy';
import { auth, db } from '@/lib/firebase';
import { isBrowserOffline } from '@/lib/firestore-offline';
import { emitScannerQueueChange, onScannerQueueChange, queueLock, queueStore, scannerSends, syncLock } from './personal-store';
import {
  addOneToBatchAction,
  addPantryStockAction,
  addScannedItemsAction,
  clearPurchasedItemsAction,
  deletePantryBatchesAction,
  editPantryBatchAction,
  movePantryBatchesAction,
  outOfPantryAction,
  takeOneFromBatchAction,
  undoPantryOutOfAction,
  editShoppingItemAction,
  putScannedInPantryAction,
  removeShoppingItemAction,
  tickShoppingItemAction,
  undoShoppingRemoveAction,
  undoShoppingTickAction,
  untickShoppingItemAction,
  restockPantryItemAction,
  saveProductToLibraryAction,
  undoPantryRestockAction,
  undoPantryUseAction,
  undoScannedAddAction,
  updateLibraryProductAction,
  usePantryItemAction,
} from '@/app/shopping/scanner-actions';
import {
  addCareAction,
  addNoteAction,
  addWeightAction,
  confirmLegacyAction,
  correctFeedTimeAction,
  createPetAction,
  deleteLogAction,
  deleteNoteAction,
  editNoteAction,
  editPetAction,
  feedPetAction,
  finishCourseAction,
  finishLegacyAction,
  giveDoseAction,
  mergeLegacyAction,
  oneOffDoseAction,
  pinNoteAction,
  resumeCourseAction,
  saveCourseAction,
  undoCareAction,
  undoDoseAction,
  undoFeedAction,
  unpinNoteAction,
} from '@/app/pets/personal-actions';
import { cardListIntent, cardPantryIntent, libraryCorrectionIntent, type CardListInput, type CardPutInput, type LibraryCorrection } from './card-intents';
import type { PantryRestockResult } from '@/lib/server/pantry-operations';
import type { AddResult } from '@/lib/server/shopping-item-operations';
import type { LibraryUpdateResult } from '@/lib/server/library-operations';
import {
  SCANNER_UNDO_OF,
  isPetsKind,
  createPageOnlyHold,
  createScannerIntent,
  enqueueIntent,
  removeIfNeverSent,
  scannerDropNotice,
  prepareSend,
  stoppableSend,
  syncScannerQueue,
  type QueuedScannerIntent,
  type ScannerCapability,
  type ScannerSession,
  type SendResult,
  type SyncReport,
} from './personal-queue';
import { lateAnswerNotice, lateAddsToCategorize, type LateAddToCategorize } from './late-notices';
import type { PersonalScanRefusal } from './refusals';

/** A late notice, and whether it is about Pets writes (the outbox titles it). */
type LateNoticeListener = (notice: string, about: 'scan' | 'pets') => void;
const noticeListeners = new Set<LateNoticeListener>();

/**
 * Scans held only in this page's memory (no IndexedDB) keep the shell busy until they are
 * answered, so an automatic reload (EH-2 version skew among them) never discards them.
 */
let pageOnlyHold: ReturnType<typeof createPageOnlyHold> | null = null;
const holdPageOnlyScans = async () => {
  const store = queueStore();
  if (store.durable) return;
  if (!pageOnlyHold) {
    const hold = createPageOnlyHold({ store, mark: markBusy });
    pageOnlyHold = hold;
    onScannerQueueChange(() => void hold.check());
  }
  await pageOnlyHold.check();
};
const lock = queueLock;
const emitChange = emitScannerQueueChange;

/** Runs `listener` with each late notice (a queued change refused or found to do nothing). */
export function onScannerLateNotice(listener: LateNoticeListener): () => void {
  noticeListeners.add(listener);
  return () => noticeListeners.delete(listener);
}

/** This session's waiting entries, oldest first (for pending rows and lines). */
export async function waitingScannerIntents(session: ScannerSession): Promise<QueuedScannerIntent[]> {
  try {
    const entries = await queueStore().all();
    return entries
      .filter((entry) => entry.uid === session.uid && entry.householdId === session.householdId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

type ActionResult = { ok: true; data: unknown } | { ok: false; code: PersonalScanRefusal };

const ACTIONS: Record<ScannerCapability, (input: never) => Promise<ActionResult>> = {
  'shopping.add': addScannedItemsAction as (input: never) => Promise<ActionResult>,
  'shopping.add.undo': undoScannedAddAction as (input: never) => Promise<ActionResult>,
  'pantry.useUp': usePantryItemAction as (input: never) => Promise<ActionResult>,
  'pantry.useUp.undo': undoPantryUseAction as (input: never) => Promise<ActionResult>,
  'pantry.restock': restockPantryItemAction as (input: never) => Promise<ActionResult>,
  'pantry.restock.undo': undoPantryRestockAction as (input: never) => Promise<ActionResult>,
  'library.save': saveProductToLibraryAction as (input: never) => Promise<ActionResult>,
  // The scan card (SH3-22): its own server actions, recorded as pantry.restock and shopping.add.
  'card.pantry': putScannedInPantryAction as (input: never) => Promise<ActionResult>,
  'card.list': addScannedItemsAction as (input: never) => Promise<ActionResult>,
  'library.update': updateLibraryProductAction as (input: never) => Promise<ActionResult>,
  // The Shopping page (EH-23): a typed add is the same server add as a scan's.
  'list.add': addScannedItemsAction as (input: never) => Promise<ActionResult>,
  'shopping.tick': tickShoppingItemAction as (input: never) => Promise<ActionResult>,
  'shopping.tick.undo': undoShoppingTickAction as (input: never) => Promise<ActionResult>,
  'shopping.untick': untickShoppingItemAction as (input: never) => Promise<ActionResult>,
  'shopping.editItem': editShoppingItemAction as (input: never) => Promise<ActionResult>,
  'shopping.remove': removeShoppingItemAction as (input: never) => Promise<ActionResult>,
  'shopping.remove.undo': undoShoppingRemoveAction as (input: never) => Promise<ActionResult>,
  // The Pantry page (EH-23): the operations the tablet's Pantry view runs, on the batch chosen.
  'pantry.useOne': takeOneFromBatchAction as (input: never) => Promise<ActionResult>,
  'pantry.addOne': addOneToBatchAction as (input: never) => Promise<ActionResult>,
  'pantry.outOf': outOfPantryAction as (input: never) => Promise<ActionResult>,
  'pantry.outOf.undo': undoPantryOutOfAction as (input: never) => Promise<ActionResult>,
  'pantry.add': addPantryStockAction as (input: never) => Promise<ActionResult>,
  'pantry.edit': editPantryBatchAction as (input: never) => Promise<ActionResult>,
  'pantry.move': movePantryBatchesAction as (input: never) => Promise<ActionResult>,
  'pantry.delete': deletePantryBatchesAction as (input: never) => Promise<ActionResult>,
  'shopping.clear': clearPurchasedItemsAction as (input: never) => Promise<ActionResult>,
  // A person's Pets writes (audit 3 EH-23): the same queue, the Pets server actions.
  'pets.feed': feedPetAction as (input: never) => Promise<ActionResult>,
  'pets.feed.undo': undoFeedAction as (input: never) => Promise<ActionResult>,
  'pets.care.add': addCareAction as (input: never) => Promise<ActionResult>,
  'pets.care.undo': undoCareAction as (input: never) => Promise<ActionResult>,
  'pets.dose.give': giveDoseAction as (input: never) => Promise<ActionResult>,
  'pets.dose.undo': undoDoseAction as (input: never) => Promise<ActionResult>,
  // The rest of a person's Pets writes (EH-23 part 2): each its own server action.
  'pets.note.add': addNoteAction as (input: never) => Promise<ActionResult>,
  'pets.note.pin': pinNoteAction as (input: never) => Promise<ActionResult>,
  'pets.note.unpin': unpinNoteAction as (input: never) => Promise<ActionResult>,
  'pets.note.editPinned': editNoteAction as (input: never) => Promise<ActionResult>,
  'pets.note.delete': deleteNoteAction as (input: never) => Promise<ActionResult>,
  'pets.weight.add': addWeightAction as (input: never) => Promise<ActionResult>,
  'pets.log.delete': deleteLogAction as (input: never) => Promise<ActionResult>,
  'pets.log.correctTime': correctFeedTimeAction as (input: never) => Promise<ActionResult>,
  'pets.dose.oneOff': oneOffDoseAction as (input: never) => Promise<ActionResult>,
  'pets.course.edit': saveCourseAction as (input: never) => Promise<ActionResult>,
  'pets.course.finish': finishCourseAction as (input: never) => Promise<ActionResult>,
  'pets.course.resume': resumeCourseAction as (input: never) => Promise<ActionResult>,
  'pets.medication.confirmLegacy': confirmLegacyAction as (input: never) => Promise<ActionResult>,
  'pets.medication.finishLegacy': finishLegacyAction as (input: never) => Promise<ActionResult>,
  'pets.medication.mergeLegacy': mergeLegacyAction as (input: never) => Promise<ActionResult>,
  'pets.pet.create': createPetAction as (input: never) => Promise<ActionResult>,
  'pets.profile.edit': editPetAction as (input: never) => Promise<ActionResult>,
};

/**
 * Sends one entry as the person signed in now; never under another account. `since`: the
 * stop generation the sync started under (a sign-out ends the send at once).
 */
const send = async (entry: QueuedScannerIntent, options: { queued: boolean }, since: number): Promise<SendResult> => {
  const user = auth.currentUser;
  // Signed out or another account meanwhile: no answer (it waits; signing out removes it).
  if (!user || user.uid !== entry.uid) throw new Error('scanner-session-changed');
  // What this page wrote through the client SDK (a list the station created offline, pantry
  // stock changed offline on the Pantry page) must reach the server before a scanner
  // operation reads it, or the server answers `gone` / `not_stocked` and the scan would be
  // lost: wait for this device's own Firestore writes first (`prepareSend`). Not settled in
  // time, the operation is not sent now (no answer: it stays queued and is retried later).
  // Everything, the token included, runs under the stop signal and one limit: a call that
  // never settles (a dropped connection the browser does not report, a token refresh that
  // hangs) never holds the sync lock past it (a send without an answer, resent later),
  // and the action is never called once a sign-out or a forgotten household stopped it.
  return stoppableSend(scannerSends, since, SEND_TIMEOUT_MS, () => prepareSend(entry.capability, {
    ownWrites: () => waitForPendingWrites(db),
    token: () => user.getIdToken(),
    waitMs: OWN_WRITES_WAIT_MS,
  }), (idToken) => ACTIONS[entry.capability]({
    ...entry.intent,
    idToken,
    householdId: entry.householdId,
    uid: entry.uid,
    opId: entry.serverOpId,
    ...(options.queued ? { queued: { createdAt: entry.createdAt } } : {}),
  } as never));
};

const OWN_WRITES_WAIT_MS = 8_000;
/** The longest one send may take before it counts as sent without an answer. */
const SEND_TIMEOUT_MS = 20_000;

/**
 * Callers on this page waiting for an entry's answer, by record key: whichever sync on this
 * page sends the entry (the caller's own, or the outbox's) hands the answer to the caller,
 * not to a late notice.
 */
type SentAnswer = SyncReport['results'] extends Map<string, infer R> ? R : never;
const waiting = new Map<string, (sent: SentAnswer | null) => void>();
/**
 * Observers of an entry's final answer, by record key: a scan stored only in memory (no
 * IndexedDB) stays visibly pending until its answer comes (`runScannerIntent`'s `final`).
 * Observing never takes the answer from the late notices.
 */
const observers = new Map<string, (sent: SentAnswer) => void>();
/**
 * Watchers of an entry's eventual answer on this page, by record key (`later` on a queued
 * answer, durable or not): the Shopping page and the dashboard settle what a queued change
 * showed once a sync here answers it. Watching never takes the answer from the late notices.
 */
const watchers = new Map<string, Set<(sent: SentAnswer) => void>>();
let currentSession: ScannerSession | null = null;

/**
 * An addition whose answer came late (after the scan's wait, or a queued one synced) and
 * that saved new items under Other for the caller's AI call: the same batched call as a scan
 * answered in time, while this account and household are still the ones signed in and shown.
 * A failure leaves them under Other, as a typed add whose AI call failed.
 */
export const categorizeLate = async ({ uid, householdId, listId, items }: LateAddToCategorize) => {
  try {
    const [{ categorizeSavedItems }, { doc, getDoc }, { readCategoryConfig }, { DEFAULT_SHOPPING_CATEGORIES }] = await Promise.all([
      import('@/lib/shopping/add-items'),
      import('firebase/firestore'),
      import('@/lib/shopping/category-order'),
      import('@/lib/shopping-items'),
    ]);
    const still = () => auth.currentUser?.uid === uid && currentSession?.uid === uid && currentSession.householdId === householdId;
    if (!still()) return;
    const config = await getDoc(doc(db, 'households', householdId, 'shopping-lists', listId, 'config', 'categories'));
    const categories = readCategoryConfig(config.data(), config.exists(), DEFAULT_SHOPPING_CATEGORIES).list;
    await categorizeSavedItems({ householdId, listId, categories, items, active: () => (still() ? { householdId, listId } : null) });
  } catch {
    // Left under Other; a person can still pick its category.
  }
};

const reportLate = (report: SyncReport) => {
  const notices: Array<{ text: string; about: 'scan' | 'pets' }> = [];
  const handed = new Set<string>();
  for (const [key, sent] of report.results) {
    if (sent.outcome === 'retry' || sent.outcome === 'halt') continue;
    const observe = observers.get(key);
    if (observe) {
      observers.delete(key);
      observe(sent);
    }
    const watching = watchers.get(key);
    if (watching) {
      watchers.delete(key);
      watching.forEach((watch) => { try { watch(sent); } catch { /* ignore */ } });
    }
    const resolve = waiting.get(key);
    if (!resolve) continue;
    waiting.delete(key);
    handed.add(key);
    resolve(sent);
  }
  const lateDrops = report.dropped.filter(({ entry }) => !handed.has(entry.opId));
  // Pets and scanner drops are told apart (each its own title).
  for (const about of ['scan', 'pets'] as const) {
    const dropNotice = scannerDropNotice(lateDrops.filter(({ entry }) => isPetsKind(entry.capability) === (about === 'pets')));
    if (dropNotice) notices.push({ text: dropNotice, about });
  }
  for (const [key, { entry, result }] of report.results) {
    if (handed.has(key) || !result.ok) continue;
    const notice = lateAnswerNotice(entry, result.data);
    if (notice) notices.push({ text: notice, about: isPetsKind(entry.capability) ? 'pets' : 'scan' });
  }
  for (const notice of notices) noticeListeners.forEach((listener) => { try { listener(notice.text, notice.about); } catch { /* ignore */ } });
  for (const late of lateAddsToCategorize(report.results, handed)) void categorizeLate(late);
};

/**
 * Sends this session's waiting entries (oldest first). Never throws; answers nothing for a
 * signed-out page. The session is the account signed in now and the household shown. A
 * sign-out or a forgotten household meanwhile (`scannerSends.stop()`) ends the send in
 * flight and sends nothing more.
 */
export async function syncScannerIntents(session: ScannerSession | null = currentSession): Promise<SyncReport | null> {
  // After version skew (EH-2) nothing is sent from this page: the entries wait, unchanged, for
  // the page to reload onto the new build (`SkewRecovery`), which then sends them.
  if (!session || isBrowserOffline() || versionSkewDetected()) return null;
  const since = scannerSends.generation();
  try {
    const report = await syncScannerQueue({
      store: queueStore(),
      send: (entry, options) => send(entry, options, since),
      session,
      now: () => Date.now(),
      lock,
      syncLock,
      stopped: () => scannerSends.stoppedSince(since),
      onInflight: (entry) => {
        sentHere.add(entry.opId);
        emitChange();
      },
    });
    if (report.sent > 0) emitChange();
    void holdPageOnlyScans();
    reportLate(report);
    return report;
  } catch {
    return null;
  }
}

/**
 * The entries this tab has marked in flight (EH-23): from that moment the server may have them, so
 * the Pantry page's overlay stops treating them as never sent at once, before the next queue read.
 */
const sentHere = new Set<string>();
export const wasSentHere = (opId: string): boolean => sentHere.has(opId);

/** The session the outbox syncs for (set by `ScannerOutbox`; null when signed out). */
export function setScannerSession(session: ScannerSession | null): void {
  currentSession = session;
}

export type ScannerAnswer<T> =
  | { state: 'saved'; data: T; opId: string }
  | { state: 'refused'; code: PersonalScanRefusal; opId: string }
  /**
   * Waiting to be sent with the same opId. `durable`: stored on this device (IndexedDB),
   * so it survives a reload ("saved on this device"). Not durable (a browser without
   * IndexedDB): held by this page only, lost if it is closed; `final` then resolves with the
   * answer once it comes, and the screen keeps it pending until then.
   */
  | {
    state: 'queued';
    opId: string;
    durable: boolean;
    final?: Promise<ScannerAnswer<T>>;
    /**
     * The answer once a sync on this page gets one (durable or not; never resolves if the page
     * closes first). Unlike `final`, for a durable entry too: what the screen showed for it can
     * settle then (a dashboard tick refused at sync, a trip finished by a queued last tick).
     */
    later?: Promise<ScannerAnswer<T>>;
  };

/**
 * How long a scan waits for the server's answer before it reads as stored on this device
 * (it is: the entry is in IndexedDB, and the send goes on; a late refusal is told once).
 */
export const LIVE_ANSWER_WAIT_MS = 6_000;

/**
 * Sends the queue and waits for `key`'s answer, from this sync or any other on this page, at
 * most `LIVE_ANSWER_WAIT_MS`; null when none came (it is stored and still sent; a later
 * answer is a late one).
 */
const answerOf = async (key: string, session: ScannerSession): Promise<SentAnswer | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = new Promise<SentAnswer | null>((resolve) => {
    waiting.set(key, resolve);
    timer = setTimeout(() => {
      waiting.delete(key);
      resolve(null);
    }, LIVE_ANSWER_WAIT_MS);
  });
  // Syncs run one at a time (across tabs too) and each sends what was stored when it started,
  // so this one, queued after the store, sends the entry: once it is done, an entry it did not
  // answer for (offline, a backoff, an outage ahead of it) has no answer coming now.
  void syncScannerIntents(session).then(() => {
    const resolve = waiting.get(key);
    if (!resolve) return;
    waiting.delete(key);
    resolve(null);
  });
  try {
    return await answer;
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const answerFrom = <T,>(opId: string, sent: SentAnswer | null, durable: boolean): ScannerAnswer<T> => {
  if (!sent) return { state: 'queued', opId, durable };
  if (sent.outcome === 'delete') {
    return sent.result.ok ? { state: 'saved', data: sent.result.data as T, opId } : { state: 'refused', code: 'already_undone', opId };
  }
  if (sent.outcome === 'drop' && !sent.result.ok) return { state: 'refused', code: sent.result.code, opId };
  return { state: 'queued', opId, durable };
};

/**
 * Stores `entry`, sends the queue and answers for it. An entry held only in memory gets
 * `final`, resolved with its answer whenever a sync on this page gets one.
 */
const storeAndAnswer = async <T,>(entry: QueuedScannerIntent, session: ScannerSession): Promise<ScannerAnswer<T>> => {
  const store = queueStore();
  liveAnswers.add(entry.opId);
  try {
    await enqueueIntent(store, entry, lock);
    await holdPageOnlyScans();
    emitChange();
    const final = store.durable ? undefined : new Promise<ScannerAnswer<T>>((resolve) => {
      observers.set(entry.opId, (sent) => resolve(answerFrom<T>(entry.serverOpId, sent, false)));
    });
    let watch: ((sent: SentAnswer) => void) | undefined;
    const later = new Promise<ScannerAnswer<T>>((resolve) => {
      watch = (sent) => resolve(answerFrom<T>(entry.serverOpId, sent, store.durable));
      const set = watchers.get(entry.opId) ?? new Set();
      set.add(watch);
      watchers.set(entry.opId, set);
    });
    const answer = answerFrom<T>(entry.serverOpId, await answerOf(entry.opId, session), store.durable);
    if (answer.state !== 'queued') {
      observers.delete(entry.opId);
      const set = watchers.get(entry.opId);
      if (set && watch) {
        set.delete(watch);
        if (set.size === 0) watchers.delete(entry.opId);
      }
      return answer;
    }
    return { ...answer, ...(final ? { final } : {}), later };
  } finally {
    liveAnswers.delete(entry.opId);
    emitChange();
  }
};

/**
 * Entries this page is waiting on for a live answer (the first seconds after the press, while
 * its caller still shows the outcome itself: saved, "Feed again?", a refusal). The Pets screens
 * show an entry as pending only after that (queued, or held by another tab), so an ordinary
 * online press never flashes "Not synced yet" or a feed the server may still question.
 */
const liveAnswers = new Set<string>();
export const awaitingLiveAnswer = (opId: string): boolean => liveAnswers.has(opId);

/**
 * Stores one scanner write durably, then sends the queue (when online) and answers for this
 * write. `opId`: a fresh UUID per scan (a retry of the same scan reuses it).
 */
export async function runScannerIntent<T>(input: {
  session: ScannerSession;
  capability: Exclude<ScannerCapability, `${string}.undo`>;
  intent: Record<string, unknown>;
  opId?: string;
  /** Kept on this device only, never sent (the item's name for a late notice). */
  meta?: Record<string, unknown>;
}): Promise<ScannerAnswer<T>> {
  const entry = createScannerIntent({
    opId: input.opId ?? crypto.randomUUID(),
    kind: 'action',
    uid: input.session.uid,
    householdId: input.session.householdId,
    capability: input.capability,
    intent: input.intent,
    ...(input.meta ? { meta: input.meta } : {}),
  }, new Date());
  return storeAndAnswer<T>(entry, input.session);
}

export type UndoAnswer =
  /** Never sent: removed from this device; nothing reached the server. */
  | { state: 'removed' }
  | ScannerAnswer<{ status: 'undone' | 'already' | 'not_applied' }>;

/** Undo of a scanner write by its opId: removed locally if never sent, else an Undo intent. */
export async function undoScannerIntent(input: { session: ScannerSession; capability: ScannerCapability; opId: string; meta?: Record<string, unknown> }): Promise<UndoAnswer> {
  const undoCapability = SCANNER_UNDO_OF[input.capability];
  if (!undoCapability) throw new Error('That change has no Undo.');
  if (await removeIfNeverSent(queueStore(), input.opId, lock)) {
    emitChange();
    return { state: 'removed' };
  }
  const entry = createScannerIntent({
    opId: input.opId, kind: 'undo', uid: input.session.uid, householdId: input.session.householdId, capability: undoCapability,
    ...(input.meta ? { meta: input.meta } : {}),
  }, new Date());
  return storeAndAnswer(entry, input.session);
}

// ---------------------------------------------------------------------------
// The scan card (SH3-22, SH3-23): one queued intent per tap
// ---------------------------------------------------------------------------

/**
 * The card's Put in pantry: one intent (`card.pantry`) with "Remember this barcode" in it, so
 * the action and the library save are one server operation under one opId. Undo it with
 * `undoScannerIntent({ capability: 'card.pantry', opId })`.
 */
export function putInPantryFromCard(input: { session: ScannerSession; card: CardPutInput; opId?: string }): Promise<ScannerAnswer<PantryRestockResult>> {
  return runScannerIntent<PantryRestockResult>({ session: input.session, capability: 'card.pantry', intent: cardPantryIntent(input.card), opId: input.opId });
}

/** The card's Add to list: one intent (`card.list`); Undo with `undoScannerIntent({ capability: 'card.list', opId })`. */
export function addToListFromCard(input: { session: ScannerSession; card: CardListInput; opId?: string }): Promise<ScannerAnswer<AddResult>> {
  return runScannerIntent<AddResult>({ session: input.session, capability: 'card.list', intent: cardListIntent(input.card), opId: input.opId });
}

/** A correction to a saved library product (`library.update`; no Undo). */
export function correctLibraryProduct(input: { session: ScannerSession; correction: LibraryCorrection; opId?: string }): Promise<ScannerAnswer<LibraryUpdateResult>> {
  return runScannerIntent<LibraryUpdateResult>({ session: input.session, capability: 'library.update', intent: libraryCorrectionIntent(input.correction), opId: input.opId });
}

export { forgetScannerIntents, onScannerQueueChange } from './personal-store';
