/**
 * The Pantry page's writes on a phone, through the server (audit 3 EH-23): Used one and One more on
 * the batch the page chose, Out of this, and their Undo; the Add Item form; an edit, a move and a
 * delete. Each is one intent in the person's durable offline queue
 * (src/lib/scanner/scanner-client.ts: stored in IndexedDB first, sent with an idempotent opId,
 * re-authorized by the server every send) for the operation a wall tablet's Pantry view runs
 * (src/app/shopping/scanner-actions.ts; the Add Item form's `pantry.add` and the edit form's full
 * edit are a person's only). The screen shows the change at once through the pending overlay
 * (pantry-pending-ops.ts, whose bases are kept on this device in `meta`, never sent); the
 * answers are honest: `saved` (applied), `queued` (in the queue on this device, sent when the
 * connection is back) or `refused`. Batches in the older shape and ones that need repair are
 * not sent here: the page keeps writing those under the pantry rules (`changePackagesTogether`).
 */
import { runScannerIntent, undoScannerIntent, type ScannerAnswer, type UndoAnswer } from '@/lib/scanner/scanner-client';
import type { ScannerSession } from '@/lib/scanner/personal-queue';
import type {
  PantryAddResult,
  PantryBatchRestockResult,
  PantryBatchesResult,
  PantryEditResult,
  PantryEmptyResult,
  PantryUseResult,
} from '@/lib/server/pantry-operations';
import type { ClearResult } from '@/lib/server/shopping-item-operations';
import { inParts, type AddBaseline, type CountChange, type EditBefore } from './pantry-pending-ops';
import type { PantryBatchInput } from './pantry-batches';

/** At most this many batches in one move, delete or Out of this (the server's `MAX_BATCHES_PER_ACTION`). */
export const PANTRY_BATCHES_PER_OP = 50;
/** At most this many items in one Clear purchased (the server's `MAX_CLEAR_ITEMS`). */
export const CLEAR_ITEMS_PER_OP = 200;

export { inParts };

/** The count change's device-only record: the batches' bases for the overlay after a reload, and the name for a late notice. */
const countMeta = (name: string, changes: readonly CountChange[]) => ({ name, changes: changes.map((change) => ({ ...change })) });

/** Used one on the chosen batch (`pantry.useOne`, recorded as pantry.useUp). */
export function takeOneFromBatch(session: ScannerSession, input: { name: string; change: CountChange }, opId: string): Promise<ScannerAnswer<PantryUseResult>> {
  return runScannerIntent<PantryUseResult>({ session, capability: 'pantry.useOne', intent: { itemId: input.change.itemId }, meta: countMeta(input.name, [input.change]), opId });
}

/** One more on the chosen batch (`pantry.addOne`, recorded as pantry.restock). */
export function addOneToBatch(session: ScannerSession, input: { name: string; change: CountChange }, opId: string): Promise<ScannerAnswer<PantryBatchRestockResult>> {
  return runScannerIntent<PantryBatchRestockResult>({ session, capability: 'pantry.addOne', intent: { itemId: input.change.itemId }, meta: countMeta(input.name, [input.change]), opId });
}

/** Out of this: the product's stocked batches emptied (`pantry.outOf`, at most `PANTRY_BATCHES_PER_OP`). */
export function outOfBatches(session: ScannerSession, input: { name: string; changes: CountChange[] }, opId: string): Promise<ScannerAnswer<PantryEmptyResult>> {
  return runScannerIntent<PantryEmptyResult>({
    session, capability: 'pantry.outOf', intent: { itemIds: input.changes.map((change) => change.itemId) }, meta: countMeta(input.name, input.changes), opId,
  });
}

export type CountCapability = 'pantry.useOne' | 'pantry.addOne' | 'pantry.outOf';

/**
 * The Undo of a count change by its opId: removed from this device if it was never sent, else
 * sent (the server takes it back only while nothing changed the batches since). `changes`: the
 * Undo's own bases, kept on this device for the overlay.
 */
export function undoCountChange(session: ScannerSession, capability: CountCapability, opId: string, input: { name: string; changes: CountChange[] }): Promise<UndoAnswer> {
  return undoScannerIntent({ session, capability, opId, meta: countMeta(input.name, input.changes) });
}

/** The Add Item form's stock (`pantry.add`). `baseline`: the product's batches now, kept on this device. */
export function addPantryStock(session: ScannerSession, input: PantryBatchInput, baseline: AddBaseline, opId: string, ahead = 0): Promise<ScannerAnswer<PantryAddResult>> {
  return runScannerIntent<PantryAddResult>({
    session,
    capability: 'pantry.add',
    intent: {
      name: input.name, location: input.location, unit: input.unit, packages: input.packages,
      packageSize: input.packageSize, expiryDate: input.expiryDate, ...(input.barcode ? { barcode: input.barcode } : {}),
      // One more's overflow batch is the same stock as the full one: its unresolved package goes too.
      ...(input.packageText ? { packageText: input.packageText } : {}),
    },
    meta: { name: input.name, baseline: baseline.map((entry) => ({ ...entry })), ...(ahead > 0 ? { ahead } : {}) },
    opId,
  });
}

/** The edit form's full edit (`pantry.edit`): every field of the batch as the form saved it. */
export function editPantryBatch(session: ScannerSession, input: { itemId: string; batch: PantryBatchInput; baseUpdatedAtMs: number | null; before?: EditBefore }, opId: string): Promise<ScannerAnswer<PantryEditResult>> {
  const { batch } = input;
  return runScannerIntent<PantryEditResult>({
    session,
    capability: 'pantry.edit',
    intent: {
      itemId: input.itemId, name: batch.name, location: batch.location, unit: batch.unit, packages: batch.packages,
      packageSize: batch.packageSize, expiryDate: batch.expiryDate, barcode: batch.barcode ?? null,
    },
    meta: { name: batch.name, baseUpdatedAtMs: input.baseUpdatedAtMs, ...(input.before ? { before: { ...input.before } } : {}) },
    opId,
  });
}

/** A product's batches to another shelf (`pantry.move`, at most `PANTRY_BATCHES_PER_OP`). */
export function moveBatchesTo(session: ScannerSession, input: { name: string; itemIds: string[]; location: PantryBatchInput['location'] }, opId: string): Promise<ScannerAnswer<PantryBatchesResult>> {
  return runScannerIntent<PantryBatchesResult>({ session, capability: 'pantry.move', intent: { itemIds: input.itemIds, location: input.location }, meta: { name: input.name }, opId });
}

/** Batches removed for good (`pantry.delete`, shopping.delete, at most `PANTRY_BATCHES_PER_OP`). */
export function deleteBatchesFor(session: ScannerSession, input: { name: string; itemIds: string[] }, opId: string): Promise<ScannerAnswer<PantryBatchesResult>> {
  return runScannerIntent<PantryBatchesResult>({ session, capability: 'pantry.delete', intent: { itemIds: input.itemIds }, meta: { name: input.name }, opId });
}

/** The Shopping page's Clear purchased (`shopping.clear`, shopping.delete, at most `CLEAR_ITEMS_PER_OP`). */
export function clearPurchased(session: ScannerSession, input: { listId: string; itemIds: string[] }, opId: string): Promise<ScannerAnswer<ClearResult>> {
  return runScannerIntent<ClearResult>({ session, capability: 'shopping.clear', intent: { listId: input.listId, itemIds: input.itemIds }, opId });
}
