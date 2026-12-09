// A person's durable scanner queue (docs/modules/shopping/README.md, "Personal offline
// queue"; audit 3 EH-23). The personal counterpart of a wall tablet's face-action queue
// (src/lib/devices/offline-queue.ts), with the same rules:
//
// - Every scanner write (a shopping add, a pantry Used up or Restock, a library save, the scan
//   card's Put in pantry, Add to list and library correction, the Shopping page's typed adds, ticks, Not
//   bought, item edits, removes and Clear purchased, the Pantry page's Used one, One more, Out of
//   this, adds, edits, moves and deletes (EH-23), and their Undo), and every Pets write a person makes on
//   a phone or desktop (a feeding, a care entry, a dose, and their Undo; audit 3 EH-23), is
//   written to IndexedDB (`homehub-personal`, store `queue`) before it is
//   sent, so a scan made offline, or one whose answer never came, survives a reload. Its
//   intent is immutable: the account, household, operation and payload never change; only
//   the send fields (attempts, state, last error, next attempt) do.
// - Each entry is bound to the account (uid) and household it was made under. Sync sends
//   only the entries of the session signed in now; another account's or household's entries
//   are never sent (the server refuses them too: `wrong_account`, membership), and they are
//   removed when this device forgets that household (sign-out, leaving, switching; SL-3).
// - Sync runs under the Web Lock `homehub-personal-sync` (one sender across tabs), oldest
//   first, and takes the storage lock `homehub-personal-queue` only for each short read or
//   write, never across a send, so a new scan is stored at once while a sync is sending (the
//   next sync sends it). It
//   goes through the same server action a live scan uses, with the entry's opId (a resend reuses it, so the server
//   replays instead of applying twice) and, once the entry has waited, `queued: { createdAt }`.
//   The server re-authorizes every send. Each entry is marked in flight durably before it is
//   sent, so a crash mid-send leaves it uncertain and it is resent with the same opId.
// - An entry is removed locally only while it has never been sent; anything that may have
//   reached the server is reversed by an Undo intent for its opId.

import type { PersonalScanRefusal } from './refusals';
import { isVersionSkewError, reportVersionSkew } from '@/lib/shell/version-skew';

/**
 * The kinds of queued scanner intent. Most are the server operation's own name. The scan
 * card's (SH3-22) are their own kinds, one intent per card tap, each sent through its own
 * server action and recorded by the server under an existing operation, whose Undo it shares:
 * `card.pantry` (Put in pantry, with "Remember this barcode") is recorded as `pantry.restock`,
 * `card.list` (Add to list, with "Remember") as `shopping.add`. `library.update` is a correction
 * to a saved product (no Undo). The payloads are built by src/lib/scanner/card-intents.ts.
 */
export type ScannerCapability =
  | 'shopping.add'
  | 'shopping.add.undo'
  | 'pantry.useUp'
  | 'pantry.useUp.undo'
  | 'pantry.restock'
  | 'pantry.restock.undo'
  | 'library.save'
  | 'card.pantry'
  | 'card.list'
  | 'library.update'
  // The Shopping page's own writes on a phone (EH-23): a typed or quick add (`list.add`,
  // recorded as `shopping.add`), a tick and its Undo, Not bought, an item edit, Remove and its Undo.
  | 'list.add'
  | 'shopping.tick'
  | 'shopping.tick.undo'
  | 'shopping.untick'
  | 'shopping.editItem'
  | 'shopping.remove'
  | 'shopping.remove.undo'
  // The Pantry page's own writes on a phone (EH-23): Used one and One more on the batch the page
  // chose (`pantry.useOne` / `pantry.addOne`, recorded as pantry.useUp / pantry.restock, whose
  // Undo they share), Out of this and its Undo, the Add Item form, an edit, a move and a delete;
  // and the Shopping page's Clear purchased.
  | 'pantry.useOne'
  | 'pantry.addOne'
  | 'pantry.outOf'
  | 'pantry.outOf.undo'
  | 'pantry.add'
  | 'pantry.edit'
  | 'pantry.move'
  | 'pantry.delete'
  | 'shopping.clear'
  // A person's Pets writes (audit 3 EH-23, docs/modules/pets/README.md, "Server operations"):
  // the same queue, the same rules; each is its server operation's own name.
  | 'pets.feed'
  | 'pets.feed.undo'
  | 'pets.care.add'
  | 'pets.care.undo'
  | 'pets.dose.give'
  | 'pets.dose.undo'
  // The rest of a person's Pets writes (EH-23 part 2): no Undo of their own (as on a phone before).
  | 'pets.note.add'
  | 'pets.note.pin'
  | 'pets.note.unpin'
  | 'pets.note.editPinned'
  | 'pets.note.delete'
  | 'pets.weight.add'
  | 'pets.log.delete'
  | 'pets.log.correctTime'
  | 'pets.dose.oneOff'
  | 'pets.course.edit'
  | 'pets.course.finish'
  | 'pets.course.resume'
  | 'pets.medication.confirmLegacy'
  | 'pets.medication.finishLegacy'
  | 'pets.medication.mergeLegacy'
  | 'pets.pet.create'
  | 'pets.profile.edit';

