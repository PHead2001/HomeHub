'use client';

import { useSyncExternalStore } from 'react';

/**
 * Phone widths (below Tailwind's `sm`, 640 px). Keyed on width, not on touch: the wall
 * tablet (1263 px) is touch too and keeps the wide layouts. The server render and the
 * first client render assume a wide screen.
 */
export const PHONE_LAYOUT_QUERY = '(max-width: 639.98px)';

const subscribe = (onChange: () => void) => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const list = window.matchMedia(PHONE_LAYOUT_QUERY);
  list.addEventListener('change', onChange);
  return () => list.removeEventListener('change', onChange);
};

const snapshot = () => (typeof window === 'undefined' || typeof window.matchMedia !== 'function' ? false : window.matchMedia(PHONE_LAYOUT_QUERY).matches);

/** True on a phone-width screen. */
export function usePhoneLayout(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
