/**
 * A person's Pets writes through the server (docs/modules/pets/README.md, "Server
 * operations"; audit 3 EH-23): the pure part. The intents a phone or desktop stores in its
 * personal offline queue (src/lib/scanner/personal-queue.ts) for a feeding, a care entry and a
 * dose, the server's answers read back into the shapes the Pets screens already use
 * (`FeedPetResult`, `GiveDoseResult`), and the pending entries the screens show while an
 * intent waits (honest pending state: what this device has sent or stored but the server has
 * not confirmed yet). No Firebase, React or browser imports; unit tested.
 */
import { toDate } from './care';
import type { FeedCheck } from './feed-decision';
import type { FeedConfirm } from './feed-plan';
import type { DoseCheck, DoseConfirm, Occurrence } from './medication-course';
import type { FoodType, PortionUnit } from './types';
import type { PersonalScanRefusal } from '../scanner/refusals';
import { KEEP_PAGE_OPEN } from '../scanner/copy';

/** What the screens show about a pending write; never sent to the server's operation (it reads only its own fields). */
export type PendingDisplay = { petName?: string; byName?: string; medication?: string; dosage?: string };

/** The fields of a queued intent these helpers read. */
export type QueuedPetsWrite = {
  readonly serverOpId: string;
  readonly kind: 'action' | 'undo';
  readonly capability: string;
  readonly intent: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly uid: string;
};

/* ------------------------------------------------------------------------- */
/* Intents                                                                    */
/* ------------------------------------------------------------------------- */

export type FeedIntentInput = {
  petId: string;
  portion: { amount: number; unit: PortionUnit };
  portionFromSlot?: boolean;
  food: FoodType;
  comments?: string;
  confirm?: FeedConfirm | null;
  backdatedAt?: Date | null;
  display?: PendingDisplay;
};

/** The intent of one feed (`pets.feed`): the operation's fields, plus what the screens show while it waits. */
export function feedIntent(input: FeedIntentInput): Record<string, unknown> {
  return {
    petId: input.petId,
    portion: { amount: input.portion.amount, unit: input.portion.unit },
    portionFromSlot: Boolean(input.portionFromSlot),
    food: input.food,
    ...(input.comments ? { comments: input.comments } : {}),
    ...(input.confirm ? { confirm: input.confirm } : {}),
    ...(input.backdatedAt ? { backdatedAt: input.backdatedAt.toISOString() } : {}),
    ...(input.display ? { display: input.display } : {}),
  };
}

/** The intent of one care entry (`pets.care.add`). */
export function careIntent(input: { petId: string; activity: string; notes?: string; display?: PendingDisplay }): Record<string, unknown> {
  return { petId: input.petId, activity: input.activity, notes: input.notes ?? '', ...(input.display ? { display: input.display } : {}) };
}

export type DoseIntentInput = {
  petId: string;
  courseId: string;
  /** `occurrenceId` of the occurrence Give dose showed, and its instant. */
  occurrenceKey: string;
  occurrenceAt: number;
  givenAt: Date | null;
  notes?: string;
  confirm?: DoseConfirm | null;
  /** The medication and dosage Give dose showed (a queued dose records them, as a tablet's). */
  medication: string;
  dosage: string;
  display?: PendingDisplay;
};

/** The intent of one Give dose (`pets.dose.give`). */
export function doseIntent(input: DoseIntentInput): Record<string, unknown> {
  return {
    petId: input.petId,
    courseId: input.courseId,
    occurrenceKey: input.occurrenceKey,
    occurrenceAt: input.occurrenceAt,
    givenAt: input.givenAt ? input.givenAt.toISOString() : null,
    notes: (input.notes ?? '').trim(),
    ...(input.confirm ? { confirm: input.confirm } : {}),
    medication: input.medication,
    dosage: input.dosage,
    ...(input.display ? { display: input.display } : {}),
  };
}

/* ------------------------------------------------------------------------- */
/* Answers                                                                    */
/* ------------------------------------------------------------------------- */

/** A refusal the screens show as an error (the queue keeps nothing of it). */
export class PetsWriteRefused extends Error {
  constructor(readonly code: PersonalScanRefusal, message: string) {
    super(message);
    this.name = 'PetsWriteRefused';
  }
}

