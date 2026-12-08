'use client';

// EH-2: recovery from deploy version skew (src/lib/shell/version-skew.ts). Once a server
// action of this page is answered "unknown action" (a deploy since the page loaded), every
// later one would fail the same way until a reload, so the page reloads itself as soon as that
// is safe instead of waiting for the next 45-minute update check:
// - safe means nothing busy (a save, an Undo toast, unsaved input: src/lib/shell/busy.ts),
//   nobody typing in a field, no typed text left unsaved in a field (focused or not) and no
//   dialog open, online, and on a wall tablet resting as well;
// - at most once per SKEW_RELOAD_MIN_GAP_MS per browser (localStorage, kept across reloads),
//   and never after the crash guard counted repeated crashes in this tab, so it can't loop;
// - the service worker is asked to update at once, so the normal "new build" path runs too.
// Queued work is never lost: the queues keep their entries untouched and send them after the
// reload (same opIds).

import { useEffect, useState } from 'react';
import { SERVICE_WORKER_SCOPE } from '@/lib/service-worker';
import { isShellBusy, subscribeShellBusy } from '@/lib/shell/busy';
import { CRASH_HISTORY_KEY, CRASH_WINDOW_MS, parseCrashHistory } from '@/lib/shell/crash-guard';
import {
  SKEW_RELOAD_KEY,
  decideSkewReload,
  installVersionSkewDetector,
  onVersionSkew,
  parseSkewReloadAt,
} from '@/lib/shell/version-skew';

/** How often a waiting recovery looks again (typing and dialogs have no single event). */
const RECHECK_MS = 2_000;

/** Wall tablets handle skew themselves (with their resting state); the personal handler stands aside. */
let tabletOwners = 0;

const readStorage = (storage: 'localStorage' | 'sessionStorage', key: string): string | null => {
  try {
    return window[storage].getItem(key);
  } catch {
    return null;
  }
};

const NOT_TYPING_INPUTS = new Set(['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset', 'image', 'hidden']);

/** A field someone typed into: only those count as drafts, so a prefilled field never holds a reload. */
type DraftField = Pick<HTMLElement, 'tagName' | 'isConnected' | 'isContentEditable' | 'textContent'> & { value?: unknown; type?: unknown };

/**
 * Fields typed into on this page (`trackDrafts`), with what was typed last. A field stops
 * counting once it is gone from the page, its form is submitted, Enter is pressed in it, or
 * its contents are no longer what was typed (saved and reset, cleared or replaced by the page).
 */
const typedFields = new Map<DraftField, string>();
const trackedDocs = new WeakSet<Document>();

const isTypingField = (field: DraftField): boolean => {
  if (field.isContentEditable || field.tagName === 'TEXTAREA') return true;
  return field.tagName === 'INPUT' && !NOT_TYPING_INPUTS.has(String(field.type || 'text').toLowerCase());
};

const contentsOf = (field: DraftField): string | null => {
  const text = field.isContentEditable ? field.textContent : field.value;
  return typeof text === 'string' ? text : null;
};

/** Notes what was typed into a field (`trackDrafts`'s input listener; exported for tests). */
export function noteTyped(field: DraftField, typed: Map<DraftField, string> = typedFields): void {
  if (!isTypingField(field)) return;
  const text = contentsOf(field);
  if (text !== null) typed.set(field, text);
}

/** Forgets the typed fields `within` holds (a submitted form) or the one field Enter was pressed in. */
export function releaseTyped(within: { contains: (node: never) => boolean } | DraftField, typed: Map<DraftField, string> = typedFields): void {
  for (const field of [...typed.keys()]) {
    if (field === within || ('contains' in within && typeof within.contains === 'function' && within.contains(field as never))) typed.delete(field);
  }
}

/** Something typed is still in the field, unsaved: the field is on the page and holds exactly what was typed. */
const holdsDraft = (field: DraftField, typedText: string): boolean => {
  if (!field.isConnected || !isTypingField(field)) return false;
  const text = contentsOf(field);
  return text !== null && text === typedText && text.trim() !== '';
};

