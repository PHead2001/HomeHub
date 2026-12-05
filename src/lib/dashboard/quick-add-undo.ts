/**
 * Undo for quick-add saves (QA-9): what a member may take back, decided the same way
 * on the server (`src/lib/server/quick-add-undo.ts`) and in tests. Pure.
 *
 * The toast offers Undo for 10 seconds (16.3: one Undo window everywhere). The server
 * accepts it for a minute after the document was created (a slow network still
 * lands), only from the member who added it, and only while nobody has changed it
 * in a way Undo would lose: this is the narrow permission that lets a member without
 * `shopping.delete` remove an item they added a moment ago.
 */
export const QUICK_ADD_UNDO_MS = 10_000;
export const QUICK_ADD_UNDO_GRACE_MS = 60_000;

/**
 * One saved entry to take back: the created item, or the still-needed item it merged
 * into. A merge carries the item's edit stamp as the merge read it (`editStamp`), so an
 * edit made since keeps the item as it is.
 */
export type ItemUndo = { itemId: string; merged: boolean; quantity: number; editStamp?: string | null };

/**
 * An item's `editedAt` as an exact, SDK-independent key ("seconds.nanoseconds"; the
 * client and Admin SDKs round `toMillis` differently); null without one.
 */
export function editStampOf(value: unknown): string | null {
  const stamp = value as { seconds?: unknown; nanoseconds?: unknown } | null | undefined;
  if (!stamp || typeof stamp !== 'object' || typeof stamp.seconds !== 'number' || typeof stamp.nanoseconds !== 'number') return null;
  return `${stamp.seconds}.${stamp.nanoseconds}`;
}

/**
 * The version of a merge target that its Undo checks: the item's edit stamp, its restore
 * (`restoreOpId`: a delete and restore makes a new document without the edit stamp) and its
 * last tick (`purchaseOpId`). Null when it has none of them. Any change since the merge read
 * it makes Undo keep the item as it is.
 */
export function mergeStampOf(value: object | undefined): string | null {
  if (!value) return null;
  const data = value as { editedAt?: unknown; restoreOpId?: unknown; purchaseOpId?: unknown };
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const parts = [editStampOf(data.editedAt) ?? '', text(data.restoreOpId), text(data.purchaseOpId)];
  return parts.some((part) => part !== '') ? parts.join('|') : null;
}

/** The server's cap per undo request; the client sends larger saves in batches (`chunkItemUndos`). */
export const MAX_ITEM_UNDOS = 20;

export type ItemUndoPlan =
  | { action: 'delete' }
  | { action: 'decrement'; by: number }
  | { action: 'keep'; reason: 'gone' | 'not-yours' | 'too-late' | 'bought' | 'changed' };

/**
 * What undoing one entry does. A created item is deleted when the member added it,
 * it is still needed and it is younger than the grace window; if someone merged
 * more into it since, only this entry's quantity comes off. A merge takes its
 * quantity back off while more than that remains, unless someone edited, restored or
 * ticked the item since the merge (`mergeStampOf` differs from what the merge read). A created item someone edited
 * since (the item sheet's `editedByUid`/`editedAt`) or ticked (`purchaseOpId`,
 * which an un-tick leaves) or deleted and restored (`restoredAt`/`restoreOpId`) stays:
 * Undo never erases another change. The automatic
 * category answer carries no such stamp, so it does not block Undo.
 */
export function itemUndoPlan(
  current: {
    exists: boolean; addedByUid?: unknown; status?: unknown; quantity?: unknown; createdMs?: number | null;
    editedByUid?: unknown; editedAt?: unknown; purchaseOpId?: unknown; restoredAt?: unknown; restoreOpId?: unknown;
  },
  request: ItemUndo,
  uid: string,
  nowMs: number,
): ItemUndoPlan {
  if (!current.exists) return { action: 'keep', reason: 'gone' };
  if (current.status !== 'needed') return { action: 'keep', reason: 'bought' };
  const quantity = typeof current.quantity === 'number' && Number.isFinite(current.quantity) ? current.quantity : 1;
  if (request.merged) {
    if (mergeStampOf(current) !== (request.editStamp ?? null)) return { action: 'keep', reason: 'changed' };
    return quantity > request.quantity ? { action: 'decrement', by: request.quantity } : { action: 'keep', reason: 'changed' };
  }
  if (current.addedByUid !== uid) return { action: 'keep', reason: 'not-yours' };
  if (typeof current.createdMs !== 'number' || nowMs - current.createdMs > QUICK_ADD_UNDO_GRACE_MS) return { action: 'keep', reason: 'too-late' };
  if (present(current.editedByUid) || present(current.editedAt) || present(current.purchaseOpId)) return { action: 'keep', reason: 'changed' };
  // Deleted and restored since (a restore keeps `addedByUid` and makes a new document): the restore stays.
  if (present(current.restoredAt) || present(current.restoreOpId)) return { action: 'keep', reason: 'changed' };
  if (quantity > request.quantity) return { action: 'decrement', by: request.quantity };
  return quantity === request.quantity ? { action: 'delete' } : { action: 'keep', reason: 'changed' };
}

