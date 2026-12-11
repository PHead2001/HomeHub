'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { markFirstScreenReady, whenFirstScreenReady } from '@/lib/shell/first-screen';
import { startIdlePrefetch, type IdleDeadlineLike } from '@/lib/shell/idle-prefetch';

type IdleWindow = Window & {
  requestIdleCallback?: (run: (deadline: IdleDeadlineLike) => void, options?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

// The first screen counts as ready after this long even if it never says so (a dashboard
// that failed to load, or left before it loaded), so prefetching still happens.
const READY_FALLBACK_MS = 15_000;
const INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchmove'] as const;

/**
 * PF-4: the routes a member is likely to open next (the header's modules), prefetched once
 * the first screen is ready, one per idle moment, pausing while they tap, type or scroll.
 * The links themselves don't prefetch (`prefetch={false}`), so nothing competes with the
 * dashboard while it loads. Later first visits still find their code already downloaded.
 */
export function IdleRoutePrefetch({ hrefs }: { hrefs: readonly string[] }) {
  const router = useRouter();
  const key = hrefs.join('|');

  // A first page other than the dashboard is ready once the window has loaded.
  useEffect(() => {
    const fallback = window.setTimeout(markFirstScreenReady, READY_FALLBACK_MS);
    const loaded = () => { if (window.location.pathname !== '/') markFirstScreenReady(); };
    if (document.readyState === 'complete') loaded();
    else window.addEventListener('load', loaded, { once: true });
    return () => {
      window.clearTimeout(fallback);
      window.removeEventListener('load', loaded);
    };
  }, []);

  useEffect(() => {
    if (!key) return;
    const win = window as IdleWindow;
    let run: ReturnType<typeof startIdlePrefetch> | null = null;
    const onInput = () => run?.input();
    const stopWaiting = whenFirstScreenReady(() => {
      run = startIdlePrefetch(key.split('|'), {
        prefetch: (href) => router.prefetch(href),
        requestIdle: (next) => {
          if (win.requestIdleCallback) {
            const id = win.requestIdleCallback(next, { timeout: 10_000 });
            return () => win.cancelIdleCallback?.(id);
          }
          const id = window.setTimeout(() => next({ didTimeout: true, timeRemaining: () => 0 }), 200);
          return () => window.clearTimeout(id);
        },
        later: (next, ms) => {
          const id = window.setTimeout(next, ms);
          return () => window.clearTimeout(id);
        },
        now: () => performance.now(),
      });
    });
    for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, { capture: true, passive: true });
    return () => {
      stopWaiting();
      run?.stop();
      for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, { capture: true });
    };
  }, [key, router]);

  return null;
}