/**
 * The toast for a write that is waiting to be sent: "Saved on this device" only when the queue
 * stored it on the device (IndexedDB); held by this page alone (a browser without IndexedDB) it
 * says so, and that closing the page loses it (Codex review of PR 362).
 */
export function waitingWriteCopy(durable: boolean | undefined, stored: { title: string; description: string }, subject: string): { title: string; description: string } {
  return durable === false ? { title: 'Waiting to send', description: `${subject} ${KEEP_PAGE_OPEN}` } : stored;
}

/**
 * A course or legacy-card write that is waiting (no answer within the queue's wait, or behind a
 * retrying entry): nothing has changed yet and the server may still refuse it, so the toast
 * says it is waiting and what follows once it is applied, never that the schedule or its
 * reminders already changed (Codex review of PR 365). `null` when it was applied.
 */
export function waitingCourseCopy(outcome: { status: string; durable?: boolean }, subject: string, effect: string): { title: string; description: string } | null {
  if (outcome.status !== 'queued') return null;
  return waitingWriteCopy(outcome.durable, { title: 'Waiting to send', description: `${subject} is waiting to send. ${effect}` }, `${subject} is waiting to send.`);
}

/** An Undo's outcome on this device: done, stored on this device, or held by this page only. */
export type UndoPressOutcome = 'saved' | 'queued' | 'waiting';

/** The Undo's outcome from the queue's answer (`waiting`: held by this page only). */
export const undoQueuedOutcome = (answer: { durable?: boolean }): UndoPressOutcome => (answer.durable === false ? 'waiting' : 'queued');

/** Plain copy for a refused Pets write (no codes, no ids). */
export function petsRefusalMessage(code: PersonalScanRefusal, undo = false): string {
  switch (code) {
    case 'forbidden':
      return undo ? 'Only the person who logged it can undo it.' : "You can't log for pets in this household any more.";
    case 'unauthenticated':
      return 'Your sign-in could not be verified. Please sign in again.';
    case 'undo_expired':
      return 'It was too late to undo.';
    case 'changed_since':
    case 'not_undoable':
      return 'It changed since, so it was not undone.';
    case 'already_undone':
      return 'That was already undone.';
    case 'stale_intent':
      return 'It waited too long to sync.';
    case 'wrong_account':
      return 'It was made under another account.';
    case 'conflict':
      return 'Something else was saved under the same press. Try again.';
    case 'invalid':
      return 'That pet or entry could not be found.';
    default:
      return 'HomeHub refused it.';
  }
}

type ServerFeedAnswer =
  | {
      status: 'needsConfirm';
      staleConfirm: boolean;
      reason: FeedCheck['reason'];
      lastLogId: string | null;
      lastFedAt: string | null;
      lastFedByUid: string | null;
      lastFedByName: string | null;
      countToday: number;
      perDay: number | null;
      slotId?: string | null;
      slotName?: string | null;
      slotTime?: string | null;
    }
  | {
      status: 'saved';
      logId: string;
      countToday: number;
      perDay: number | null;
      slot: { id: string; name: string } | null;
      portion: { amount: number; unit: PortionUnit };
      mealsComplete: boolean;
      offline?: true;
      replayed?: true;
    };

export type FeedAnswer =
  | ({ status: 'needsConfirm'; staleConfirm: boolean } & FeedCheck)
  | { status: 'saved' | 'queued'; logId: string; countToday: number; perDay: number | null; replayed?: boolean; slot?: { id: string; name: string } | null; portion?: { amount: number; unit: PortionUnit }; mealsComplete?: boolean };

/**
 * The server's feed answer as the screens' `FeedPetResult`: "Feed again?" with its check (the
 * answer goes back bound to it), or the saved feed. A feed the server recorded from the queue
 * (`offline`) reads as saved on this device: nobody else's feed was checked.
 */
export function feedAnswerOf(answer: ServerFeedAnswer): FeedAnswer {
  if (answer.status === 'needsConfirm') {
    return {
      status: 'needsConfirm',
      staleConfirm: answer.staleConfirm,
      needsConfirm: true,
      reason: answer.reason,
      lastLogId: answer.lastLogId,
      lastFedAt: answer.lastFedAt ? new Date(answer.lastFedAt) : null,
      lastFedByUid: answer.lastFedByUid,
      lastFedByName: answer.lastFedByName,
      countToday: answer.countToday,
      perDay: answer.perDay,
      ...(answer.slotId !== undefined ? { slotId: answer.slotId, slotName: answer.slotName ?? null, slotTime: answer.slotTime ?? null } : {}),
    };
  }
  return {
    status: answer.offline ? 'queued' : 'saved',
    logId: answer.logId,
    countToday: answer.countToday,
    perDay: answer.perDay,
    slot: answer.slot,
    portion: answer.portion,
    mealsComplete: answer.mealsComplete,
    ...(answer.replayed ? { replayed: true } : {}),
  };
}

