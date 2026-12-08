/**
 * One server call that must never apply twice (SH3-4: a phone's confirmed merge through the
 * server's add). Every send uses the same `opId`: the server's op ledger answers a resent opId
 * from its record, so an add that was applied before its answer was lost is never applied again.
 * Pure; unit tested in tests/unit/product-matching.test.ts.
 */

import { itemNameKey } from './items';

/** Waits between sends that got no answer: at once, then slower, then every minute. */
export const RESEND_DELAYS_MS = [0, 2_000, 5_000, 15_000, 30_000, 60_000] as const;

/**
 * The outcome is not known: a send went unanswered and the sending stopped before a definite
 * answer (the page stopped holding the opId, or the server refused a resend). The write may have
 * been applied, so the caller keeps the opId (`opId`) and never says "not saved".
 */
export class UnresolvedSendError extends Error {
  constructor(readonly opId: string, options?: { cause?: unknown }) {
    super('No answer from HomeHub. It may have been saved: check the list before adding it again.', options);
    this.name = 'UnresolvedSendError';
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Sends with one opId until there is a definite answer. A send that throws (no answer) is resent
 * with the same opId after `delays` (the last one repeats) for as long as `keepGoing()` says the
 * caller still holds the opId. An answer before any send was lost is always definite. After a lost
 * send only answers `isDefinite` accepts count (a refusal of the resend says nothing about the
 * lost send); any other answer, or `keepGoing()` turning false, rejects with
 * `UnresolvedSendError`.
 */
export async function sendUntilAnswered<T>(
  send: (opId: string) => Promise<T>,
  opId: string,
  options: {
    isDefinite?: (answer: T) => boolean;
    keepGoing?: () => boolean;
    delays?: readonly number[];
    wait?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const { isDefinite = () => true, keepGoing = () => true, delays = RESEND_DELAYS_MS, wait = pause } = options;
  let lost = false;
  let lastError: unknown = null;
  for (let attempt = 0; ; attempt += 1) {
    let answered = false;
    let answer: T | undefined;
    try {
      answer = await send(opId);
      answered = true;
    } catch (caught) {
      lost = true;
      lastError = caught;
    }
    if (answered) {
      if (!lost || isDefinite(answer as T)) return answer as T;
      throw new UnresolvedSendError(opId, { cause: answer });
    }
    if (!keepGoing()) throw new UnresolvedSendError(opId, { cause: lastError });
    await wait(delays[Math.min(attempt, delays.length - 1)] ?? 0);
    if (!keepGoing()) throw new UnresolvedSendError(opId, { cause: lastError });
  }
}

/**
 * The opIds of sends whose outcome is not known yet, by what was sent (`key`, which starts with
 * the household id, as `unresolvedMergeKey` builds it). A later send of the same thing reuses the held opId, so a retry
 * after an unknown outcome is answered from the server's ledger instead of applied again; a
 * definite answer releases it (`settle`), so the next send of the same thing is new.
 */
export function createUnresolvedOps() {
  const held = new Map<string, string>();
  return {
    opIdFor(key: string, fresh: () => string): string {
      const known = held.get(key);
      if (known) return known;
      const opId = fresh();
      held.set(key, opId);
      return opId;
    },
    holds: (key: string, opId: string) => held.get(key) === opId,
    settle(key: string, opId: string) {
      if (held.get(key) === opId) held.delete(key);
    },
    /** Drops a household's held opIds (all of them for null), when this device stops showing it. */
    forget(householdId: string | null) {
      for (const key of [...held.keys()]) if (householdId === null || key.startsWith(`${encodeURIComponent(householdId)}|`)) held.delete(key);
    },
    get size() { return held.size; },
  };
}

/** What a confirmed merge sends (SH3-4): the household, list, item and entry, each part encoded. */
export function unresolvedMergeKey(householdId: string, listId: string, targetId: string, entry: { name: string; quantity: number; size?: number; sizeUnit?: string }): string {
  return [householdId, listId, targetId, itemNameKey(entry.name), String(entry.quantity), entry.size ?? '', entry.sizeUnit ?? ''].map((part) => encodeURIComponent(String(part))).join('|');
}

/** The answer if it comes within `ms`, else `null` (the call goes on; its promise still settles). */
export function answerWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