const present = (value: unknown) => value !== undefined && value !== null;

export type ChoreUndoPlan = { action: 'delete' } | { action: 'keep'; reason: 'gone' | 'not-yours' | 'too-late' | 'done' | 'not-quick' | 'changed' };

/**
 * A one-time chore the member just added comes back out while nobody has touched
 * it: its last update is its creation (`unchangedSinceCreated`: the document's update time
 * equals its create time exactly, at Firestore's microsecond precision, as Maintenance's log
 * Undo decides; whole milliseconds could hide an edit made in the same millisecond), so a
 * reassignment, a new due date, a ticked step or a completion all keep it.
 */
export function choreUndoPlan(
  current: { exists: boolean; createdByUid?: unknown; sourceType?: unknown; isCompleted?: unknown; createdMs?: number | null; unchangedSinceCreated?: boolean | null },
  uid: string,
  nowMs: number,
): ChoreUndoPlan {
  if (!current.exists) return { action: 'keep', reason: 'gone' };
  if (current.sourceType !== 'temporary') return { action: 'keep', reason: 'not-quick' };
  if (current.createdByUid !== uid) return { action: 'keep', reason: 'not-yours' };
  if (current.isCompleted === true) return { action: 'keep', reason: 'done' };
  if (typeof current.createdMs !== 'number' || nowMs - current.createdMs > QUICK_ADD_UNDO_GRACE_MS) return { action: 'keep', reason: 'too-late' };
  if (current.unchangedSinceCreated !== true) return { action: 'keep', reason: 'changed' };
  return { action: 'delete' };
}

/** Validates the client's undo request: at most `MAX_ITEM_UNDOS` entries, real ids, positive whole quantities. */
export function parseItemUndos(value: unknown): ItemUndo[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ITEM_UNDOS) return null;
  const out: ItemUndo[] = [];
  for (const entry of value) {
    const candidate = entry as Partial<ItemUndo> | null;
    if (!candidate || !isDocId(candidate.itemId) || typeof candidate.merged !== 'boolean') return null;
    if (typeof candidate.quantity !== 'number' || !Number.isInteger(candidate.quantity) || candidate.quantity < 1 || candidate.quantity > 999) return null;
    const stamp = candidate.editStamp ?? null;
    if (stamp !== null && (typeof stamp !== 'string' || stamp.length > 400)) return null;
    out.push({ itemId: candidate.itemId, merged: candidate.merged, quantity: candidate.quantity, editStamp: stamp });
  }
  return out;
}

/** A Firestore document id a client may name. */
export const isDocId = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 1500 && !value.includes('/') && value !== '.' && value !== '..' && !/^__.*__$/.test(value);

/**
 * A save can hold more entries than one request may undo (the preview's Split has
 * no limit), so the client sends them in batches of `MAX_ITEM_UNDOS`.
 */
