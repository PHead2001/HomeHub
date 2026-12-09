'use client';

/**
 * Shell pieces that wait until the page has loaded and the browser is idle, so
 * first paint never waits for them:
 * - `PushNotificationManager` (the service worker registration, for every visitor;
 *   no Firebase) and `UpdateWatcher` (periodic worker update checks and the
 *   "HomeHub updated" toast, SL-2; no Firebase);
 * - `PushForegroundListener` (Firebase Messaging and foreground push toasts) only
 *   once a member is signed in: it imports `@/lib/firebase`, which would otherwise
 *   download Firestore and start App Check for signed-out visitors;
 * - `AssignmentNoticeOutbox` (chore notices waiting from an earlier page, HH-06) once a
 *   member is signed in, for the same reason;
 * - `ScannerOutbox` (scanner writes waiting on this device, EH-23) once a member is signed in;
 * - the toast viewport (`Toaster`). Toasts raised earlier are kept in the toast
 *   store and appear as soon as it mounts.
 */
import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useAuth } from '@/hooks/use-auth';
import { loadWhenOnline } from '@/lib/load-when-online';

const PushNotificationManager = dynamic(() => loadWhenOnline(() => import('./PushNotificationManager')).then((mod) => mod.PushNotificationManager), { ssr: false });
const UpdateWatcher = dynamic(() => loadWhenOnline(() => import('./shell/update-watcher')).then((mod) => mod.UpdateWatcher), { ssr: false });
// SL-24: "HomeHub updated" once after a new build, for signed-in people.
const UpdatedMoment = dynamic(() => loadWhenOnline(() => import('./shell/updated-moment')).then((mod) => mod.UpdatedMoment), { ssr: false });
const PushForegroundListener = dynamic(() => loadWhenOnline(() => import('./push-foreground-listener')).then((mod) => mod.PushForegroundListener), { ssr: false });
const Toaster = dynamic(() => loadWhenOnline(() => import('./ui/toaster')).then((mod) => mod.Toaster), { ssr: false });
// HH-06: "New chore assigned" requests kept across a reload (a chore saved offline).
const AssignmentNoticeOutbox = dynamic(() => loadWhenOnline(() => import('./chores/assignment-notice-outbox')).then((mod) => mod.AssignmentNoticeOutbox), { ssr: false });
// EH-23: scanner writes waiting on this device (a scan made offline, or one without an answer).
const ScannerOutbox = dynamic(() => loadWhenOnline(() => import('./shopping/scanner-outbox')).then((mod) => mod.ScannerOutbox), { ssr: false });

type IdleWindow = Window & { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };

/** True once the window has loaded and the browser had an idle moment (at most 3 s later). */
export function useAfterLoadIdle(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const win = window as IdleWindow;
    let idleId: number | null = null;
    let timer: number | null = null;
    const start = () => {
      if (win.requestIdleCallback) idleId = win.requestIdleCallback(() => setReady(true), { timeout: 3000 });
      else timer = window.setTimeout(() => setReady(true), 1);
    };
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
    return () => {
      window.removeEventListener('load', start);
      if (idleId !== null) win.cancelIdleCallback?.(idleId);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);
  return ready;
}

export function DeferredPushNotificationManager() {
  const ready = useAfterLoadIdle();
  const { currentUser } = useAuth();
  if (!ready) return null;
  return (
    <>
      <PushNotificationManager />
      <UpdateWatcher />
      {currentUser ? <PushForegroundListener /> : null}
      {currentUser ? <UpdatedMoment /> : null}
      {currentUser ? <AssignmentNoticeOutbox /> : null}
      {currentUser ? <ScannerOutbox /> : null}
    </>
  );
}

export function DeferredToaster() {
  return useAfterLoadIdle() ? <Toaster /> : null;
}
