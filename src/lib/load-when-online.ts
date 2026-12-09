/**
 * A deferred piece's code, loaded once the page is idle. If the connection drops before then
 * (a ChunkLoadError), the piece waits for the connection and loads then, instead of failing
 * the render and taking the whole page down with it (CI on PR 362: offline right after load).
 */
export function loadWhenOnline<T>(load: () => Promise<T>, events: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): Promise<T> {
  return load().catch(() => new Promise<T>((resolve) => {
    const retry = () => {
      events.removeEventListener('online', retry);
      resolve(loadWhenOnline(load, events));
    };
    events.addEventListener('online', retry);
  }));
}