type PlainOccurrence = { key: string; fold?: 1; day: string; time: string | null; at: number };

type ServerDoseAnswer =
  | { status: 'needsConfirm'; staleConfirm: boolean; check: { last: DoseCheck['last']; occurrence: PlainOccurrence; reason: DoseCheck['reason'] } }
  | { status: 'refused'; reason: string }
  | { status: 'saved'; logId: string; occurrence: PlainOccurrence | null; nextAfter: PlainOccurrence | null; offline?: true; replayed?: true };

export type DoseAnswer =
  | { status: 'needsConfirm'; check: DoseCheck; staleConfirm: boolean }
  | { status: 'refused'; reason: string }
  | { status: 'saved' | 'queued'; logId: string; occurrence: Occurrence | null; nextAfter: Occurrence | null; replayed?: boolean };

const occurrenceOf = (value: PlainOccurrence | null): Occurrence | null =>
  value ? ({ key: value.key, ...(value.fold ? { fold: value.fold } : {}), day: value.day, time: value.time, at: value.at } as Occurrence) : null;

/** The server's Give dose answer as the dialog's `GiveDoseResult` (a refusal stays a refusal with its reason). */
export function doseAnswerOf(answer: ServerDoseAnswer): DoseAnswer {
  if (answer.status === 'needsConfirm') {
    return { status: 'needsConfirm', staleConfirm: answer.staleConfirm, check: { last: answer.check.last, occurrence: occurrenceOf(answer.check.occurrence)!, reason: answer.check.reason } };
  }
  if (answer.status === 'refused') return answer;
  return {
    status: answer.offline ? 'queued' : 'saved',
    logId: answer.logId,
    occurrence: occurrenceOf(answer.occurrence),
    nextAfter: occurrenceOf(answer.nextAfter),
    ...(answer.replayed ? { replayed: true } : {}),
  };
}

/* ------------------------------------------------------------------------- */
/* Pending entries (what this device is waiting on)                           */
/* ------------------------------------------------------------------------- */

/** The opIds of this device's writes with an Undo waiting: they no longer show as pending. */
const undoneOf = (entries: readonly QueuedPetsWrite[]): Set<string> =>
  new Set(entries.filter((entry) => entry.kind === 'undo').map((entry) => entry.serverOpId));

const waiting = (entries: readonly QueuedPetsWrite[], capability: string, petId: string) => {
  const undone = undoneOf(entries);
  return entries.filter((entry) => entry.kind === 'action' && entry.capability === capability && entry.intent.petId === petId && !undone.has(entry.serverOpId));
};

const displayOf = (entry: QueuedPetsWrite): PendingDisplay => {
  const value = entry.intent.display;
  return value && typeof value === 'object' ? (value as PendingDisplay) : {};
};

const timeOf = (entry: QueuedPetsWrite, field: string): Date => {
  const chosen = entry.intent[field];
  const at = typeof chosen === 'string' ? new Date(chosen) : new Date(entry.createdAt);
  return Number.isNaN(at.getTime()) ? new Date(entry.createdAt) : at;
};

/**
 * This pet's feeds waiting on this device, as the feeding log the server will write for a
 * queued replay (`repeat: 'offline'`, at the device's time, no meal: readers attribute it by
 * time, as every offline entry), marked `pending`. The id is the log id the server uses
 * (the opId), so the pending entry and the real one are never both counted.
 */
