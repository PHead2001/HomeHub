// Every Firestore listener a wall tablet opens goes through here (docs/modules/devices/README.md,
// "Tablet shell"). Firestore ends a listener on its first error; a tablet never restarts by
// itself, so an abandoned listener would leave a view stale until someone reloads it. This is
// a thin adapter on the one live-listener policy (`resilientListener`, EH-9): temporary
// failures retry with bounded backoff and on `online` / visible; after the authorization
// retries the listener stops and asks the shell's shared session check (`revalidate`, the
// device heartbeat behind `sharedRevalidation`), and subscribes again only when the server
// confirms the tablet's session, on a growing delay (`revalidationDelay`). A removed tablet is
// ended by the check's own revocation flow and its listeners never retry blindly.
// Tablet components never call `onSnapshot` directly (a unit test reads their sources).

import { resilientListener, type ResilientEnvironment, type ResilientHandle, type Revalidate } from '@/lib/live/live-listener';

export type TabletListenerHandlers<T> = {
  next: (value: T) => void;
  /** Firestore: `!snapshot.metadata.fromCache`. Only confirmed answers reset the backoff. */
  confirmed?: (value: T) => boolean;
  /** Called when a subscription settles on an authorization failure (the view shows it is unavailable). */
  onDenied?: (error: unknown) => void;
  /**
   * The shell's shared session check (`useLiveRecovery()` under the shell). Without one the
   * listener stops for good on a settled refusal.
   */
  revalidate?: Revalidate | null;
};

export function tabletListener<T>(
  subscribe: (next: (value: T) => void, error: (error: unknown) => void) => () => void,
  handlers: TabletListenerHandlers<T>,
  environment?: ResilientEnvironment,
): ResilientHandle {
  return resilientListener<T>(subscribe, {
    next: handlers.next,
    confirmed: handlers.confirmed,
    status: (status) => {
      if (status.kind === 'unauthorized') handlers.onDenied?.(status.error);
    },
    ...(handlers.revalidate ? { revalidate: handlers.revalidate } : {}),
  }, environment);
}
