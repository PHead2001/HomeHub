/**
 * When the first screen of a page load is ready (PF-4): the dashboard once its data has
 * loaded, any other first page once the window has loaded. Work that must never compete with
 * startup (route prefetching) waits for it.
 */
let ready = false;
const waiting = new Set<() => void>();

export function markFirstScreenReady(): void {
  if (ready) return;
  ready = true;
  waiting.forEach((run) => run());
  waiting.clear();
}

export function isFirstScreenReady(): boolean {
  return ready;
}

/** Runs `run` once the first screen is ready (at once if it already is); returns a cancel. */
export function whenFirstScreenReady(run: () => void): () => void {
  if (ready) {
    run();
    return () => undefined;
  }
  waiting.add(run);
  return () => { waiting.delete(run); };
}
