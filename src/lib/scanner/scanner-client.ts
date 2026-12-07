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
import { auth, db } from '@/lib/firebase';
import { isBrowserOffline } from '@/lib/firestore-offline';
import { emitScannerQueueChange, queueLock, queueStore } from './personal-store';
import {
  addScannedItemsAction,
  restockPantryItemAction,
  saveProductToLibraryAction,
  undoPantryRestockAction,
  undoPantryUseAction,
  undoScannedAddAction,
  usePantryItemAction,
} from '@/app/shopping/scanner-actions';
import {
  SCANNER_UNDO_OF,
  createScannerIntent,
  enqueueIntent,
  removeIfNeverSent,
  scannerDropNotice,
  syncScannerQueue,
  type QueuedScannerIntent,
  type ScannerCapability,
  type ScannerSession,
  type SendResult,
  type SyncReport,
} from './personal-queue';
import { lateAnswerNotice } from './late-notices';
import type { PersonalScanRefusal } from './refusals';

const noticeListeners = new Set<(notice: string) => void>();
const lock = queueLock;
const emitChange = emitScannerQueueChange;

/** Runs `listener` with each late notice (a queued change refused or found to do nothing). */
export function onScannerLateNotice(listener: (notice: string) => void): () => void {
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
};

/** Sends one entry as the person signed in now; never under another account. */
const send = async (entry: QueuedScannerIntent, options: { queued: boolean }): Promise<SendResult> => {
  const user = auth.currentUser;
  // Signed out or another account meanwhile: no answer (it waits; signing out removes it).
  if (!user || user.uid !== entry.uid) throw new Error('scanner-session-changed');
  // A list this device created moments ago ("Groceries" made by the station offline) must
  // reach the server before an addition to it, or the server answers `gone`: wait for this
  // device's own Firestore writes first, for a few seconds at most.
  if (entry.capability === 'shopping.add') await settleOwnWrites();
  const idToken = await user.getIdToken();
  const request = {
    ...entry.intent,
    idToken,
    householdId: entry.householdId,
    uid: entry.uid,
    opId: entry.serverOpId,
    ...(options.queued ? { queued: { createdAt: entry.createdAt } } : {}),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A call that never settles (a dropped connection the browser does not report) must
    // not hold the queue's lock: past the limit it is a send without an answer, resent later.
    return await Promise.race([
      ACTIONS[entry.capability](request as never),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('scanner-send-timeout')), SEND_TIMEOUT_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const OWN_WRITES_WAIT_MS = 8_000;
/** The longest one send may take before it counts as sent without an answer. */
const SEND_TIMEOUT_MS = 20_000;
const settleOwnWrites = async () => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      waitForPendingWrites(db).catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, OWN_WRITES_WAIT_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Callers on this page waiting for an entry's answer, by record key: whichever sync on this
 * page sends the entry (the caller's own, or the outbox's) hands the answer to the caller,
 * not to a late notice.
 */
type SentAnswer = SyncReport['results'] extends Map<string, infer R> ? R : never;
const waiting = new Map<string, (sent: SentAnswer | null) => void>();
let currentSession: ScannerSession | null = null;

const reportLate = (report: SyncReport) => {
  const notices: string[] = [];
  const handed = new Set<string>();
  for (const [key, sent] of report.results) {
    const resolve = waiting.get(key);
    if (!resolve || sent.outcome === 'retry' || sent.outcome === 'halt') continue;
    waiting.delete(key);
    handed.add(key);
    resolve(sent);
  }
  const lateDrops = report.dropped.filter(({ entry }) => !handed.has(entry.opId));
  const dropNotice = scannerDropNotice(lateDrops);
  if (dropNotice) notices.push(dropNotice);
  for (const [key, { entry, result }] of report.results) {
    if (handed.has(key) || !result.ok) continue;
    const notice = lateAnswerNotice(entry, result.data);
    if (notice) notices.push(notice);
  }
  for (const notice of notices) noticeListeners.forEach((listener) => { try { listener(notice); } catch { /* ignore */ } });
};

/**
 * Sends this session's waiting entries (oldest first). Never throws; answers nothing for a
 * signed-out page. The session is the account signed in now and the household shown.
 */
export async function syncScannerIntents(session: ScannerSession | null = currentSession): Promise<SyncReport | null> {
  if (!session || isBrowserOffline()) return null;
  try {
    const report = await syncScannerQueue({ store: queueStore(), send, session, now: () => Date.now(), lock });
    if (report.sent > 0) emitChange();
    reportLate(report);
    return report;
  } catch {
    return null;
  }
}

/** The session the outbox syncs for (set by `ScannerOutbox`; null when signed out). */
export function setScannerSession(session: ScannerSession | null): void {
  currentSession = session;
}

export type ScannerAnswer<T> =
  | { state: 'saved'; data: T; opId: string }
  | { state: 'refused'; code: PersonalScanRefusal; opId: string }
  /** Stored on this device; sent with the same opId when possible. */
  | { state: 'queued'; opId: string };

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
  // Syncs on this page run one at a time: once this one is done, an entry it did not answer
  // for (offline, a backoff, an outage ahead of it) has no answer coming now.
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

const answerFrom = <T,>(opId: string, sent: SentAnswer | null): ScannerAnswer<T> => {
  if (!sent) return { state: 'queued', opId };
  if (sent.outcome === 'delete') {
    return sent.result.ok ? { state: 'saved', data: sent.result.data as T, opId } : { state: 'refused', code: 'already_undone', opId };
  }
  if (sent.outcome === 'drop' && !sent.result.ok) return { state: 'refused', code: sent.result.code, opId };
  return { state: 'queued', opId };
};

/**
 * Stores one scanner write durably, then sends the queue (when online) and answers for this
 * write. `opId`: a fresh UUID per scan (a retry of the same scan reuses it).
 */
export async function runScannerIntent<T>(input: {
  session: ScannerSession;
  capability: Exclude<ScannerCapability, `${string}.undo`>;
  intent: Record<string, unknown>;
  opId?: string;
}): Promise<ScannerAnswer<T>> {
  const entry = createScannerIntent({
    opId: input.opId ?? crypto.randomUUID(),
    kind: 'action',
    uid: input.session.uid,
    householdId: input.session.householdId,
    capability: input.capability,
    intent: input.intent,
  }, new Date());
  await enqueueIntent(queueStore(), entry, lock);
  emitChange();
  return answerFrom<T>(entry.serverOpId, await answerOf(entry.opId, input.session));
}

export type UndoAnswer =
  /** Never sent: removed from this device; nothing reached the server. */
  | { state: 'removed' }
  | ScannerAnswer<{ status: 'undone' | 'already' | 'not_applied' }>;

/** Undo of a scanner write by its opId: removed locally if never sent, else an Undo intent. */
export async function undoScannerIntent(input: { session: ScannerSession; capability: ScannerCapability; opId: string }): Promise<UndoAnswer> {
  const undoCapability = SCANNER_UNDO_OF[input.capability];
  if (!undoCapability) throw new Error('That change has no Undo.');
  if (await removeIfNeverSent(queueStore(), input.opId, lock)) {
    emitChange();
    return { state: 'removed' };
  }
  const entry = createScannerIntent({
    opId: input.opId, kind: 'undo', uid: input.session.uid, householdId: input.session.householdId, capability: undoCapability,
  }, new Date());
  await enqueueIntent(queueStore(), entry, lock);
  emitChange();
  return answerFrom(entry.serverOpId, await answerOf(entry.opId, input.session));
}

export { forgetScannerIntents, onScannerQueueChange } from './personal-store';
