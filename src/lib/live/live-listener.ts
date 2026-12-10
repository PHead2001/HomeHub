/**
 * The one live-listener recovery policy (EH-9, OD-7; first built for the dashboard as HP-5).
 * Firestore ends an `onSnapshot` listener on its first error. This wrapper tells two kinds
 * of failure apart and handles them differently:
 *
 * - **Temporary failures** (unavailable, network, deadline, internal, anything that is not an
 *   authorization failure): subscribe again with bounded exponential backoff (1 s, 2 s, 4 s …
 *   capped at 60 s, each ±20% jitter so many tablets do not retry in step), and at once when
 *   the browser comes back `online` or the page becomes visible again. A server-confirmed
 *   answer resets the schedule.
 * - **Authorization failures** (`permission-denied`, `unauthenticated`): usually access really
 *   changed, but a token refresh can race the read, so they are retried at most
 *   `PERMISSION_RETRIES` times on the same backoff. After that the listener reports
 *   `unauthorized` and stops. It never retries blindly: without a `revalidate` check it stays
 *   stopped until its owner recreates it (a household, member or permission change); with one
 *   (a wall tablet asks the server whether its session is still valid, see
 *   `sharedRevalidation`), it subscribes again only after the check confirms the session, and
 *   each confirmed-but-still-refused round waits longer (`revalidationDelay`: 1 min doubling to
 *   30 min), so an invalidated device can never send a stream of failing requests.
 *
 * Framework-free (the subscribe function and the revalidation are injected), so the schedule
 * is unit tested with fake timers. Every module's live reads go through it (dashboard, Chores,
 * Calendar, Maintenance, Pets, the wall tablet's `tabletListener`).
 */

export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 60_000;
/** Authorization-failure retries before the listener settles on `unauthorized`. */
export const PERMISSION_RETRIES = 2;
/** First wait before a revalidated listener subscribes again; doubles per refused round. */
export const REVALIDATION_BASE_MS = 60_000;
/** Longest wait between revalidated rounds. */
export const REVALIDATION_CAP_MS = 30 * 60_000;

export type ListenerStatus =
  | { kind: 'live' }
  /** The last attempt failed; another is scheduled (`attempt` counts failures in a row). */
  | { kind: 'retrying'; attempt: number; delayMs: number; error: unknown }
  | { kind: 'unauthorized'; error: unknown };

export type ResilientHandle = {
  /** Unsubscribes and cancels any pending retry. Idempotent. */
  stop: () => void;
  /** Subscribes again now when a temporary-failure retry is pending (a Retry button); otherwise a no-op. */
  retryNow: () => void;
};

/**
 * Asks whether the session behind a refused listener is still valid. `true`: still valid
 * (or the refusal was momentary), the listener may subscribe again later; `false`: access
 * ended (the caller ends the session itself), the listener stays stopped. A rejection means
 * the answer is unknown (unreachable): the listener asks again on the next round.
 */
export type Revalidate = () => Promise<boolean>;

type Target = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
export type ResilientEnvironment = {
  /** Receives `online`. */
  window?: Target;
  /** Receives `visibilitychange`; `visibilityState` is read on each event. */
  document?: Target & { visibilityState?: string };
  random?: () => number;
};

const browserEnvironment = (): ResilientEnvironment => ({
  window: typeof window === 'undefined' ? undefined : window,
  document: typeof document === 'undefined' ? undefined : document,
});

const jitter = (base: number, cap: number, random: () => number) => Math.min(cap, Math.round(base * (0.8 + 0.4 * random())));

/** Delay before retry number `attempt` (1-based): 1 s, 2 s, 4 s … 60 s, ±20% jitter, never above the cap. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  return jitter(Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1)), BACKOFF_CAP_MS, random);
}

/** Delay before revalidated round number `round` (1-based): 1 min, 2 min, 4 min … 30 min, ±20% jitter. */
export function revalidationDelay(round: number, random: () => number = Math.random): number {
  return jitter(Math.min(REVALIDATION_CAP_MS, REVALIDATION_BASE_MS * 2 ** Math.max(0, round - 1)), REVALIDATION_CAP_MS, random);
}

const errorCode = (error: unknown): string => {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code.replace(/^firestore\//, '') : '';
};

/** An authorization failure (access refused or no valid sign-in): never retried blindly. */
export const isAuthorizationFailure = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === 'permission-denied' || code === 'unauthenticated';
};

