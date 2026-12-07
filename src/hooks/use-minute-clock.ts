'use client';

import { useEffect, useState } from 'react';

/**
 * The current time, re-read on each minute boundary and whenever the page is shown again
 * (a screen waking, a page restored from the back/forward cache). Every clock that shows
 * minutes uses this one hook, so two clocks on one screen always turn over together
 * (HP3-1: the tablet's top bar and the dashboard subtitle once ran on different timers).
 */
export function useMinuteClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let id = 0;
    const schedule = () => {
      window.clearTimeout(id);
      const current = new Date();
      setNow(current);
      // A little past the boundary so the new minute has started on every clock.
      id = window.setTimeout(schedule, 60_000 - (current.getTime() % 60_000) + 50);
    };
    const onVisible = () => {
      if (document.visibilityState !== 'hidden') schedule();
    };
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', schedule);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', schedule);
    };
  }, []);
  return now;
}
