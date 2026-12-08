/**
 * The Shopping page's item writes on a phone, through the server (audit 3 EH-23): a tick and
 * its Undo, Not bought, an edit from the item sheet, Remove and its Undo, and a typed or quick
 * add. Each is one intent in the person's durable offline queue (src/lib/scanner/scanner-client.ts:
 * stored in IndexedDB first, sent with an idempotent opId, re-authorized by the server every
 * send), sent to the operation a wall tablet runs (src/app/shopping/scanner-actions.ts). The
 * screen shows the change at once through the pending overlay (pending-ops.ts); these answer
 * honestly: `saved` (the server applied it), `stored-locally` (in the queue on this device, sent
 * when the connection is back), `sending` (held by this page only), or `failed` (refused).
 */
import { runScannerIntent, undoScannerIntent, type ScannerAnswer, type UndoAnswer } from '@/lib/scanner/scanner-client';
import type { ScannerSession } from '@/lib/scanner/personal-queue';
import type { PersonalScanRefusal } from '@/lib/scanner/refusals';
import { scannerRefusalCopy } from '@/lib/scanner/copy';
import { photoUrlAcceptedOnCreate } from '@/lib/barcode/library-writes';
import type { AddResult, ItemEditResult, RemoveResult, TickResult, UntickResult } from '@/lib/server/shopping-item-operations';
import { categorizeSavedItems, type ActiveTarget, type AddEntry, type CategorizationReport, type EntryOutcome } from './add-items';
import { entryResults, typedEntriesOf, type TypedAddEntry } from './typed-add';
import type { SaveState, SettledState } from './save-status';

/** `name`: the item's name as shown, kept with the queued intent for a late notice (the server ignores it). */
export type ItemRef = { listId: string; itemId: string; name?: string };

/** An answer as the Shopping page's save states (save-status.ts). */
export function saveStateOf(answer: ScannerAnswer<unknown>): SaveState {
  if (answer.state === 'saved') return 'saved';
  if (answer.state === 'refused') return 'failed';
  return answer.durable ? 'stored-locally' : 'sending';
}

/**
 * The final answer of a queued change held only by this page (`final`); a durable one is
 * `saved` for the screen (it is on this device; a late refusal is told by the outbox).
 */
export function settledOf(answer: ScannerAnswer<unknown>): Promise<SettledState> {
  if (answer.state === 'saved') return Promise.resolve('saved');
  if (answer.state === 'refused') return Promise.resolve('failed');
  if (answer.durable || !answer.final) return Promise.resolve('saved');
  return answer.final.then((late) => (late.state === 'refused' ? 'failed' : 'saved'));
}

/** The refusal code of an answer, if it was refused. */
export const refusalOf = (answer: { state: string; code?: PersonalScanRefusal }): PersonalScanRefusal | null =>
  answer.state === 'refused' && answer.code ? answer.code : null;

export function tickItem(session: ScannerSession, target: ItemRef, opId: string): Promise<ScannerAnswer<TickResult>> {
  return runScannerIntent<TickResult>({ session, capability: 'shopping.tick', intent: { ...target }, opId });
}

/** The Undo of the tick `opId`: removed from this device if it was never sent, else sent. */
export function undoTickItem(session: ScannerSession, opId: string): Promise<UndoAnswer> {
  return undoScannerIntent({ session, capability: 'shopping.tick', opId });
}

export function untickItem(session: ScannerSession, target: ItemRef, opId: string): Promise<ScannerAnswer<UntickResult>> {
  return runScannerIntent<UntickResult>({ session, capability: 'shopping.untick', intent: { ...target }, opId });
}

/** `status`: the state the sheet saw the item in (the server saves only while it still is). */
export function editItem(session: ScannerSession, target: ItemRef & { status: 'needed' | 'purchased' }, changes: { name?: string; quantity?: number; category?: string }, opId: string): Promise<ScannerAnswer<ItemEditResult>> {
  return runScannerIntent<ItemEditResult>({ session, capability: 'shopping.editItem', intent: { ...target, ...changes }, opId });
}

export function removeItem(session: ScannerSession, target: ItemRef, opId: string): Promise<ScannerAnswer<RemoveResult>> {
  return runScannerIntent<RemoveResult>({ session, capability: 'shopping.remove', intent: { ...target }, opId });
}

/** The Undo of Remove `opId`: the server puts the item back as it was (removed locally if never sent). */
export function undoRemoveItem(session: ScannerSession, opId: string): Promise<UndoAnswer> {
  return undoScannerIntent({ session, capability: 'shopping.remove', opId });
}


/**
 * A typed or quick add (`list.add`, recorded as `shopping.add`). Live, a name nothing knows is
 * saved under Other as `pending` for this page's batched AI call (`categorize: 'later'`); a
 * queued replay saves it as `fallback`.
 */
export function addTypedItems(session: ScannerSession, input: { listId: string; entries: TypedAddEntry[]; selectedCategory?: string; barcode?: string; imageUrl?: string }, opId: string): Promise<ScannerAnswer<AddResult>> {
  return runScannerIntent<AddResult>({
    session,
    capability: 'list.add',
    intent: {
      listId: input.listId,
      entries: input.entries,
      categorize: 'later',
      ...(input.selectedCategory ? { selectedCategory: input.selectedCategory } : {}),
      ...(input.barcode ? { barcode: input.barcode } : {}),
      ...(input.imageUrl ? { imageUrl: input.imageUrl } : {}),
    },
    opId,
  });
}

