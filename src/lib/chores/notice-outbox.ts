/**
 * "New chore assigned" requests that must survive the page (audit 3 HH-06). The server writes
 * the notice once the chore has reached it (`notifyChoreAssignment`); a chore saved offline
 * syncs from Firestore's persisted queue only when HomeHub is opened again on that device, so
 * the request is kept in `localStorage` with it and sent then: right after the save settles,
 * when the app starts, and when the device comes back online. The server's check and its fixed
 * notice ids make a resend harmless. A request is dropped once the server answered it (sent, a
 * duplicate, skipped or refused) or after `OUTBOX_MAX_AGE_MS`; "not found" (the chore has not
 * synced yet) and failures keep it for the next try.
 */
import type { AssignmentNoticeSource } from './complete-client';

export const OUTBOX_KEY = 'homehub.assignmentNotices';
export const OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOX_MAX_ENTRIES = 50;
/** Most library chores one assignment notice names (the server refuses more); larger assignments send several. */
export const MAX_ASSIGNMENT_NOTICE_TEMPLATES = 50;

/**
 * Splits a library assignment's chores into requests the server accepts, each with its own id.
 * A one-time assignment names one chore it added per library chore (`addedChores`, the first
 * room's), each request those of its own library chores: the server checks them by id, never a
 * search, and a request names at most `MAX_ASSIGNMENT_NOTICE_TEMPLATES` of each.
 */
export function assignmentNoticeSources(
  templateIds: readonly string[],
  targetUid: string,
  assignmentId: string,
  addedChores: readonly { id: string; templateId: string }[] = [],
): AssignmentNoticeSource[] {
  const parts: string[][] = [];
  for (let index = 0; index < templateIds.length; index += MAX_ASSIGNMENT_NOTICE_TEMPLATES) parts.push(templateIds.slice(index, index + MAX_ASSIGNMENT_NOTICE_TEMPLATES));
  return parts.map((part, index) => {
    // One added chore per library chore is all the server needs (its first room's), so a request
    // never names more chores than library chores.
    const choreIds = part.flatMap((templateId) => addedChores.find((chore) => chore.templateId === templateId)?.id ?? []);
    return {
      kind: 'assignment',
      templateIds: part,
      targetUid,
      assignmentId: parts.length > 1 ? `${assignmentId}-${index}` : assignmentId,
      ...(choreIds.length > 0 ? { choreIds } : {}),
    };
  });
}

/**
 * This page's requests, also when `localStorage` cannot keep them (blocked, full): they are
 * still sent from this page, just not after a reload.
 */
const memory = new Map<string, OutboxEntry>();

/** Tests only: forgets this page's in-memory requests. */
export const resetOutboxMemory = () => memory.clear();

export type OutboxEntry = { key: string; uid: string; householdId: string; source: AssignmentNoticeSource; at: number };
export type SendOutcome = 'done' | 'retry';
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

const storageOrNull = (): Storage | null => {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
};

const keyOf = (householdId: string, source: AssignmentNoticeSource) => JSON.stringify([householdId, source]);

export function readOutbox(storage: Storage | null = storageOrNull()): OutboxEntry[] {
  const stored = readStored(storage);
  const keys = new Set(stored.map((entry) => entry.key));
  return [...stored, ...[...memory.values()].filter((entry) => !keys.has(entry.key))];
}

function readStored(storage: Storage | null): OutboxEntry[] {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(OUTBOX_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((entry): entry is OutboxEntry => Boolean(entry) && typeof entry === 'object'
      && typeof entry.key === 'string' && typeof entry.uid === 'string' && typeof entry.householdId === 'string'
      && typeof entry.at === 'number' && Boolean(entry.source) && typeof entry.source === 'object') : [];
  } catch {
    return [];
  }
}

function writeOutbox(entries: OutboxEntry[], storage: Storage | null) {
  try {
    storage?.setItem(OUTBOX_KEY, JSON.stringify(entries.slice(-OUTBOX_MAX_ENTRIES)));
  } catch {
    // Storage full or blocked: the request still goes out from this page while it is open.
  }
}

/** Keeps a request before the save is even sent, so it outlives the page with the queued write. */
export function enqueueAssignmentNotice(uid: string, householdId: string, source: AssignmentNoticeSource, nowMs = Date.now(), storage: Storage | null = storageOrNull()): void {
  const key = keyOf(householdId, source);
  const entry = { key, uid, householdId, source, at: nowMs };
  memory.set(key, entry);
  writeOutbox([...readStored(storage).filter((other) => other.key !== key), entry], storage);
}

const forget = (key: string, storage: Storage | null) => {
  memory.delete(key);
  writeOutbox(readStored(storage).filter((entry) => entry.key !== key), storage);
};

/** Forgets a request whose save failed (nothing to announce). */
export function dropAssignmentNotice(householdId: string, source: AssignmentNoticeSource, storage: Storage | null = storageOrNull()): void {
  forget(keyOf(householdId, source), storage);
}

/** Whether the server's answer settles a request (`done`) or it is kept for the next try. */
export function noticeRequestOutcome(result: { ok: true; data: { status: string; reason?: string } } | { ok: false; reason: string }): SendOutcome {
  // Not allowed: trying again cannot help. Signed out keeps it for the owner's next session.
  if (!result.ok) return result.reason === 'forbidden' ? 'done' : 'retry';
  // Not there yet (a save queued offline that has not synced): keep it for the next try.
  const notSynced = result.data.status === 'refused' && (result.data.reason === 'missing' || result.data.reason === 'not-assigned');
  return notSynced ? 'retry' : 'done';
}

let flushing: Promise<void> | null = null;

/**
 * Sends this person's waiting requests, one at a time. Only one flush runs at a time; a call
 * while one runs waits for it. Returns how many are still waiting for this person.
 */
export async function flushAssignmentNotices(
  uid: string,
  send: (householdId: string, source: AssignmentNoticeSource) => Promise<SendOutcome>,
  nowMs = Date.now(),
  storage: Storage | null = storageOrNull(),
): Promise<number> {
  while (flushing) await flushing;
  let release!: () => void;
  flushing = new Promise<void>((resolve) => { release = resolve; });
  try {
    for (const entry of readOutbox(storage)) {
      if (entry.uid !== uid) continue;
      const expired = nowMs - entry.at > OUTBOX_MAX_AGE_MS;
      const outcome = expired ? 'done' : await send(entry.householdId, entry.source).catch((): SendOutcome => 'retry');
      if (outcome === 'done') forget(entry.key, storage);
    }
    return readOutbox(storage).filter((entry) => entry.uid === uid).length;
  } finally {
    flushing = null;
    release();
  }
}
