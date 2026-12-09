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
import { entryResults, saveTargetOf, typedEntriesOf, type TypedAddEntry } from './typed-add';
import type { SettledState } from './save-status';
import { itemIntentOf, retryAfterTargetChanged, saveStateOf, settledOf, type ItemRef } from './item-intents';

export { itemIntentOf, retryAfterTargetChanged, saveStateOf, settledOf, type ItemRef };

/** The refusal code of an answer, if it was refused. */
export const refusalOf = (answer: { state: string; code?: PersonalScanRefusal }): PersonalScanRefusal | null =>
  answer.state === 'refused' && answer.code ? answer.code : null;

export function tickItem(session: ScannerSession, target: ItemRef, opId: string): Promise<ScannerAnswer<TickResult>> {
  return runScannerIntent<TickResult>({ session, capability: 'shopping.tick', ...itemIntentOf(target), opId });
}

/**
 * The Undo of the tick `opId`: removed from this device if it was never sent, else sent.
 * `target`: the ticked item, kept on this device so a reload still shows the Undo pending.
 */
export function undoTickItem(session: ScannerSession, opId: string, target?: UndoTarget): Promise<UndoAnswer> {
  return undoScannerIntent({ session, capability: 'shopping.tick', opId, ...(target ? { meta: { ...target } } : {}) });
}

/** An Undo's item, kept on this device only (`meta`), for the pending overlay after a reload. */
export type UndoTarget = { listId: string; itemId: string; item?: unknown };

export function untickItem(session: ScannerSession, target: ItemRef, opId: string): Promise<ScannerAnswer<UntickResult>> {
  return runScannerIntent<UntickResult>({ session, capability: 'shopping.untick', ...itemIntentOf(target), opId });
}

/** `status`: the state the sheet saw the item in (the server saves only while it still is). */
export function editItem(session: ScannerSession, target: ItemRef & { status: 'needed' | 'purchased' }, changes: { name?: string; quantity?: number; category?: string }, opId: string): Promise<ScannerAnswer<ItemEditResult>> {
  return runScannerIntent<ItemEditResult>({ session, capability: 'shopping.editItem', ...itemIntentOf(target, changes), opId });
}

export function removeItem(session: ScannerSession, target: ItemRef, opId: string): Promise<ScannerAnswer<RemoveResult>> {
  return runScannerIntent<RemoveResult>({ session, capability: 'shopping.remove', ...itemIntentOf(target), opId });
}

/**
 * The Undo of Remove `opId`: the server puts the item back as it was (removed locally if never
 * sent). `target`: the item as removed, kept on this device for the overlay after a reload.
 */
export function undoRemoveItem(session: ScannerSession, opId: string, target?: UndoTarget): Promise<UndoAnswer> {
  return undoScannerIntent({ session, capability: 'shopping.remove', opId, ...(target ? { meta: { ...target } } : {}) });
}


/**
 * A typed or quick add (`list.add`, recorded as `shopping.add`): the Shopping page's, the command
 * palette's and the share target's (with its saved link, `sourceUrl`). Live, a name nothing knows
 * is saved under Other as `pending` for the caller's batched AI call (`categorize: 'later'`); a
 * queued replay saves it as `fallback`.
 */
export function addTypedItems(session: ScannerSession, input: { listId: string; entries: TypedAddEntry[]; selectedCategory?: string; barcode?: string; imageUrl?: string; sourceUrl?: string }, opId: string): Promise<ScannerAnswer<AddResult>> {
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
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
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
 * (`EntryOutcome`, add-items.ts), so the dialog, the quick-add bar, the command palette and the
 * share target report it as before: one
 * intent for the whole submission (`addTypedItems`); `saved` once the server answered,
 * `stored-locally` while it waits in the queue on this device, `sending` while it is held by
 * this page only (`settled` gives the answer), `failed` when refused or the list is gone. An
 * entry whose chosen item changed meanwhile (`target_changed`) is sent again once with only
 * that choice dropped (it merges by name, or is a new item; the other choices stand). New items the server saved under Other
 * as `pending` get the page's batched AI call (`categorizeSavedItems`). Each saved entry names
 * where it went (`itemId`, `merged`, a merge's `editStamp` from the server's `mergeStamp`), and
 * one held by this page only gets it once its answer comes (`saveTarget`), for the command
 * palette's own Undo (QA-9).
 */
export async function addEntriesThroughServer(input: {
  session: ScannerSession;
  listId: string;
  entries: readonly AddEntry[];
  categories: readonly string[];
  selectedCategory?: string;
  barcode?: string;
  imageUrl?: string;
  /** The share target's saved link (new items only). */
  sourceUrl?: string;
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
      listId: input.listId, entries: typedEntriesOf(entries), selectedCategory: input.selectedCategory, barcode: input.barcode, imageUrl, sourceUrl: input.sourceUrl,
    }, opId).catch(() => null);
    input.onAnswer?.(opId, answer);
    return answer;
  };
  let answer = await send(input.entries, input.opId);
  let entries = input.entries;
  if (answer?.state === 'saved' && answer.data.status === 'target_changed') {
    // Only the choices the server named as changed are dropped (that entry merges by name, or
    // is a new item); every other "Increase quantity" or "Add as a new item" answer is kept.
    entries = retryAfterTargetChanged(input.entries, answer.data.itemIds);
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
    const settled = settledOf(answer, (data) => data.status === 'added').then((final) => {
      if (final === 'failed') entries.forEach((entry) => input.onLateError?.(entry.name, new TypedAddError('HomeHub refused that change.')));
      return final;
    });
    // Held by this page only: where each entry went comes with the answer (`final`), for a late Undo.
    const late = answer.final?.then((final) => (final.state === 'saved' && final.data.status === 'added' ? entryResults(entries, final.data.items, final.data.entryItemIds) : null), () => null);
    return {
      outcomes: entries.map((entry, index): EntryOutcome => ({
        entry, name: entry.name, merged: false, state, category: input.selectedCategory || 'Other', settled,
        ...(late ? { saveTarget: late.then((results) => saveTargetOf(results?.[index] ?? null)) } : {}),
      })),
      categorization: noCategorization,
    };
  }
  if (answer.data.status !== 'added') {
    const message = answer.data.status === 'gone' ? 'This list was deleted.' : 'The item it was meant for changed. Add it again.';
    return { outcomes: failedAll(new TypedAddError(message)), categorization: noCategorization };
  }
  const results = entryResults(entries, answer.data.items, answer.data.entryItemIds);
  const outcomes = entries.map((entry, index): EntryOutcome => {
    const result = results[index];
    return {
      entry,
      name: result?.name ?? entry.name,
      merged: result ? !result.created : false,
      ...(result ? { itemId: result.itemId } : {}),
      ...(result && !result.created ? { editStamp: result.mergeStamp ?? null } : {}),
      state: 'saved',
      category: result && result.created ? result.category : input.selectedCategory || 'Other',
      settled: Promise.resolve<SettledState>('saved'),
      ...(result ? { saveTarget: Promise.resolve(saveTargetOf(result)) } : {}),
    };
  });
  const toSort = answer.data.items.filter((item) => item.created && item.pendingCategory).map((item) => ({ itemId: item.itemId, name: item.name }));
  const categorization = toSort.length === 0 ? noCategorization
    : categorizeSavedItems({ householdId: input.session.householdId, listId: input.listId, categories: input.categories, items: toSort, active: input.active });
  return { outcomes, categorization };
}