const CAPABILITIES: ReadonlySet<string> = new Set<ScannerCapability>([
  'shopping.add', 'shopping.add.undo', 'pantry.useUp', 'pantry.useUp.undo', 'pantry.restock', 'pantry.restock.undo', 'library.save',
  'card.pantry', 'card.list', 'library.update',
  'list.add', 'shopping.tick', 'shopping.tick.undo', 'shopping.untick', 'shopping.editItem', 'shopping.remove', 'shopping.remove.undo',
  'pantry.useOne', 'pantry.addOne', 'pantry.outOf', 'pantry.outOf.undo', 'pantry.add', 'pantry.edit', 'pantry.move', 'pantry.delete', 'shopping.clear',
  'pets.feed', 'pets.feed.undo', 'pets.care.add', 'pets.care.undo', 'pets.dose.give', 'pets.dose.undo',
  'pets.note.add', 'pets.note.pin', 'pets.note.unpin', 'pets.note.editPinned', 'pets.note.delete', 'pets.weight.add', 'pets.log.delete', 'pets.log.correctTime', 'pets.dose.oneOff', 'pets.course.edit', 'pets.course.finish', 'pets.course.resume', 'pets.medication.confirmLegacy', 'pets.medication.finishLegacy', 'pets.medication.mergeLegacy', 'pets.pet.create', 'pets.profile.edit',
]);

/** The Undo of each undoable scanner operation (a card kind's is its server operation's Undo). */
export const SCANNER_UNDO_OF: Readonly<Partial<Record<ScannerCapability, ScannerCapability>>> = {
  'shopping.add': 'shopping.add.undo',
  'pantry.useUp': 'pantry.useUp.undo',
  'pantry.restock': 'pantry.restock.undo',
  'card.pantry': 'pantry.restock.undo',
  'card.list': 'shopping.add.undo',
  'list.add': 'shopping.add.undo',
  'shopping.tick': 'shopping.tick.undo',
  'shopping.remove': 'shopping.remove.undo',
  'pantry.useOne': 'pantry.useUp.undo',
  'pantry.addOne': 'pantry.restock.undo',
  'pantry.outOf': 'pantry.outOf.undo',
  'pets.feed': 'pets.feed.undo',
  'pets.care.add': 'pets.care.undo',
  'pets.dose.give': 'pets.dose.undo',
};

/** The Pets kinds (a person's feeding, care entry and dose, and their Undo). */
export const isPetsKind = (capability: ScannerCapability): boolean => capability.startsWith('pets.');

/** The kinds whose server operation is a shopping add (a scan add, the card's Add to list, or a typed add). */
export const isShoppingAddKind = (capability: ScannerCapability): boolean => capability === 'shopping.add' || capability === 'card.list' || capability === 'list.add';

export type QueueSendState = 'pending' | 'inflight' | 'uncertain';

