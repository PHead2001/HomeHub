'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ToastAction } from '@/components/ui/toast';
import { toast } from '@/hooks/use-toast';
import { SERVICE_WORKER_SCOPE, shouldAutoRegisterServiceWorker } from '@/lib/service-worker';
import { isShellBusy, subscribeShellBusy } from '@/lib/shell/busy';
import { useSkewRecovery } from './skew-recovery';
import {
  BUILD_QUERY_MESSAGE,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_PROMPTED_KEY,
  buildInfoFromMessage,
  decideUpdatePrompt,
  isBelowMinimumBuild,
  shouldCheckOnVisible,
} from '@/lib/shell/update-check';

const PAGE_BUILD_ID = process.env.NEXT_PUBLIC_HOMEHUB_BUILD_ID;

// The newest build offered in this tab (sessionStorage when available, memory otherwise).
let promptedInMemory: string | null = null;
const readPrompted = () => {
  try {
    return window.sessionStorage.getItem(UPDATE_PROMPTED_KEY) ?? promptedInMemory;
  } catch {
    return promptedInMemory;
  }
};
const writePrompted = (buildId: string) => {
  promptedInMemory = buildId;
  try {
    window.sessionStorage.setItem(UPDATE_PROMPTED_KEY, buildId);
  } catch {
    // Blocked storage: the in-memory copy still stops repeats on this page.
  }
};

function showUpdatedToast() {
  toast({
    title: 'HomeHub updated',
    description: 'Reload to use the latest version.',
    // Not a pending decision: it neither keeps the shell busy nor outranks an Undo.
    holdsAction: false,
    duration: 30_000,
    action: (
      <ToastAction altText="Reload HomeHub to use the latest version" onClick={() => window.location.reload()}>
        Reload
      </ToastAction>
    ),
  });
}

/**
 * Minimum build (member privacy release C): shown while this page is older than the
 * build the worker publishes as the minimum. It stays (no close button, no timeout)
 * until the member reloads; it never reloads by itself, so nothing being typed is lost.
 */
function UpdateRequiredBanner() {
  return (
    <div
      role="alert"
      data-testid="update-required-banner"
      className="fixed inset-x-0 top-0 z-[100] flex flex-wrap items-center justify-center gap-3 border-b border-border bg-card px-4 py-3 text-card-foreground shadow-md"
      style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))' }}
    >
      <p className="text-sm">
        <span className="font-semibold">HomeHub needs to update.</span>{' '}
        Finish what you are doing, then reload to keep using HomeHub.
      </p>
      <Button size="sm" onClick={() => window.location.reload()}>Reload</Button>
    </div>
  );
}

/**
 * SL-2: keeps the service worker fresh while a page stays open and offers a
 * Reload once a newer build is live. Checks `registration.update()` every 45
 * minutes and when the tab returns to the foreground (at most every 5 minutes),
 * asks the active worker for its build id, and listens for the worker's
 * activation message. The toast appears once per build per tab, waits while the
 * shell is busy (a save, an Undo, unsaved input), and never reloads on its own.
 *
 * Minimum build (member privacy release C): the worker also publishes the
 * oldest build allowed to keep running (`minimumBuildId`). A page older than it
 * shows a persistent "HomeHub needs to update" banner with Reload
 * (`isBelowMinimumBuild`); it never reloads by itself.
 * Production only (the worker is not auto-registered in development).
 */
export function UpdateWatcher() {
  const [updateRequired, setUpdateRequired] = useState(false);
  // EH-2: a server action answered "unknown action" (a deploy since this page loaded): the page
  // reloads by itself once nobody is typing, no dialog is open and nothing is busy, at most once
  // per 10 minutes; until then the same banner says why HomeHub needs a reload. Also in
  // development (no worker needed).
  const { skew } = useSkewRecovery('personal');

  useEffect(() => {
    if (!PAGE_BUILD_ID || !shouldAutoRegisterServiceWorker() || !('serviceWorker' in navigator)) return;
    const container = navigator.serviceWorker;
    let lastCheckAt = Date.now();
    let stopWaiting: (() => void) | null = null;
    let disposed = false;

    const consider = (workerBuildId: string) => {
      const decision = decideUpdatePrompt({
        pageBuildId: PAGE_BUILD_ID,
        workerBuildId,
        promptedBuildId: readPrompted(),
        busy: isShellBusy(),
      });
      if (decision === 'prompt') {
        writePrompted(workerBuildId);
        showUpdatedToast();
      } else if (decision === 'wait' && !stopWaiting) {
        stopWaiting = subscribeShellBusy((busy) => {
          if (busy) return;
          stopWaiting?.();
          stopWaiting = null;
          if (!disposed) consider(workerBuildId);
        });
      }
    };

    const askActiveWorker = () => container.controller?.postMessage({ type: BUILD_QUERY_MESSAGE });

    const check = async () => {
      lastCheckAt = Date.now();
      try {
        const registration = await container.getRegistration(SERVICE_WORKER_SCOPE);
        await registration?.update();
      } catch {
        // Offline or the server is unreachable: the next check tries again.
      }
      askActiveWorker();
    };

    const onMessage = (event: MessageEvent) => {
      const info = buildInfoFromMessage(event.data);
      if (!info) return;
      if (isBelowMinimumBuild(PAGE_BUILD_ID, info.minimumBuildId)) setUpdateRequired(true);
      consider(info.buildId);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && shouldCheckOnVisible(lastCheckAt, Date.now())) void check();
    };

    container.addEventListener('message', onMessage);
    container.addEventListener('controllerchange', askActiveWorker);
    document.addEventListener('visibilitychange', onVisibility);
    const interval = window.setInterval(() => void check(), UPDATE_CHECK_INTERVAL_MS);
    container.startMessages();
    askActiveWorker();

    return () => {
      disposed = true;
      stopWaiting?.();
      container.removeEventListener('message', onMessage);
      container.removeEventListener('controllerchange', askActiveWorker);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(interval);
    };
  }, []);

  return updateRequired || skew ? <UpdateRequiredBanner /> : null;
}