/**
 * One revalidation shared by every listener that asks (a wall tablet has about thirty): calls
 * that arrive while a check runs share it, and a settled answer is reused for `reuseMs`, so
 * a burst of refusals makes one server request.
 */
export function sharedRevalidation(check: Revalidate, reuseMs = 30_000, clock: () => number = Date.now): Revalidate {
  let pending: Promise<boolean> | null = null;
  let settled: { at: number; result: Promise<boolean> } | null = null;
  return () => {
    if (pending) return pending;
    if (settled && clock() - settled.at < reuseMs) return settled.result;
    const run = check();
    pending = run;
    const finish = () => {
      if (pending === run) pending = null;
      settled = { at: clock(), result: run };
    };
    run.then(finish, finish);
    return run;
  };
}

export function resilientListener<T>(
  subscribe: (next: (value: T) => void, error: (error: unknown) => void) => () => void,
  handlers: {
    next: (value: T) => void;
    status?: (status: ListenerStatus) => void;
    /**
     * Whether an answer is confirmed by the server (Firestore: `!snapshot.metadata.fromCache`).
     * Only a confirmed answer resets the retry schedule and the authorization-failure count, so
     * a cached snapshot delivered before each denial cannot keep a refused query retrying at
     * the minimum delay forever. Default: every answer is confirmed.
     */
    confirmed?: (value: T) => boolean;
    /**
     * After settling on `unauthorized`: ask whether the session is still valid and subscribe
     * again only when it is, after `revalidationDelay` (a wall tablet never restarts by
     * itself, so a refusal that outlasts the retries, such as a long token refresh, must not
     * leave a view stale for good; a removed tablet is ended by its own revocation flow).
     * Default: none, the listener stays stopped until recreated (personal listeners are
     * recreated by a context change).
     */
    revalidate?: Revalidate;
  },
  environment: ResilientEnvironment = browserEnvironment(),
): ResilientHandle {
  const random = environment.random ?? Math.random;
  let generation = 0;
  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let denials = 0;
  let rounds = 0;
  let pending = false;
  let stopped = false;
  let live = false;

  const detach = () => {
    const stop = unsubscribe;
    unsubscribe = null;
    stop?.();
  };

  const start = () => {
    if (stopped) return;
    clearTimeout(timer);
    pending = false;
    detach();
    const mine = ++generation;
    const onNext = (value: T) => {
      if (stopped || mine !== generation) return;
      if (handlers.confirmed?.(value) ?? true) {
        failures = 0;
        denials = 0;
        rounds = 0;
      }
      if (!live) {
        live = true;
        handlers.status?.({ kind: 'live' });
      }
      handlers.next(value);
    };
    const onError = (error: unknown) => {
      if (stopped || mine !== generation) return;
      generation += 1; // later events from this subscription are ignored
      live = false;
      detach();
      if (isAuthorizationFailure(error)) {
        denials += 1;
        if (denials > PERMISSION_RETRIES) {
          handlers.status?.({ kind: 'unauthorized', error });
          if (handlers.revalidate) revalidateThenResume();
          return;
        }
      }
      failures += 1;
      const delayMs = backoffDelay(failures, random);
      pending = true;
      timer = setTimeout(start, delayMs);
      handlers.status?.({ kind: 'retrying', attempt: failures, delayMs, error });
    };
    const stop = subscribe(onNext, onError);
    // An error delivered synchronously already moved on; drop this subscription.
    if (mine === generation && !stopped) unsubscribe = stop;
    else stop();
  };

  // Settled on unauthorized: one shared check; only a confirmed session subscribes again, and
  // only after a delay that grows with every refused round. `online` and visible never cut it short.
  const revalidateThenResume = () => {
    const settledAt = generation;
    const resume = () => {
      if (stopped || generation !== settledAt) return;
      rounds += 1;
      denials = 0;
      failures = 0;
      timer = setTimeout(start, revalidationDelay(rounds, random));
    };
    handlers.revalidate!().then((valid) => {
      if (valid) resume();
    }, resume);
  };

  const retryNow = () => {
    if (pending && !stopped) start();
  };
  const onVisibility = () => {
    if (environment.document?.visibilityState !== 'hidden') retryNow();
  };

  environment.window?.addEventListener('online', retryNow);
  environment.document?.addEventListener('visibilitychange', onVisibility);
  start();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      detach();
      environment.window?.removeEventListener('online', retryNow);
      environment.document?.removeEventListener('visibilitychange', onVisibility);
    },
    retryNow,
  };
}