export type QueuedScannerIntent = {
  /** The record key: the operation's opId, or `undo:<opId>` for its Undo. */
  readonly opId: string;
  /** The opId the server is sent (an Undo names the operation it reverses). */
  readonly serverOpId: string;
  readonly kind: 'action' | 'undo';
  /** The account and household the intent was made under. */
  readonly uid: string;
  readonly householdId: string;
  readonly capability: ScannerCapability;
  /** Operation-specific payload, validated by the server. */
  readonly intent: Readonly<Record<string, unknown>>;
  /**
   * What only this device needs about the entry, never sent (EH-23): the item's name for a
   * late notice, an Undo's target for the pending overlay after a reload. Absent on older entries.
   */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** Device clock, ISO. */
  readonly createdAt: string;
  attempts: number;
  sendState: QueueSendState;
  lastError: PersonalScanRefusal | null;
  nextAttemptAt: number | null;
  /** Sends the server answered with `failed` (see `MAX_ANSWERED_FAILURES`). */
  answeredFailures?: number;
};

export const SEND_FIELDS = ['attempts', 'sendState', 'lastError', 'nextAttemptAt', 'answeredFailures'] as const;
type SendFields = Pick<QueuedScannerIntent, typeof SEND_FIELDS[number]>;

export const RETRY_BASE_MS = 5_000;
export const RETRY_CAP_MS = 5 * 60_000;
/**
 * A first send this soon after the scan is a live send (no `queued`); anything later, or any
 * resend, is a queued replay (the server then checks its age and stores its creation time,
 * which gives a queued Undo of it R1's longer window).
 */
export const LIVE_SEND_MS = 10_000;
/**
 * A server that answered `failed` (an unexpected error) this many times for one entry is not
 * going to apply it: it is dropped with a notice rather than holding every later scan behind it.
 * A send without an answer (a thrown call, a timeout) never counts: it may have applied.
 */
export const MAX_ANSWERED_FAILURES = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Backoff after a transient failure: 5 s doubling to 5 min. */
export const retryDelay = (attempts: number): number => Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));

const deepFreeze = <T,>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

export const undoKey = (opId: string): string => `undo:${opId.toLowerCase()}`;

export type NewScannerIntent = {
  /** The operation's opId (a UUID taken once per scan); an Undo names the operation's. */
  opId: string;
  kind: 'action' | 'undo';
  uid: string;
  householdId: string;
  capability: ScannerCapability;
  intent?: Record<string, unknown>;
  /** Kept on this device only (`QueuedScannerIntent.meta`). */
  meta?: Record<string, unknown>;
};

/** A new entry with a frozen copy of its intent. Throws on a malformed entry (a programming error). */
export function createScannerIntent(input: NewScannerIntent, now: Date): QueuedScannerIntent {
  if (!UUID.test(input.opId)) throw new Error('A scanner intent needs a UUID opId.');
  if (!CAPABILITIES.has(input.capability)) throw new Error('Unknown scanner operation.');
  if ((input.kind === 'undo') !== input.capability.endsWith('.undo')) throw new Error('An Undo intent names an Undo operation.');
  if (!input.uid || !input.householdId) throw new Error('A scanner intent names its account and household.');
  const serverOpId = input.opId.toLowerCase();
  return {
    opId: input.kind === 'undo' ? undoKey(serverOpId) : serverOpId,
    serverOpId,
    kind: input.kind,
    uid: input.uid,
    householdId: input.householdId,
    capability: input.capability,
    intent: deepFreeze(structuredClone(input.intent ?? {})),
    ...(input.meta ? { meta: deepFreeze(structuredClone(input.meta)) } : {}),
    createdAt: now.toISOString(),
    attempts: 0,
    sendState: 'pending',
    lastError: null,
    nextAttemptAt: null,
  };
}

/** The entry with new send fields; every other field is kept exactly (immutable intent). */
export function withSendFields(entry: QueuedScannerIntent, patch: Partial<SendFields>): QueuedScannerIntent {
  const next: QueuedScannerIntent = { ...entry };
  for (const key of SEND_FIELDS) {
    if (key in patch) (next as Record<string, unknown>)[key] = patch[key];
  }
  return next;
}

