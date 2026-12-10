'use client';

/**
 * PF-5: the dashboard's live session outlives the page. Its store and running listeners
 * belong to one context (household + member + view permissions, as in
 * `use-dashboard-data.ts`) and stay alive for `DASHBOARD_LINGER_MS` after the last
 * dashboard unmounts, so a return to Home shows the held data at once and resubscribes
 * nothing. Imported only by dashboard code (it is part of the Home bundle).
 *
 * - One idle session at most: acquiring another context drops every idle one, so a
 *   household switch or a permission change never shows or keeps another context's data.
 * - Signing out (or in as someone else) drops every idle session (`dropIdleDashboardSessions`,
 *   called by `use-dashboard-data.ts` on an auth change).
 * - A day rollover while nothing is mounted is handled on return: the hook syncs its
 *   listeners with the new day's keys (day-scoped queries restart, as at midnight on screen).
 */
import { createListenerSet, emptyStore, type DashboardStore } from './dashboard-store';
import type { ResilientHandle } from './resilient-listener';

/** How long an unmounted dashboard keeps its listeners and data. */
export const DASHBOARD_LINGER_MS = 10 * 60_000;

export type DashboardSession = {
  readonly context: string;
  store: DashboardStore;
  readonly set: ReturnType<typeof createListenerSet>;
  readonly handles: Set<ResilientHandle>;
  /** Applies a change to the store and tells the mounted dashboards; ignored once disposed. */
  update: (change: (store: DashboardStore) => DashboardStore) => void;
};

type Entry = {
  session: DashboardSession;
  users: number;
  linger: ReturnType<typeof setTimeout> | null;
  disposed: boolean;
  /** Signed out (or another account) while in use: dropped at its last release, never kept. */
  retired: boolean;
};

const sessions = new Map<string, Entry>();
const empties = new Map<string, DashboardStore>();
/** Mounted dashboards per context (`useSyncExternalStore` subscriptions). */
const subscribers = new Map<string, Set<() => void>>();
const notifyContext = (context: string) => subscribers.get(context)?.forEach((notify) => notify());

function dispose(entry: Entry) {
  if (entry.disposed) return;
  entry.disposed = true;
  if (entry.linger) clearTimeout(entry.linger);
  entry.session.set.stopAll();
  entry.session.handles.forEach((handle) => handle.stop());
  entry.session.handles.clear();
  if (sessions.get(entry.session.context) === entry) sessions.delete(entry.session.context);
  empties.delete(entry.session.context);
  notifyContext(entry.session.context);
}

function dropIdle(except?: string) {
  for (const entry of [...sessions.values()]) {
    if (entry.users === 0 && entry.session.context !== except) dispose(entry);
  }
}

/**
 * Sign-out, or another account signed in: drops every session no dashboard is using, and
 * every other one as soon as its last dashboard unmounts (never kept for a return).
 */
export function dropIdleDashboardSessions() {
  sessions.forEach((entry) => {
    entry.retired = true;
  });
  dropIdle();
}

/** Starts using the session of `context` (creating it); pair with `releaseDashboardSession`. */
export function acquireDashboardSession(context: string): DashboardSession {
  dropIdle(context);
  let entry = sessions.get(context);
  if (entry?.retired && entry.users === 0) {
    dispose(entry);
    entry = undefined;
  }
  if (!entry) {
    const created: Entry = {
      users: 0,
      linger: null,
      disposed: false,
      retired: false,
      session: {
        context,
        store: dashboardSessionStore(context),
        set: createListenerSet(),
        handles: new Set(),
        update: (change) => {
          if (created.disposed) return;
          const next = change(created.session.store);
          if (next === created.session.store) return;
          created.session.store = next;
          notifyContext(context);
        },
      },
    };
    entry = created;
    sessions.set(context, entry);
  }
  if (entry.linger) clearTimeout(entry.linger);
  entry.linger = null;
  entry.users += 1;
  return entry.session;
}

/** Stops using a session; its listeners stop after `DASHBOARD_LINGER_MS` unless it is used again. */
export function releaseDashboardSession(session: DashboardSession, lingerMs = DASHBOARD_LINGER_MS) {
  const entry = sessions.get(session.context);
  if (!entry || entry.session !== session) return;
  entry.users = Math.max(0, entry.users - 1);
  if (entry.users > 0) return;
  if (entry.retired) dispose(entry);
  else entry.linger = setTimeout(() => dispose(entry), lingerMs);
}

/** The running session of `context`, if any. */
export function dashboardSession(context: string): DashboardSession | null {
  return sessions.get(context)?.session ?? null;
}

/** The store of `context` (a stable empty store while it has no session), for `useSyncExternalStore`. */
export function dashboardSessionStore(context: string): DashboardStore {
  const entry = sessions.get(context);
  if (entry) return entry.session.store;
  let empty = empties.get(context);
  if (!empty) {
    empty = emptyStore(context);
    empties.set(context, empty);
  }
  return empty;
}

/** Calls `notify` whenever the store of `context` changes or its session starts or ends. */
export function subscribeDashboardSession(context: string, notify: () => void): () => void {
  let set = subscribers.get(context);
  if (!set) {
    set = new Set();
    subscribers.set(context, set);
  }
  set.add(notify);
  return () => {
    set.delete(notify);
    if (set.size === 0 && subscribers.get(context) === set) subscribers.delete(context);
  };
}
