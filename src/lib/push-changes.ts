/**
 * Tells open screens that this device's push registration changed: a token was
 * stored for the account (including the silent registration after sign-in) or
 * this device's registration was removed. Profile's Notifications card listens so
 * its status does not stay at "Re-connect" after a registration it did not start.
 * Pure (no Firebase), so screens can subscribe without loading Messaging.
 */
type Listener = () => void;

const listeners = new Set<Listener>();

/** Subscribes to registration changes; returns the unsubscribe function. */
export function onPushRegistrationChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Called by push registration after this device's registration changed. */
export function notifyPushRegistrationChange(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      console.warn('A push registration listener failed.', error instanceof Error ? error.message : String(error));
    }
  }
}