/** The person signed in now: the account and the household shown. */
export type ScannerSession = { uid: string; householdId: string };

/** An entry is sent only under the account and household it was made under. */
export const belongsToSession = (entry: Pick<QueuedScannerIntent, 'uid' | 'householdId'>, session: ScannerSession): boolean =>
  entry.uid === session.uid && entry.householdId === session.householdId;

/** Never sent: it can be dropped locally without the server ever knowing it. */
export const neverSent = (entry: QueuedScannerIntent): boolean => entry.attempts === 0 && entry.sendState === 'pending';

export const syncOrder = (entries: readonly QueuedScannerIntent[]): QueuedScannerIntent[] =>
  [...entries].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.kind === b.kind ? a.opId.localeCompare(b.opId) : a.kind === 'action' ? -1 : 1));

/** Whether this send is a queued replay (it waited, or it is a resend). */
export const sendsAsQueued = (entry: QueuedScannerIntent, nowMs: number): boolean =>
  entry.attempts > 1 || nowMs - Date.parse(entry.createdAt) > LIVE_SEND_MS;

export type SendResult = { ok: true; data: unknown } | { ok: false; code: PersonalScanRefusal };
export type ScannerSender = (entry: QueuedScannerIntent, options: { queued: boolean }) => Promise<SendResult>;

/**
 * `delete`: answered (an applied operation, its idempotent replay, `already_undone`);
 * `halt`: the sign-in is no longer accepted, so nothing more is sent now and the entry
 * waits (a fresh sign-in of the same account sends it; signing out removes it);
 * `drop`: refused for good (permission, staleness, a conflict, a changed item), one notice;
 * `retry`: no answer, an outage or an unexpected failure, resent later with the same opId.
 */
export type SyncOutcome = 'delete' | 'halt' | 'drop' | 'retry';

const TRANSIENT: ReadonlySet<PersonalScanRefusal> = new Set(['unavailable', 'failed']);

export function classifySyncResult(result: SendResult): SyncOutcome {
  if (result.ok) return 'delete';
  if (result.code === 'already_undone') return 'delete';
  if (result.code === 'unauthenticated') return 'halt';
  if (TRANSIENT.has(result.code)) return 'retry';
  return 'drop';
}

// ---------------------------------------------------------------------------
// Store operations (each under the queue lock)
// ---------------------------------------------------------------------------

export type ScannerStore = {
  all(): Promise<QueuedScannerIntent[]>;
  get(opId: string): Promise<QueuedScannerIntent | undefined>;
  put(value: QueuedScannerIntent): Promise<void>;
  delete(opId: string): Promise<void>;
};

type Lock = <R>(work: () => Promise<R>) => Promise<R>;

/** Writes a new entry durably. Resolves only once stored (the UI may then say "will sync"). */
export async function enqueueIntent(store: ScannerStore, entry: QueuedScannerIntent, lock: Lock): Promise<void> {
  await lock(async () => {
    if (await store.get(entry.opId)) throw new Error('That change is already queued.');
    await store.put(entry);
  });
}

/** Removes an entry only while it has never been sent. Returns whether it was removed. */
export async function removeIfNeverSent(store: ScannerStore, opId: string, lock: Lock): Promise<boolean> {
  return lock(async () => {
    const entry = await store.get(opId.toLowerCase());
    if (!entry || !neverSent(entry)) return false;
    await store.delete(entry.opId);
    return true;
  });
}

/** Removes every entry of `householdId` (null: of every household), sent or not (SL-3). */
export async function forgetIntents(store: ScannerStore, householdId: string | null, lock: Lock): Promise<number> {
  return lock(async () => {
    const entries = await store.all();
    const gone = entries.filter((entry) => householdId === null || entry.householdId === householdId);
    for (const entry of gone) await store.delete(entry.opId);
    return gone.length;
  });
}

