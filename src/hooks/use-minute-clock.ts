'use client';

import { useEffect, useState } from 'react';

// One timer for every clock on the page (EH-8): it fires a little past each minute boundary,
// so the new minute has started on every clock, and when the page is shown again.
const subscribers = new Set<(now: Date) => void>();
let timer = 0;

function publish() {
  window.clearTimeout(timer);
  const current = new Date();
  subscribers.forEach((set) => set(current));
  timer = window.setTimeout(publish, 60_000 - (current.getTime() % 60_000) + 50);
}

function onVisible() {
  if (document.visibilityState !== 'hidden') publish();
}

function subscribe(set: (now: Date) => void): () => void {
  subscribers.add(set);
  if (subscribers.size === 1) {
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', publish);
    publish();
  } else {
    set(new Date());
  }
  return () => {
    subscribers.delete(set);
    if (subscribers.size > 0) return;
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pageshow', publish);
  };
}

/**
 * The current time, re-read on each minute boundary and whenever the page is shown again
 * (a screen waking, a page restored from the back/forward cache). Every clock that shows
 * minutes uses this one hook, so two clocks on one screen always turn over together
 * (HP3-1: the tablet's top bar and the dashboard subtitle once ran on different timers).
 * Call it in the component that shows the time, not above it: a turnover re-renders only
 * its callers (EH-8).
 */
export function useMinuteClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => subscribe(setNow), []);
  return now;
}