/** Notes every field typed into on `doc` (once per document), so an unsaved draft holds a reload after the field loses focus. */
export function trackDrafts(doc: Document = document): void {
  if (trackedDocs.has(doc)) return;
  trackedDocs.add(doc);
  doc.addEventListener('input', (event) => {
    const target = event.target as DraftField | null;
    if (target && typeof target.tagName === 'string') noteTyped(target);
  }, true);
  // A submitted form is saved (or being saved: its save holds the shell busy meanwhile).
  doc.addEventListener('submit', (event) => {
    const form = event.target as { contains?: (node: never) => boolean } | null;
    if (form && typeof form.contains === 'function') releaseTyped(form as { contains: (node: never) => boolean });
  }, true);
  // Enter in a one-line field sends it (a quick add, a search, a barcode typed in).
  doc.addEventListener('keydown', (event) => {
    const target = event.target as DraftField | null;
    if ((event as KeyboardEvent).key === 'Enter' && target && target.tagName === 'INPUT') releaseTyped(target);
  }, true);
}

/**
 * Someone is typing in a field, a field they typed into still holds the unsaved text (focused
 * or not: dismissing the keyboard does not count as done), or a dialog is open: a reload now
 * could lose what they are doing.
 */
export function isEditingNow(doc: Document = document, typed: Map<DraftField, string> = typedFields): boolean {
  const active = doc.activeElement as HTMLElement | null;
  if (active) {
    const tag = active.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) return true;
    if (tag === 'INPUT' && !NOT_TYPING_INPUTS.has(((active as HTMLInputElement).type || 'text').toLowerCase())) return true;
  }
  for (const [field, typedText] of [...typed]) {
    if (!holdsDraft(field, typedText)) typed.delete(field);
    else return true;
  }
  return doc.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], dialog[open]') !== null;
}

const askWorkerToUpdate = () => {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  void navigator.serviceWorker.getRegistration(SERVICE_WORKER_SCOPE)
    .then((registration) => registration?.update())
    .catch(() => undefined);
};

/**
 * Watches for version skew and reloads when safe, looking again every `RECHECK_MS` and on every
 * change that can make it safe (so a reload held by the guard happens once the guard's gap has
 * passed). `mode`: 'tablet' (the tablet shell, with its resting state) or 'personal' (everyone
 * else; stands aside while a tablet shell is mounted). `skew`: seen on this page and handled
 * here (the personal page then shows its "HomeHub needs to update" banner until it reloads).
 */
export function useSkewRecovery(mode: 'personal' | 'tablet', resting = true): { skew: boolean } {
  const [skew, setSkew] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    installVersionSkewDetector();
    trackDrafts();
    if (mode === 'tablet') tabletOwners += 1;
    const stop = onVersionSkew(() => {
      setSkew(true);
      askWorkerToUpdate();
    });
    return () => {
      stop();
      if (mode === 'tablet') tabletOwners -= 1;
    };
  }, [mode]);

  // Anything that can make a reload safe looks again.
  useEffect(() => {
    if (!skew) return;
    const again = () => setTick((value) => value + 1);
    const stopBusy = subscribeShellBusy(again);
    const timer = window.setInterval(again, RECHECK_MS);
    window.addEventListener('online', again);
    window.addEventListener('focusout', again);
    window.addEventListener('input', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      stopBusy();
      window.clearInterval(timer);
      window.removeEventListener('online', again);
      window.removeEventListener('focusout', again);
      window.removeEventListener('input', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [skew]);

  useEffect(() => {
    if (!skew) return;
    if (mode === 'personal' && tabletOwners > 0) return;
    const now = Date.now();
    const lastReloadAt = parseSkewReloadAt(readStorage('localStorage', SKEW_RELOAD_KEY));
    const recentCrashes = parseCrashHistory(readStorage('sessionStorage', CRASH_HISTORY_KEY)).filter((at) => at <= now && now - at < CRASH_WINDOW_MS).length;
    const decision = decideSkewReload({
      skew,
      lastReloadAt,
      now,
      busy: isShellBusy(),
      editing: isEditingNow(),
      resting: mode === 'tablet' ? resting : true,
      online: navigator.onLine !== false,
      recentCrashes,
    });
    if (decision !== 'reload') return;
    const stamp = String(now);
    try {
      window.localStorage.setItem(SKEW_RELOAD_KEY, stamp);
    } catch {
      // Without storage the guard could not hold across the reload: never reload on its own.
      return;
    }
    if (readStorage('localStorage', SKEW_RELOAD_KEY) !== stamp) return;
    window.location.reload();
  }, [skew, tick, mode, resting]);

  return { skew: skew && !(mode === 'personal' && tabletOwners > 0) };
}