export function chunkItemUndos(items: readonly ItemUndo[], size = MAX_ITEM_UNDOS): ItemUndo[][] {
  const chunks: ItemUndo[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

/** What the member is told after a shopping or chore Undo that kept something; null when all of it was taken back. */
export function undoKeptToast(result: { undone: number; kept: number }, what: 'items' | 'chore', name = ''): { title: string; description: string } | null {
  if (result.kept === 0) return null;
  if (what === 'chore') return { title: "Can't undo", description: `${name || 'The chore'} was completed or changed since, so it stays.` };
  return result.undone === 0
    ? { title: "Can't undo", description: 'Someone bought or changed them since, so they stay.' }
    : { title: 'Partly undone', description: 'Someone bought or changed some of them, so those stay.' };
}

/** The answer of Maintenance's log Undo (`LogUndoResult`), as the palette reads it. */
export type MaintenanceLogUndo =
  | { status: 'undone'; kept: Array<{ field: string; value: unknown }> }
  | { status: 'already_undone' }
  | { status: 'expired' }
  | { status: 'has_attachments' }
  | { status: 'changed' };

/**
 * What a quick-add maintenance Undo tells the member: a refusal is never shown as
 * done, and an odometer reading raised again since stays (and says so).
 */
export function maintenanceUndoToast(result: MaintenanceLogUndo): { undone: boolean; title: string; description?: string } {
  switch (result.status) {
    case 'undone': {
      const mileage = result.kept.find((entry) => entry.field === 'currentMileage');
      const reading = typeof mileage?.value === 'number' ? `${mileage.value.toLocaleString()} miles` : null;
      return mileage
        ? { undone: true, title: 'Undone', description: `The log is removed. The odometer was changed after you logged it, so it stays${reading ? ` at ${reading}` : ' as it is now'}.` }
        : { undone: true, title: 'Undone' };
    }
    case 'already_undone': return { undone: true, title: 'Undone' };
    case 'expired': return { undone: false, title: "Can't undo", description: 'The time to undo has passed, so the log stays.' };
    case 'has_attachments': return { undone: false, title: "Can't undo", description: 'Files were attached to the log, so it stays. Remove them first to delete it.' };
    case 'changed': return { undone: false, title: "Can't undo", description: 'The log was edited or removed since, so it stays as it is.' };
  }
}

/**
 * The quick-add shopping toast's words: "Added to the list" with the entries already on
 * it, or "Saved, will sync" when some are only stored on this device. Undo is offered for
 * the entries the server confirmed (`undoNames`), even in a save that also holds queued
 * ones; then the toast says which ones Undo takes back.
 */
export function shoppingSavedCopy(input: { names: string[]; listName: string; undoNames: string[]; mergedNames: string[]; queued: boolean }) {
  const already = input.mergedNames.length > 0 ? ` Already on the list: ${input.mergedNames.join(', ')} (count raised).` : '';
  const offerUndo = input.undoNames.length > 0;
  if (!input.queued) {
    return { title: 'Added to the list', description: `${input.names.join(', ')} on ${input.listName}.${already}`, offerUndo, undoLabel: `Undo adding ${input.undoNames.join(', ')}` };
  }
  const scoped = offerUndo ? ` Undo takes back ${input.undoNames.join(', ')}.` : '';
  return {
    title: 'Saved, will sync',
    description: `${input.names.join(', ')} saved on this device for ${input.listName}; syncs when the connection is back.${scoped}`,
    offerUndo,
    undoLabel: `Undo adding ${input.undoNames.join(', ')}`,
  };
}

/**
 * One saved entry of a stacked quick add (QA-25) that Undo can take back, and until when:
 * its window starts when that entry was saved, not when the stack's toast appears.
 */
export type BatchUndoEntry = { name: string; expiresAtMs: number };

/**
 * The stack's one Undo (QA-25), in one toast: only entries whose own Undo window (as the
 * single preview offers it, counted from when each was saved) is still open at `nowMs`,
 * for the shortest time left among them, naming them when the stack also saved things
 * Undo cannot take back. Null when nothing can.
 */
export function batchUndoOffer<T extends BatchUndoEntry>(entries: readonly T[], savedCount: number, nowMs: number): { durationMs: number; note: string | null; live: T[] } | null {
  const live = entries.filter((entry) => entry.expiresAtMs - nowMs > 0);
  if (live.length === 0) return null;
  const durationMs = Math.min(...live.map((entry) => entry.expiresAtMs - nowMs));
  return { durationMs, note: live.length < savedCount ? `Undo takes back ${live.map((entry) => entry.name).join(', ')}.` : null, live };
}

/** How undoing one stacked entry ended: taken back, kept (with why), or failed (with the error). */
export type BatchUndoResult = { name: string; outcome: 'undone' } | { name: string; outcome: 'kept' | 'failed'; reason: string };

/** What the member is told after the stack's Undo: never "Undone" for what stayed. */
export function batchUndoToast(results: readonly BatchUndoResult[]): { title: string; description?: string; failed: boolean } {
  const stayed = results.filter((result): result is Extract<BatchUndoResult, { reason: string }> => result.outcome !== 'undone');
  if (stayed.length === 0) return { title: 'Undone', failed: false };
  const undone = results.length - stayed.length;
  return {
    title: undone > 0 ? 'Partly undone' : "Can't undo",
    description: stayed.map((result) => `${result.name}: ${result.reason}`).join(' '),
    failed: stayed.some((result) => result.outcome === 'failed'),
  };
}