export type SyncReport = {
  sent: number;
  /** Each sent entry's outcome and answer, by record key. */
  results: Map<string, { entry: QueuedScannerIntent; outcome: SyncOutcome; result: SendResult }>;
  dropped: Array<{ entry: QueuedScannerIntent; code: PersonalScanRefusal }>;
  /** The sign-in was refused: sync stopped. */
  halted: boolean;
  /** Entries of this session still waiting (backoff, an outage, or after a halt). */
  waiting: number;
  /** Entries of another account or household, left unsent. */
  otherSession: number;
  /**
   * EH-2: a send was rejected for version skew (a deploy since this page loaded). That entry was
   * put back exactly as before the send (no attempt, no answered failure, no backoff) and sync
   * stopped: the page must reload to send it.
   */
  skew: boolean;
};

/**
 * One sender at a time for syncs that were given no lock of their own (tests, and any
 * caller on one page); the browser passes the Web Lock `homehub-personal-sync` instead.
 */
let localSyncChain: Promise<unknown> = Promise.resolve();
const localSyncLock: Lock = (work) => {
  const next = localSyncChain.then(work, work);
  localSyncChain = next.catch(() => undefined);
  return next;
};

/**
 * Sends this session's entries oldest first. Two locks: `syncLock` is held for the whole
 * sync (one sender across tabs), `lock` (the storage lock every reader and writer of the
 * queue takes) only for each short read or write, never across a network call, so a new
 * scan is stored at once (and survives a reload) while a slow send or a backlog is still
 * going, and a forget or a never-sent Undo removal never waits for one either. Each round
 * re-reads the queue: the oldest due entry of the session is marked in flight (attempts + 1)
 * durably under the storage lock, sent, and its outcome applied under the storage lock
 * again, only while it is still stored (one forgotten meanwhile is never put back and its
 * answer is not reported). Stops at the first entry still in backoff or failing
 * transiently, so later entries never overtake it. Only the entries stored when it started
 * are sent: one stored during the sync is sent by the next one (the storing page queues its
 * own right after), so a scan made in another tab gets its answer in that tab. Entries of
 * another account or household are never sent or touched.
 */
