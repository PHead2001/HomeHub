'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
// Auth only (`firebase-app`), never `@/lib/firebase`: HouseholdManager uses this hook for
// signed-out visitors too, who must never download Firestore or App Check (H03).
import { auth } from '@/lib/firebase-app';
import { householdServerTimeAction } from '@/app/household/actions';

/** How often the time moves on while something on the page depends on it. */
const TICK_MS = 15_000;

/**
 * The current time by the server's clock (HO-8: invite expiry neither trusts the
 * device clock nor freezes at the first render). While `enabled`, the offset is
 * learned once from `householdServerTimeAction`; until it answers, or if it
 * fails, the device clock is used. The time moves on every 15 seconds while
 * `liveKeyAt(now)` is not empty (something is still live at the current time),
 * and at once when that key changes, so a newly created invite is measured against
 * a fresh time; once nothing is live the clock stops.
 */
export function useServerNow(enabled: boolean, liveKeyAt: (now: Date) => string): Date {
  return useServerClock(enabled, liveKeyAt).now;
}

/**
 * `useServerNow` with `settled`: true once the server's clock was learned, or once asking
 * for it failed (the device clock is then all there is). A decision that must not trust a
 * wrong device clock, such as ending a guest pass on screen (HO-14), waits for it.
 */
export function useServerClock(enabled: boolean, liveKeyAt: (now: Date) => string): { now: Date; settled: boolean; offsetMs: number } {
  const [offsetMs, setOffsetMs] = useState(0);
  const [settled, setSettled] = useState(false);
  const [tick, setTick] = useState(() => Date.now());
  const learned = useRef(false);

  useEffect(() => {
    if (!enabled || learned.current) return;
    let cancelled = false;
    void (async () => {
      const user = auth.currentUser;
      if (!user) {
        setSettled(true);
        return;
      }
      try {
        const idToken = await user.getIdToken();
        const sentAt = Date.now();
        const result = await householdServerTimeAction({ idToken });
        if (cancelled) return;
        const serverMs = result.ok ? new Date(result.data.serverNow).getTime() : NaN;
        if (!Number.isNaN(serverMs)) {
          learned.current = true;
          // The server read its clock about halfway through the round trip.
          setOffsetMs(serverMs - (sentAt + Date.now()) / 2);
        }
        setSettled(true);
      } catch {
        // The device clock stays in use; the server still enforces expiry.
        if (!cancelled) setSettled(true);
      }
    })();
    return () => { cancelled = true; };
  }, [enabled]);

  const now = useMemo(() => new Date(tick + offsetMs), [tick, offsetMs]);
  const liveKey = enabled ? liveKeyAt(now) : '';

  useEffect(() => {
    if (!enabled || !liveKey) return;
    const now = () => setTick(Date.now());
    const kick = window.setTimeout(now, 0);
    const timer = window.setInterval(now, TICK_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') now(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(kick);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, liveKey]);

  return { now, settled, offsetMs };
}