/** A refused or not-applied typed add, as the error the add path reports. */
export class TypedAddError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TypedAddError';
  }
}

/**
 * A typed or quick add through the server (EH-23), in the add path's own outcome shape
 * (`EntryOutcome`, add-items.ts), so the dialog and the quick-add bar report it as before: one
 * intent for the whole submission (`addTypedItems`); `saved` once the server answered,
 * `stored-locally` while it waits in the queue on this device, `sending` while it is held by
 * this page only (`settled` gives the answer), `failed` when refused or the list is gone. An
 * entry whose chosen item changed meanwhile (`target_changed`) is sent again once, as an
 * ordinary add (it merges by name, or is a new item). New items the server saved under Other
 * as `pending` get the page's batched AI call (`categorizeSavedItems`).
 */
export async function addEntriesThroughServer(input: {
  session: ScannerSession;
  listId: string;
  entries: readonly AddEntry[];
  categories: readonly string[];
  selectedCategory?: string;
  barcode?: string;
  imageUrl?: string;
  active: () => ActiveTarget;
  opId: string;
  /** Called with each opId before it is sent (the pending overlay shows it). */
  onSend?: (opId: string, entries: readonly AddEntry[]) => void;
  /** Called with each answer (the pending overlay settles or drops it). */
  onAnswer?: (opId: string, answer: ScannerAnswer<AddResult> | null) => void;
  /** A change still pending here that was refused later. */
  onLateError?: (name: string, error: unknown) => void;
}): Promise<{ outcomes: EntryOutcome[]; categorization: Promise<CategorizationReport> }> {
  const imageUrl = input.imageUrl && photoUrlAcceptedOnCreate(input.session.householdId, input.imageUrl) ? input.imageUrl : undefined;
  const send = async (entries: readonly AddEntry[], opId: string) => {
    input.onSend?.(opId, entries);
    const answer = await addTypedItems(input.session, {
      listId: input.listId, entries: typedEntriesOf(entries), selectedCategory: input.selectedCategory, barcode: input.barcode, imageUrl,
    }, opId).catch(() => null);
    input.onAnswer?.(opId, answer);
    return answer;
  };
  let answer = await send(input.entries, input.opId);
  let entries = input.entries;
  if (answer?.state === 'saved' && answer.data.status === 'target_changed') {
    entries = input.entries.map((entry) => ({ ...entry, mergeTargetId: undefined }));
    answer = await send(entries, crypto.randomUUID());
  }
  const failedAll = (error: unknown): EntryOutcome[] => entries.map((entry) => ({
    entry, name: entry.name, merged: false, state: 'failed', category: input.selectedCategory || 'Other', error, settled: Promise.resolve<SettledState>('failed'),
  }));
  const noCategorization = Promise.resolve<CategorizationReport>({ requested: 0, applied: [], unavailable: [], unconfirmed: [] });
  if (!answer) return { outcomes: failedAll(new TypedAddError('HomeHub could not answer just now. Try again in a moment.')), categorization: noCategorization };
  if (answer.state === 'refused') return { outcomes: failedAll(new TypedAddError(scannerRefusalCopy(answer.code))), categorization: noCategorization };
  if (answer.state === 'queued') {
    const state = saveStateOf(answer);
    const settled = settledOf(answer).then((final) => {
      if (final === 'failed') entries.forEach((entry) => input.onLateError?.(entry.name, new TypedAddError('HomeHub refused that change.')));
      return final;
    });
    return {
      outcomes: entries.map((entry) => ({ entry, name: entry.name, merged: false, state, category: input.selectedCategory || 'Other', settled })),
      categorization: noCategorization,
    };
  }
  if (answer.data.status !== 'added') {
    const message = answer.data.status === 'gone' ? 'This list was deleted.' : 'The item it was meant for changed. Add it again.';
    return { outcomes: failedAll(new TypedAddError(message)), categorization: noCategorization };
  }
  const results = entryResults(entries, answer.data.items);
  const outcomes = entries.map((entry, index): EntryOutcome => {
    const result = results[index];
    return {
      entry,
      name: result?.name ?? entry.name,
      merged: result ? !result.created : false,
      ...(result ? { itemId: result.itemId } : {}),
      state: 'saved',
      category: result && result.created ? result.category : input.selectedCategory || 'Other',
      settled: Promise.resolve<SettledState>('saved'),
      ...(result ? { saveTarget: Promise.resolve({ itemId: result.itemId, merged: !result.created }) } : {}),
    };
  });
  const toSort = answer.data.items.filter((item) => item.created && item.pendingCategory).map((item) => ({ itemId: item.itemId, name: item.name }));
  const categorization = toSort.length === 0 ? noCategorization
    : categorizeSavedItems({ householdId: input.session.householdId, listId: input.listId, categories: input.categories, items: toSort, active: input.active });
  return { outcomes, categorization };
}
