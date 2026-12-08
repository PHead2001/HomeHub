/**
 * Deploy version skew (EH-2). After a deploy, a page loaded before it still calls server
 * actions by the ids of its own build; the new server does not know them and answers
 * `409` with `x-nextjs-action-not-found: 1` ("Failed to find Server Action ... This request
 * might be from an older or newer deployment"). Next.js looks the action id up before it
 * decodes or runs anything, so such a request never applied anything: resending it (the same
 * opId) after a reload is safe. Next's client turns that answer into an `UnrecognizedActionError`
 * (`next/navigation`'s `unstable_isUnrecognizedActionError`), which every caller sees as a
 * rejected action.
 *
 * Every server operation of this page fails the same way until it reloads, so:
 * - the offline queues (tablet and personal scanner) classify the error as `skew`: the entry is
 *   kept exactly as it was before the send (never dropped, never counted as an answered
 *   failure, no backoff) and nothing more is sent from this page;
 * - the page is reloaded as soon as that is safe (`decideSkewReload`), at most once per
 *   `SKEW_RELOAD_MIN_GAP_MS` (a timestamp in localStorage, kept across reloads), so a deploy
 *   that is still rolling out can never cause a reload loop.
 *
 * Framework-free (unit tested in tests/unit/version-skew.test.ts); the browser wiring is
 * `src/components/shell/skew-recovery.ts`.
 */

/** Next's response header on an action id this server does not know. */
export const ACTION_NOT_FOUND_HEADER = 'x-nextjs-action-not-found';
/** The request header Next sends with every server action call. */
export const NEXT_ACTION_HEADER = 'next-action';

/** localStorage: when this browser last reloaded for version skew (epoch ms). */
export const SKEW_RELOAD_KEY = 'homehub.shell.skew-reload-at';
/** At most one skew reload per this long (any tab of this browser). */
export const SKEW_RELOAD_MIN_GAP_MS = 10 * 60 * 1000;

const UNRECOGNIZED_ACTION_MESSAGE = /Server Action "[^"]*" was not found on the server/;

/**
 * Whether an error is Next's "this server does not know that action" (version skew). Checked by
 * name and message, which Next sets as string literals (16.4: `UnrecognizedActionError`, thrown
 * by the client on the `x-nextjs-action-not-found` header), so it survives minification and
 * needs no import of Next's client code.
 */
export function isVersionSkewError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (name === 'UnrecognizedActionError') return true;
  return typeof message === 'string' && UNRECOGNIZED_ACTION_MESSAGE.test(message);
}

/** Whether a server action response is the version-skew answer (409 plus Next's header). */
export function isVersionSkewResponse(response: { status: number; headers: { get(name: string): string | null } }): boolean {
  return response.status === 409 && response.headers.get(ACTION_NOT_FOUND_HEADER) === '1';
}

/** Whether a fetch is a server action call (Next sends the `Next-Action` header). */
export function isServerActionRequest(init: { method?: string; headers?: unknown } | undefined): boolean {
  if (!init || (init.method ?? 'GET').toUpperCase() !== 'POST') return false;
  const headers = init.headers;
  if (!headers) return false;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(NEXT_ACTION_HEADER) !== null;
  if (Array.isArray(headers)) return headers.some((pair) => Array.isArray(pair) && String(pair[0]).toLowerCase() === NEXT_ACTION_HEADER);
  return Object.keys(headers as Record<string, unknown>).some((key) => key.toLowerCase() === NEXT_ACTION_HEADER);
}

// ---------------------------------------------------------------------------
// The page-wide signal
// ---------------------------------------------------------------------------

type Listener = () => void;
let detectedAt: number | null = null;
const listeners = new Set<Listener>();

/** Records that this page's build no longer matches the server's (idempotent; listeners told once). */
export function reportVersionSkew(now: number = Date.now()): void {
  if (detectedAt !== null) return;
  detectedAt = now;
  [...listeners].forEach((listener) => {
    try {
      listener();
    } catch {
      // A listener's own problem.
    }
  });
}

/** Whether this page has seen version skew (it lasts until the page reloads). */
export function versionSkewDetected(): boolean {
  return detectedAt !== null;
}

