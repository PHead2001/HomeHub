/**
 * A deferred piece's code, loaded once the page is idle. If the connection drops before then
 * (a ChunkLoadError), the piece waits for the connection and loads then, instead of failing
 * the render and taking the whole page down with it (CI on PR 362: offline right after load).
 *
 * The connection may already be back when the failed load rejects (its request was still
 * timing out when the `online` event fired; Codex review of PR 362): then a later event may
 * never come, so it also retries on a timer while the browser reports itself online, at
 * `LOAD_RETRY_FIRST_MS` and doubling up to `LOAD_RETRY_MAX_MS`, whichever comes first.
 */
export const LOAD_RETRY_FIRST_MS = 2_000;
export const LOAD_RETRY_MAX_MS = 60_000;

export type LoadRetryEnvironment = {
  events: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  /** Whether the browser reports a connection now (`navigator.onLine`). */
  online: () => boolean;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
};

const browserEnvironment = (): LoadRetryEnvironment => ({
  events: window,
  online: () => typeof navigator === 'undefined' || navigator.onLine !== false,
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
});

export function loadWhenOnline<T>(load: () => Promise<T>, environment: LoadRetryEnvironment = browserEnvironment(), delayMs = LOAD_RETRY_FIRST_MS): Promise<T> {
  return load().catch(() => new Promise<T>((resolve) => {
    let timer: unknown = null;
    const retry = () => {
      environment.events.removeEventListener('online', retry);
      if (timer !== null) environment.clearTimer(timer);
      timer = null;
      resolve(loadWhenOnline(load, environment, Math.min(delayMs * 2, LOAD_RETRY_MAX_MS)));
    };
    environment.events.addEventListener('online', retry);
    // Already online (the event came before this listener): a bounded retry, not only a future event.
    if (environment.online()) timer = environment.setTimer(retry, delayMs);
  }));
}
