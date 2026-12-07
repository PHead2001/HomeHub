'use client';

import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react';

/**
 * Whether the page itself is showing its sign-in call to action (SL3-2). A signed-out
 * visitor on a deep link gets one Sign in: the page's prompt registers here while it
 * is shown, and the header then leaves out its own Login button. Module state, shared
 * by every component on the page.
 */
let shown = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** True while any page sign-in call to action is mounted. */
export function usePageSignInShown(): boolean {
  return useSyncExternalStore(subscribe, () => shown > 0, () => false);
}

// Before paint, so the header's Login never flashes next to the page's Sign in.
const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** Marks the calling component's sign-in button as the page's one sign-in, while it is mounted. */
export function useOwnsPageSignIn(): void {
  useBeforePaint(() => {
    shown += 1;
    notify();
    return () => {
      shown -= 1;
      notify();
    };
  }, []);
}