export async function syncScannerQueue(deps: {
  store: ScannerStore;
  send: ScannerSender;
  session: ScannerSession;
  now: () => number;
  lock: Lock;
  /** Held for the whole sync (default: one in-memory sender at a time). Never the storage lock. */
  syncLock?: Lock;
  /** True once this sync must send nothing more (sign-out, a forgotten household). */
  stopped?: () => boolean;
  /** Whether a rejected send is version skew (default `isVersionSkewError`). */
  isSkew?: (error: unknown) => boolean;
  /** Told each entry once it is marked in flight, before it is sent (an overlay stops treating it as never sent). */
  onInflight?: (entry: QueuedScannerIntent) => void;
}): Promise<SyncReport> {
  return (deps.syncLock ?? localSyncLock)(async () => {
    const report: SyncReport = { sent: 0, results: new Map(), dropped: [], halted: false, waiting: 0, otherSession: 0, skew: false };
    const tried = new Set<string>();
    // The entries stored when it started: one stored meanwhile is left to the sync of the
    // page that stored it (queued behind this one), so its answer reaches that page.
    const due = await deps.lock(async () => new Set((await deps.store.all()).map((entry) => entry.opId)));
    for (;;) {
      if (deps.stopped?.()) break;
      // Under the storage lock: the next due entry, marked in flight before it is sent.
      const picked = await deps.lock(async () => {
        const entries = syncOrder(await deps.store.all()).filter((entry) => belongsToSession(entry, deps.session) && due.has(entry.opId) && !tried.has(entry.opId));
        const first = entries[0];
        if (!first) return null;
        // A backoff further ahead than the longest one is a clock that went back: due now.
        const waitLeft = first.nextAttemptAt === null ? 0 : first.nextAttemptAt - deps.now();
        if (waitLeft > 0 && waitLeft <= RETRY_CAP_MS) return null;
        const inflight = withSendFields(first, { attempts: first.attempts + 1, sendState: 'inflight' });
        await deps.store.put(inflight);
        return { inflight, before: first };
      });
      if (!picked) break;
      const { inflight: next, before } = picked;
      tried.add(next.opId);
      deps.onInflight?.(next);
      let result: SendResult;
      let answered = true;
      try {
        result = await deps.send(next, { queued: sendsAsQueued(next, deps.now()) });
      } catch (error) {
        if ((deps.isSkew ?? isVersionSkewError)(error)) {
          // Version skew (EH-2): the server looked the action up and ran nothing. The entry goes
          // back exactly as it was (still never sent if it never was), unless it was forgotten.
          await deps.lock(async () => {
            if (await deps.store.get(next.opId)) await deps.store.put(before);
          });
          reportVersionSkew();
          report.skew = true;
          break;
        }
        // No answer: it may or may not have reached the server.
        result = { ok: false, code: 'failed' };
        answered = false;
      }
      report.sent += 1;
      const failures = answered && !result.ok && result.code === 'failed' ? (next.answeredFailures ?? 0) + 1 : next.answeredFailures ?? 0;
      const outcome = failures >= MAX_ANSWERED_FAILURES ? 'drop' : classifySyncResult(result);
      const kept = await deps.lock(async () => {
        // Forgotten meanwhile (sign-out, another household): never put back.
        if (!(await deps.store.get(next.opId))) return false;
        if (outcome === 'delete' || outcome === 'drop') {
          await deps.store.delete(next.opId);
        } else {
          await deps.store.put(withSendFields(next, {
            answeredFailures: failures,
            sendState: 'uncertain',
            lastError: (result as { code: PersonalScanRefusal }).code,
            nextAttemptAt: outcome === 'halt' ? null : deps.now() + retryDelay(next.attempts),
          }));
        }
        return true;
      });
      if (!kept) continue;
      report.results.set(next.opId, { entry: next, outcome, result });
      if (outcome === 'drop') report.dropped.push({ entry: next, code: (result as { code: PersonalScanRefusal }).code });
      if (outcome === 'retry' || outcome === 'halt') {
        report.halted = report.halted || outcome === 'halt';
        break;
      }
    }
    const left = await deps.store.all();
    report.waiting = left.filter((entry) => belongsToSession(entry, deps.session)).length;
    report.otherSession = left.length - report.waiting;
    return report;
  });
}

const ACTION_WORDS: Record<ScannerCapability, string> = {
  'shopping.add': 'an addition to the shopping list',
  'shopping.add.undo': 'an Undo of a shopping addition',
  'pantry.useUp': 'a Used up',
  'pantry.useUp.undo': 'an Undo of a Used up',
  'pantry.restock': 'a Restock',
  'pantry.restock.undo': 'an Undo of a Restock',
  'library.save': 'a library save',
  'card.pantry': 'a Put in pantry',
  'card.list': 'an addition to the shopping list',
  'library.update': 'a library correction',
  'list.add': 'an addition to the shopping list',
  'shopping.tick': 'a tick',
  'shopping.tick.undo': 'an Undo of a tick',
  'shopping.untick': 'a Not bought',
  'shopping.editItem': 'an item edit',
  'shopping.remove': 'a removal from the list',
  'shopping.remove.undo': 'an Undo of a removal',
  'pantry.useOne': 'a Used one',
  'pantry.addOne': 'a One more',
  'pantry.outOf': 'an Out of this',
  'pantry.outOf.undo': 'an Undo of an Out of this',
  'pantry.add': 'an addition to the pantry',
  'pantry.edit': 'a pantry edit',
  'pantry.move': 'a pantry move',
  'pantry.delete': 'a pantry delete',
  'shopping.clear': 'a Clear purchased',
  'pets.feed': 'a feeding',
  'pets.feed.undo': 'an Undo of a feeding',
  'pets.care.add': 'a care entry',
  'pets.care.undo': 'an Undo of a care entry',
  'pets.dose.give': 'a dose',
  'pets.dose.undo': 'an Undo of a dose',
  'pets.note.add': 'a note',
  'pets.note.pin': 'a note pin',
  'pets.note.unpin': 'a note unpin',
  'pets.note.editPinned': 'a note edit',
  'pets.note.delete': 'a note removal',
  'pets.weight.add': 'a weight',
  'pets.log.delete': 'a removal from a pet\'s history',
  'pets.log.correctTime': 'a feeding time correction',
  'pets.dose.oneOff': 'a one-off dose',
  'pets.course.edit': 'a medication course change',
  'pets.course.finish': 'a finished course',
  'pets.course.resume': 'a resumed course',
  'pets.medication.confirmLegacy': 'a medication schedule',
  'pets.medication.finishLegacy': 'a finished medication',
  'pets.medication.mergeLegacy': 'a medication merge',
  'pets.pet.create': 'a new pet',
  'pets.profile.edit': 'a pet edit',
};

