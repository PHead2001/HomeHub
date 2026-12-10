/**
 * Prefetches routes one at a time in idle moments (PF-4), never while someone is using the
 * page: an idle callback that comes within QUIET_MS of a tap, a key or a scroll, or with too
 * little idle time left, waits QUIET_MS and asks again. Pure scheduling with injected
 * browser hooks, so it is unit tested.
 */
export const QUIET_MS = 1000;
/** An idle callback with less time than this left does no prefetch in it. */
export const MIN_IDLE_MS = 8;

export type IdleDeadlineLike = { didTimeout: boolean; timeRemaining(): number };

export type IdlePrefetchDeps = {
  prefetch: (href: string) => void;
  requestIdle: (run: (deadline: IdleDeadlineLike) => void) => () => void;
  later: (run: () => void, ms: number) => () => void;
  now: () => number;
};

export function startIdlePrefetch(hrefs: readonly string[], deps: IdlePrefetchDeps): { input: () => void; stop: () => void } {
  const queue = [...new Set(hrefs)];
  let lastInput = Number.NEGATIVE_INFINITY;
  let cancel: () => void = () => undefined;
  let stopped = false;
  const schedule = () => {
    if (stopped || queue.length === 0) return;
    cancel = deps.requestIdle((deadline) => {
      if (stopped) return;
      const busy = deps.now() - lastInput < QUIET_MS || (!deadline.didTimeout && deadline.timeRemaining() < MIN_IDLE_MS);
      if (busy) {
        cancel = deps.later(schedule, QUIET_MS);
        return;
      }
      deps.prefetch(queue.shift()!);
      schedule();
    });
  };
  schedule();
  return {
    input: () => { lastInput = deps.now(); },
    stop: () => { stopped = true; cancel(); },
  };
}