/** Calls `listener` once skew is reported (at once when it already was). Returns the unsubscribe. */
export function onVersionSkew(listener: Listener): () => void {
  listeners.add(listener);
  if (detectedAt !== null) listener();
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Classifies a rejected server action call: `true` (and the page is told) when it is version
 * skew. For callers that catch errors themselves.
 */
export function noteIfVersionSkew(error: unknown): boolean {
  if (!isVersionSkewError(error)) return false;
  reportVersionSkew();
  return true;
}

/** Test helper: forgets the page's skew state and listeners. */
export function resetVersionSkewForTests(): void {
  detectedAt = null;
  listeners.clear();
}

// ---------------------------------------------------------------------------
// Detection for every caller
// ---------------------------------------------------------------------------

type FetchTarget = { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
const observedTargets = new WeakSet<object>();

/**
 * Watches this page's server action calls for the version-skew answer, so skew is noticed
 * whichever caller met it (a heartbeat, a chore tick on a phone, a queue sync), even one that
 * swallows the error. Wraps `target.fetch` once: the request and the response pass through
 * untouched (the body is never read); only a `Next-Action` POST answered 409 with
 * `x-nextjs-action-not-found: 1` calls `reportVersionSkew`. Idempotent per target.
 */
export function installVersionSkewDetector(target: FetchTarget | undefined = typeof window === 'undefined' ? undefined : window): void {
  if (!target || typeof target.fetch !== 'function' || observedTargets.has(target)) return;
  observedTargets.add(target);
  const original = target.fetch;
  target.fetch = function observedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const pending = original.call(target, input, init);
    try {
      if (isServerActionRequest(init)) {
        pending.then((response) => { if (isVersionSkewResponse(response)) reportVersionSkew(); }, () => undefined);
      }
    } catch {
      // Observation never affects the call.
    }
    return pending;
  };
}

// ---------------------------------------------------------------------------
// The reload decision
// ---------------------------------------------------------------------------

export type SkewReloadDecision = 'reload' | 'wait' | 'none';

/** Reads the stored last skew reload time; anything malformed is none. */
export function parseSkewReloadAt(value: string | null | undefined): number | null {
  if (!value || !/^\d{1,16}$/.test(value)) return null;
  const at = Number(value);
  return Number.isSafeInteger(at) ? at : null;
}

/** Milliseconds until the guard allows another skew reload (0: allowed now). */
export function skewReloadWaitMs(lastReloadAt: number | null, now: number, minGapMs = SKEW_RELOAD_MIN_GAP_MS): number {
  if (lastReloadAt === null) return 0;
  // A stored time in the future beyond one gap is a clock that went back: it no longer counts.
  if (lastReloadAt > now + minGapMs) return 0;
  return Math.max(0, lastReloadAt + minGapMs - now);
}

/**
 * Whether to reload now for version skew.
 * - `none`: no skew seen, or a skew reload already happened in the last
 *   `SKEW_RELOAD_MIN_GAP_MS` (the guard: never a loop; the page then offers a manual Reload),
 *   or the crash guard counted repeated crashes in this tab.
 * - `wait`: not safe yet: something is busy (a save, an Undo, unsaved input), the person is
 *   typing or a dialog is open (`editing`), a tablet is not resting, or the browser is offline.
 * - `reload`: otherwise.
 *
 * `abandoned` (wall tablets only): nobody has touched the tablet for its idle-return interval.
 * A wall tablet must not stay cut off for long, and under skew nothing on it can be saved
 * anyway, so an abandoned tablet reloads even with a draft left in a field, a form left with
 * unsaved input, an Undo toast or a panel left open; only `hardBusy` (a save in flight, work
 * held only in memory) and being offline still hold it.
 */
export function decideSkewReload(input: {
  skew: boolean;
  lastReloadAt: number | null;
  now: number;
  busy: boolean;
  editing: boolean;
  resting: boolean;
  online: boolean;
  recentCrashes: number;
  crashLimit?: number;
  minGapMs?: number;
  abandoned?: boolean;
  hardBusy?: boolean;
}): SkewReloadDecision {
  const { skew, lastReloadAt, now, busy, editing, resting, online, recentCrashes, crashLimit = 2, minGapMs = SKEW_RELOAD_MIN_GAP_MS } = input;
  if (!skew) return 'none';
  if (skewReloadWaitMs(lastReloadAt, now, minGapMs) > 0) return 'none';
  if (recentCrashes >= crashLimit) return 'none';
  if (!online) return 'wait';
  if (input.abandoned) return input.hardBusy ? 'wait' : 'reload';
  if (busy || editing || !resting) return 'wait';
  return 'reload';
}

/** Busy reasons an abandoned wall tablet's skew reload overrides (nothing on it can be saved under skew). */
export const SOFT_BUSY_REASONS: ReadonlySet<string> = new Set(['unsaved-input', 'undo']);

/** A wall tablet nobody has touched for its idle-return interval (`idle.homeAfterSec`). */
export const tabletAbandoned = (lastInputAt: number, now: number, idleAfterMs: number): boolean => now - lastInputAt >= idleAfterMs;