/** The one plain notice for scanner changes refused when they synced. */
export function scannerDropNotice(dropped: ReadonlyArray<{ entry: QueuedScannerIntent; code: PersonalScanRefusal }>): string | null {
  if (dropped.length === 0) return null;
  const first = dropped[0];
  const pets = dropped.every(({ entry }) => isPetsKind(entry.capability));
  const what = dropped.length === 1 ? ACTION_WORDS[first.entry.capability] : `${dropped.length} ${pets ? 'pet changes' : 'scanner changes'}`;
  const reason = (() => {
    switch (first.code) {
      case 'forbidden':
        return isPetsKind(first.entry.capability) ? 'you can no longer log for pets in this household.' : 'you no longer have shopping access in this household.';
      case 'stale_intent':
        return 'it waited too long to sync.';
      case 'undo_expired':
        return 'it was too late to undo.';
      case 'changed_since':
      case 'not_undoable':
        return 'it changed since, so it was not undone.';
      default:
        return 'HomeHub refused it.';
    }
  })();
  return `${what[0].toUpperCase()}${what.slice(1)} from this device couldn't be saved: ${reason}`;
}

// ---------------------------------------------------------------------------
// Send helpers (pure; the browser wiring is in scanner-client.ts and personal-store.ts)
// ---------------------------------------------------------------------------

/**
 * Whether `wait` settles (resolves or rejects) within `ms`. A scanner addition waits for
 * this device's own Firestore writes first (a list the station created offline); when they
 * have not reached the server in time the send does not go out (it is retried later),
 * because the server would answer `gone` for a list that is still on its way.
 */