export function pendingFeedLogs(entries: readonly QueuedPetsWrite[], petId: string) {
  return waiting(entries, 'pets.feed', petId).map((entry) => {
    const portion = entry.intent.portion as { amount?: unknown; unit?: unknown } | undefined;
    const at = timeOf(entry, 'backdatedAt');
    return {
      id: entry.serverOpId,
      date: at,
      cups: typeof portion?.amount === 'number' ? portion.amount : 0,
      foodAmountType: (portion?.unit as PortionUnit | undefined) ?? 'Cups',
      foodType: (entry.intent.food as FoodType | undefined) ?? 'Dry',
      comments: typeof entry.intent.comments === 'string' ? entry.intent.comments : '',
      ampm: at.getHours() < 12 ? ('AM' as const) : ('PM' as const),
      loggedByUid: entry.uid,
      loggedByName: displayOf(entry).byName ?? 'You',
      repeat: 'offline' as const,
      clockSource: 'device' as const,
      ...(typeof entry.intent.backdatedAt === 'string' ? { backdated: true } : {}),
      pending: true as const,
    };
  });
}

/** This pet's care entries waiting on this device, as the care log the server will write, marked `pending`. */
export function pendingCareLogs(entries: readonly QueuedPetsWrite[], petId: string) {
  return waiting(entries, 'pets.care.add', petId).map((entry) => ({
    id: entry.serverOpId,
    date: entry.createdAt,
    activity: typeof entry.intent.activity === 'string' ? entry.intent.activity : '',
    notes: typeof entry.intent.notes === 'string' ? entry.intent.notes : '',
    loggedByUid: entry.uid,
    loggedByName: displayOf(entry).byName ?? 'You',
    pending: true as const,
  }));
}

/**
 * This pet's doses waiting on this device, as the offline dose log the server will write
 * (readers combine it with its course, `withOfflineDoses`: the occurrence shows as given),
 * marked `pending`.
 */
export function pendingDoseLogs(entries: readonly QueuedPetsWrite[], petId: string) {
  return waiting(entries, 'pets.dose.give', petId).map((entry) => {
    const display = displayOf(entry);
    return {
      id: entry.serverOpId,
      courseId: entry.intent.courseId,
      occurrence: entry.intent.occurrenceKey,
      occurrenceAt: typeof entry.intent.occurrenceAt === 'number' ? new Date(entry.intent.occurrenceAt) : null,
      date: timeOf(entry, 'givenAt'),
      medication: typeof entry.intent.medication === 'string' ? entry.intent.medication : display.medication ?? '',
      dosage: typeof entry.intent.dosage === 'string' ? entry.intent.dosage : display.dosage ?? '',
      notes: typeof entry.intent.notes === 'string' ? entry.intent.notes : '',
      loggedByUid: entry.uid,
      loggedByName: display.byName ?? 'You',
      repeat: 'offline' as const,
      clockSource: 'device' as const,
      pending: true as const,
    };
  });
}

/**
 * Adds pending entries to what the listeners show, newest first: one entry per id (the
 * server's copy wins once it arrives).
 */
export function withPending<T extends { id: string; date?: unknown }>(logs: readonly T[], pending: readonly T[]): T[] {
  if (pending.length === 0) return logs as T[];
  const known = new Set(logs.map((log) => log.id));
  const extra = pending.filter((entry) => !known.has(entry.id));
  if (extra.length === 0) return logs as T[];
  const at = (entry: T) => toDate(entry.date)?.getTime() ?? 0;
  return [...extra, ...logs].sort((a, b) => at(b) - at(a));
}

/* ------------------------------------------------------------------------- */
/* Step 2 (EH-23 part 2): deletes, records and edits waiting on this device   */
/* ------------------------------------------------------------------------- */

const waitingFor = (entries: readonly QueuedPetsWrite[], petId: string, test: (entry: QueuedPetsWrite) => boolean) =>
  entries.filter((entry) => entry.kind === 'action' && entry.intent.petId === petId && test(entry));

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * The ids this device has asked the server to remove from one of a pet's lists and that are
 * still waiting (`pets.log.delete` of that kind; `notes`: `pets.note.delete`): the list hides
 * them meanwhile, as the removal will (a refusal at sync is told and they come back).
 */
export function pendingDeletes(entries: readonly QueuedPetsWrite[], petId: string, kind: 'feeding-logs' | 'care-logs' | 'medication-logs' | 'weights' | 'notes'): ReadonlySet<string> {
  const ids = waitingFor(entries, petId, (entry) =>
    kind === 'notes' ? entry.capability === 'pets.note.delete' : entry.capability === 'pets.log.delete' && entry.intent.kind === kind)
    .map((entry) => str(kind === 'notes' ? entry.intent.noteId : entry.intent.logId))
    .filter((id): id is string => Boolean(id));
  return new Set(ids);
}