export async function settlesWithin(wait: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      wait.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const SCANNER_STOPPED = 'scanner-stopped';
export const SCANNER_OWN_WRITES_PENDING = 'scanner-own-writes-pending';

/**
 * The scanner operations that wait for this device's own queued Firestore writes before
 * they are sent: every one. Each reads on the server what this page may still be writing
 * through the client SDK (a "Groceries" list the station created offline, pantry stock
 * created or changed offline on the Pantry page with `saveBatch` / `changePackagesTogether`,
 * an item edited before its Undo): sent first, it would read the older server copy and record
 * `gone`, `not_stocked` or `changed_since`, and the scan would be lost.
 */
export const waitsForOwnWrites = (capability: ScannerCapability): boolean => CAPABILITIES.has(capability);

/**
 * The first step of a send (`stoppableSend`'s `prepare`): this device's own writes have
 * settled (at most `waitMs`; otherwise the send does not go out and the entry stays queued
 * for a retry), then the sign-in token.
 */
export async function prepareSend(capability: ScannerCapability, deps: {
  ownWrites: () => Promise<unknown>;
  token: () => Promise<string>;
  waitMs: number;
}): Promise<string> {
  if (waitsForOwnWrites(capability) && !(await settlesWithin(deps.ownWrites(), deps.waitMs))) throw new Error(SCANNER_OWN_WRITES_PENDING);
  return deps.token();
}

/**
 * The stop signal of the sends on this page: `stop()` (sign-out, a household forgotten)
 * ends every send in flight at once (`race` rejects, so the sync releases the queue lock
 * with the entry kept for a resend) and makes a sync that started before it send nothing
 * more (`stoppedSince`). A sync started afterwards runs normally.
 */
export function createStopSignal() {
  let generation = 0;
  const listeners = new Set<() => void>();
  return {
    generation: () => generation,
    stoppedSince: (since: number) => generation !== since,
    stop() {
      generation += 1;
      [...listeners].forEach((listener) => listener());
    },
    race<T>(work: Promise<T>, since: number): Promise<T> {
      if (generation !== since) return Promise.reject(new Error(SCANNER_STOPPED));
      let listener: (() => void) | undefined;
      const stopped = new Promise<never>((_, reject) => {
        listener = () => reject(new Error(SCANNER_STOPPED));
        listeners.add(listener);
      });
      return Promise.race([work, stopped]).finally(() => { if (listener) listeners.delete(listener); });
    },
  };
}

export type StopSignal = ReturnType<typeof createStopSignal>;

export const SCANNER_SEND_TIMEOUT = 'scanner-send-timeout';

/**
 * One send in two steps under the stop signal and one time limit: `prepare` (this device's
 * own writes, the sign-in token) and then `invoke` (the server action). A stop (sign-out, a
 * household forgotten) or the limit ends whichever step is running at once, so the queue
 * lock is never held past them, and `invoke` is never started once the send was stopped or
 * ran out of time: a forgotten scan never reaches the server, however late its token comes.
 */
export async function stoppableSend<P, R>(
  signal: StopSignal,
  since: number,
  timeoutMs: number,
  prepare: () => Promise<P>,
  invoke: (prepared: P) => Promise<R>,
): Promise<R> {
  if (signal.stoppedSince(since)) throw new Error(SCANNER_STOPPED);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(new Error(SCANNER_SEND_TIMEOUT)); }, timeoutMs);
  });
  deadline.catch(() => undefined);
  try {
    const prepared = await signal.race(Promise.race([prepare(), deadline]), since);
    // Checked again right before the call: nothing is sent after a stop or the limit.
    if (signal.stoppedSince(since)) throw new Error(SCANNER_STOPPED);
    if (expired) throw new Error(SCANNER_SEND_TIMEOUT);
    return await signal.race(Promise.race([invoke(prepared), deadline]), since);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type ChangeChannel = {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: () => void): void;
};

/**
 * Queue-change fan-out: `emit` tells this page's listeners and, through `channel` (a
 * BroadcastChannel in the browser), every other tab of this origin, whose listeners then
 * re-read the shared IndexedDB queue. A message from another tab is told to this page's
 * listeners only, never sent on (no echo between tabs).
 */
export function createChangeHub(channel: ChangeChannel | null) {
  const listeners = new Set<() => void>();
  const tell = () => listeners.forEach((listener) => { try { listener(); } catch { /* a listener's own problem */ } });
  channel?.addEventListener('message', tell);
  return {
    emit() {
      tell();
      try { channel?.postMessage('changed'); } catch { /* a closed channel: this page is told anyway */ }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}


/**
 * EH-2: entries held only in this page's memory (a browser without IndexedDB, `durable: false`)
 * are lost by any reload. While there are any, the hold keeps a shell busy mark
 * (`page-only-scan`), so no automatic reload (deploy version skew, a new build, crash recovery)
 * takes them; the person can still reload by hand. `check` runs after every queue change.
 */
export function createPageOnlyHold(input: { store: ScannerStore & { durable?: boolean }; mark: (reason: string) => () => void }) {
  let release: (() => void) | null = null;
  let chain: Promise<void> = Promise.resolve();
  const check = (): Promise<void> => (chain = chain.then(async () => {
    if (input.store.durable !== false) return;
    let waiting: number;
    try {
      waiting = (await input.store.all()).length;
    } catch {
      return;
    }
    if (waiting > 0 && !release) release = input.mark('page-only-scan');
    else if (waiting === 0 && release) {
      release();
      release = null;
    }
  }));
  return { check, held: () => release !== null };
}