/** A list without the entries waiting to be removed. */
export function withoutDeleted<T extends { id: string }>(logs: readonly T[], deleted: ReadonlySet<string>): T[] {
  return deleted.size === 0 ? (logs as T[]) : logs.filter((log) => !deleted.has(log.id));
}

/** This pet's one-off doses waiting on this device, as the dose record the server will write, marked `pending`. */
export function pendingOneOffDoseLogs(entries: readonly QueuedPetsWrite[], petId: string) {
  return waitingFor(entries, petId, (entry) => entry.capability === 'pets.dose.oneOff').map((entry) => ({
    // The record's id is the dose log id of the opId (`doseLogId`): the server's copy replaces it.
    id: entry.serverOpId,
    oneOff: true as const,
    date: timeOf(entry, 'givenAt'),
    medication: str(entry.intent.medication) ?? '',
    dosage: str(entry.intent.dosage) ?? '',
    notes: str(entry.intent.notes) ?? '',
    loggedByUid: entry.uid,
    loggedByName: displayOf(entry).byName ?? 'You',
    pending: true as const,
  }));
}

/** This pet's weighings waiting on this device (the server writes them under the opId), marked `pending`. */
export function pendingWeights(entries: readonly QueuedPetsWrite[], petId: string) {
  return waitingFor(entries, petId, (entry) => entry.capability === 'pets.weight.add').map((entry) => ({
    id: entry.serverOpId,
    value: typeof entry.intent.value === 'number' ? entry.intent.value : 0,
    unit: entry.intent.unit === 'lb' ? ('lb' as const) : ('kg' as const),
    // An earlier day is noon of it on the server; shown here at the day the form chose.
    date: typeof entry.intent.day === 'string' ? new Date(`${entry.intent.day}T12:00:00`) : new Date(entry.createdAt),
    loggedAt: null,
    loggedByUid: entry.uid,
    loggedByName: displayOf(entry).byName ?? 'You',
    pending: true as const,
  }));
}

/** This pet's notes (entries or pinned facts) waiting on this device, marked `pending`. */
export function pendingNotes(entries: readonly QueuedPetsWrite[], petId: string) {
  return waitingFor(entries, petId, (entry) => entry.capability === 'pets.note.add').map((entry) => {
    const pinned = entry.intent.pinned === true;
    const at = typeof entry.intent.day === 'string' ? new Date(`${entry.intent.day}T12:00:00`) : new Date(entry.createdAt);
    return {
      id: entry.serverOpId,
      text: (str(entry.intent.text) ?? '').trim(),
      tag: (str(entry.intent.tag) as never) ?? null,
      pinned,
      pinnedAt: pinned ? new Date(entry.createdAt) : null,
      date: at,
      loggedAt: null,
      loggedByUid: entry.uid,
      loggedByName: displayOf(entry).byName ?? 'You',
      editedAt: null,
      editedByName: null,
      pending: true as const,
    };
  });
}

/**
 * Notes as shown while this device's edits, pins and unpins of them wait: an edit's text and
 * tag in place, and every such note marked `pending` (a pin or unpin moves it between the
 * lists once the server has it).
 */
export function withNoteChanges<T extends { id: string; text: string; tag: unknown }>(notes: readonly T[], entries: readonly QueuedPetsWrite[], petId: string): T[] {
  const changes = waitingFor(entries, petId, (entry) => entry.capability === 'pets.note.editPinned' || entry.capability === 'pets.note.pin' || entry.capability === 'pets.note.unpin');
  if (changes.length === 0) return notes as T[];
  const byNote = new Map<string, QueuedPetsWrite[]>();
  for (const entry of changes) {
    const id = str(entry.intent.noteId);
    if (id) byNote.set(id, [...(byNote.get(id) ?? []), entry]);
  }
  return notes.map((note) => {
    const waiting = byNote.get(note.id);
    if (!waiting) return note;
    const edit = [...waiting].reverse().find((entry) => entry.capability === 'pets.note.editPinned');
    return {
      ...note,
      ...(edit ? { text: (str(edit.intent.text) ?? note.text).trim(), tag: str(edit.intent.tag) ?? null } : {}),
      pending: true as const,
    };
  });
}
