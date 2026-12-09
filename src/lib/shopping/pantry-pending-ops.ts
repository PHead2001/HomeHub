/**
 * The Pantry page's own writes still on their way to the server (audit 3 EH-23), laid over the
 * live pantry so a tap shows at once. A phone's Used one, One more, Out of this, Add Item, edits,
 * moves, deletes and their Undo go through the personal offline queue to the operations a wall
 * tablet runs (src/lib/shopping/personal-pantry-ops.ts); Firestore's own latency compensation no
 * longer shows them early, so this overlay does, and marks each touched batch `pendingSync`
 * (honest: "not on the server yet") until the live listener shows the server's write.
 *
 * Whether the server has an op decides how it is laid over. The queue knows an op was never sent
 * (`unsent`: a queue read found it never sent, and this tab has not marked it in flight since,
 * `wasSentHere`): the server cannot have it, so it is applied unconditionally, in queue order,
 * as what it does (a count as its delta on the count as laid over so far, an edit as its fields,
 * an add as a pending batch), whatever another member changed meanwhile, and it is never "shown".
 * While it stays unsent each queue read refreshes what it will be recognised by once sent
 * (`rebaseUnsent`: a count's `base`, an add's `baseline` and `ahead`), so a change by
 * another member, or a cancelled earlier change, never leaves it stale.
 * An op that may have reached the server (being sent, sent without an answer, or answered) is
 * recognised in the listener by what it did, since pantry documents carry no opId:
 * - a count change applies only while the batch, as laid over so far, still holds its `base`;
 *   once the listener shows the server's write the count differs (never counted twice);
 * - a move applies while the batch is elsewhere; a delete hides the batches; an answered edit
 *   until the batch has a write at or after the edit's own (`at`), an unanswered one while the
 *   batch does not hold its fields (or, for an edit that changed more than the count, its other
 *   fields: someone's later Used one does not undo it) (`planBatchEdit`: an older count above
 *   10,000 keeps the remainder there and shows the rest as pending batches);
 * - Out of this (`empty`) sets the batch to 0 whatever its count, as the server does;
 * - an answered add once every batch it wrote has a write at or after the add's own (`at`, the
 *   server's stamp); without the answer, once the product grew since its `baseline` by its
 *   packages on top of this page's earlier adds of the product still pending then (`ahead`).
 * That inference is the one window left: an op sent but not answered yet, bounded by the answer
 * and `ANSWERED_GRACE_MS` after it.
 * An op leaves the overlay when it was refused (at once), when the listener shows it, or
 * `ANSWERED_GRACE_MS` after it left the queue without either. After a reload the ops are
 * rebuilt from the queue (`pantryOpFromQueued`: the bases kept on this device, `meta`).
 * Pure; unit tested in tests/unit/pantry-pending-ops.test.ts.
 */
import { ANSWERED_GRACE_MS } from './pending-ops';
import { itemNameKey } from './items';
import { clampPantryName, pantryBatchFields, planBatchEdit, type PantryBatch, type PantryBatchInput } from './pantry-batches';

export { ANSWERED_GRACE_MS };

/** `ids` in parts of at most `size` (pure): bulk actions are sent in parts the server accepts. */
export const inParts = <T,>(ids: readonly T[], size: number): T[][] => {
  const parts: T[][] = [];
  for (let start = 0; start < ids.length; start += size) parts.push(ids.slice(start, start + size));
  return parts;
};

export type CountChange = { itemId: string; delta: number; base: number };

/**
 * Out of this as the server ran it (its answer's `batches`, each batch's count before): what it
 * took, so its Undo shows and keeps what the server will put back (Codex review, PR 364).
 */
export const emptiedChangesOf = (batches: ReadonlyArray<{ itemId: string; before: number }>): CountChange[] =>
  batches.map(({ itemId, before }) => ({ itemId, delta: -before, base: before }));

/**
 * What a sent count change took, as best known when its Undo is pressed: the server's answer
 * (`answered`), else the pending op (an Out of this rebased on the count while it waited), else
 * the change as made.
 */
export function takenChangesOf(sent: { opId: string; changes: CountChange[]; answered?: boolean }, ops: readonly TrackedPantryOp[]): CountChange[] {
  if (sent.answered) return sent.changes;
  const tracked = ops.find((entry) => entry.op.key === sent.opId)?.op;
  return tracked?.kind === 'count' ? tracked.changes : sent.changes;
}

/** The fields an edit changes besides the count, as the batch held them when the edit was made. */
export type EditBefore = Pick<PantryBatch, 'name' | 'location' | 'unit' | 'packageSize' | 'expiryDate'>;

export type PantryPendingOp =
  /**
   * `reverses`: the key of the count change this Undo takes back. `empty`: Out of this, which the
   * server runs as "set to 0" whatever the count then (its delta is only what it took when made).
   */
  | { kind: 'count'; key: string; changes: CountChange[]; reverses?: string; empty?: true }
  | { kind: 'move'; key: string; itemIds: string[]; location: PantryBatch['location'] }
  | { kind: 'delete'; key: string; itemIds: string[] }
  /** `before`: the batch's other fields when it was made; `at`: the server's stamp of the write, once answered. */
  | { kind: 'edit'; key: string; itemId: string; input: PantryBatchInput; baseUpdatedAtMs: number | null; before?: EditBefore; at?: number }
  /**
   * `baseline`: the product's batches (id and count) when it was made; `ahead`: the packages of
   * this page's earlier adds of the product not yet in the listener then (they grow the same
   * baseline first); `itemIds`: the server's answer.
   */
  | { kind: 'add'; key: string; input: PantryBatchInput; baseline?: AddBaseline; ahead?: number; itemIds?: string[]; at?: number };

export type AddBaseline = Array<{ id: string; packages: number }>;

/** `unsent`: a queue read found it never sent (the server cannot have it; see the header). */
export type TrackedPantryOp = { op: PantryPendingOp; phase: 'storing' | 'queued' | 'answered'; answeredAt?: number; unsent?: boolean };

/** The id of a pending new batch (never a Firestore id). */
export const pendingBatchId = (key: string): string => `pending-${key}`;

const productKeyOf = (input: Pick<PantryBatchInput, 'name' | 'location'>) => `${itemNameKey(clampPantryName(input.name))}|${input.location}`;
const batchProductKey = (batch: Pick<PantryBatch, 'nameKey' | 'location'>) => `${batch.nameKey}|${batch.location}`;

/** The ids among `ids` that are adds not yet saved (pending rows): they cannot be deleted until the server has them. */
export const stillSavingAmong = (ids: readonly string[], shown: readonly PantryBatch[]): string[] =>
  ids.filter((id) => shown.some((batch) => batch.id === id && batch.pendingRow));

/** The baseline of an add made now: the live batches of its product (never this page's pending rows). */
export const addBaselineOf = (batches: readonly PantryBatch[], input: Pick<PantryBatchInput, 'name' | 'location'>): AddBaseline => {
  const key = productKeyOf(input);
  return batches.filter((batch) => !batch.pendingRow && batchProductKey(batch) === key).map((batch) => ({ id: batch.id, packages: batch.packages }));
};

const mark = (batch: PantryBatch, patch: Partial<PantryBatch>): PantryBatch => ({ ...batch, ...patch, pendingSync: true });

/** Whether the live batches show `op` (or can never show it: its batches are gone). */
export function pantryOpShown(op: PantryPendingOp, batches: readonly PantryBatch[]): boolean {
  const byId = new Map(batches.map((batch) => [batch.id, batch]));
  switch (op.kind) {
    case 'count':
      return op.changes.every(({ itemId, base }) => {
        const batch = byId.get(itemId);
        return !batch || batch.packages !== base;
      });
    case 'move':
      return op.itemIds.every((id) => {
        const batch = byId.get(id);
        return !batch || batch.location === op.location;
      });
    case 'delete':
      return op.itemIds.every((id) => !byId.has(id));
    case 'edit': {
      const batch = byId.get(op.itemId);
      if (!batch) return true;
      // Answered: written at `at` (the server's stamp), so a batch written at or after it has it,
      // whatever was used or added since (Codex review, PR 364).
      if (op.at !== undefined) return (batch.updatedAtMs ?? -Infinity) >= op.at;
      // Not answered yet: by the edit's own fields, never by "something wrote the batch" (another
      // edit may have). A count changed since by someone else does not hide an edit that changed
      // another field: those fields alone show it.
      const fields = planBatchEdit(op.input).fields;
      if (holdsEdit(batch, fields)) return true;
      return !!op.before && !holdsOtherFields(op.before, fields) && holdsOtherFields(batch, fields);
    }
    case 'add': {
      // The server's answer names the batches it wrote: all of them must be in the listener.
      if (op.itemIds && !op.itemIds.every((id) => byId.has(id))) return false;
      // Answered: written at `at` (the server's stamp), so a batch written at or after it has it,
      // however much was used since (Codex review, PR 364).
      if (op.itemIds && op.at !== undefined) return op.itemIds.every((id) => (byId.get(id)?.updatedAtMs ?? -Infinity) >= op.at!);
      if (!op.baseline) return !!op.itemIds;
      // Existence alone never proves it (a batch merged into was there before the add), and the
      // product's growth since the baseline is shared by every add made against it: this add is
      // shown only once the product grew by its packages on top of the earlier adds still
      // pending when it was made (`ahead`) (Codex review, PR 364).
      return productGrowth(op, batches) >= (op.ahead ?? 0) + pantryBatchFields(op.input).packages;
    }
  }
}

const holdsOtherFields = (batch: EditBefore, fields: ReturnType<typeof pantryBatchFields>): boolean =>
  batch.name === fields.name && batch.location === fields.location && batch.unit === fields.unit
  && batch.packageSize === fields.packageSize && batch.expiryDate === fields.expiryDate;
const holdsEdit = (batch: PantryBatch, fields: ReturnType<typeof pantryBatchFields>): boolean =>
  holdsOtherFields(batch, fields) && batch.packages === fields.packages;

/** What an edit made now changes besides the count: the batch's fields as shown. */
export const editBeforeOf = (batch: PantryBatch): EditBefore =>
  ({ name: batch.name, location: batch.location, unit: batch.unit, packageSize: batch.packageSize, expiryDate: batch.expiryDate });

/** How many packages the add's product gained in `batches` since the add's baseline (new batches count in full). */
function productGrowth(op: Extract<PantryPendingOp, { kind: 'add' }>, batches: readonly PantryBatch[]): number {
  const before = new Map((op.baseline ?? []).map((entry) => [entry.id, entry.packages]));
  const key = productKeyOf(op.input);
  return batches
    .filter((batch) => !batch.pendingRow && batchProductKey(batch) === key)
    .reduce((sum, batch) => sum + batch.packages - (before.get(batch.id) ?? 0), 0);
}

/**
 * The packages of this page's earlier adds of the same product that the listener does not show
 * yet (`ahead` of a new add): the product must grow by those before the new one counts as shown.
 */
export function addAheadOf(ops: readonly TrackedPantryOp[], live: readonly PantryBatch[], input: Pick<PantryBatchInput, 'name' | 'location'>): number {
  const key = productKeyOf(input);
  return ops
    .filter((tracked) => tracked.unsent || !pantryOpShown(tracked.op, live))
    .map(({ op }) => op)
    .filter((op): op is Extract<PantryPendingOp, { kind: 'add' }> => op.kind === 'add' && productKeyOf(op.input) === key)
    .reduce((sum, op) => sum + pantryBatchFields(op.input).packages, 0);
}

/** `batches` with `op` applied, each change only while it still applies (see the header). */
function applyPantryOp(batches: PantryBatch[], op: PantryPendingOp, now: Date, unsent = false): PantryBatch[] {
  switch (op.kind) {
    case 'count': {
      const changes = new Map(op.changes.map((change) => [change.itemId, change]));
      return batches.map((batch) => {
        const change = changes.get(batch.id);
        // Never sent: its delta, on whatever the count is now. Maybe sent: only on its base.
        if (!change || (!unsent && batch.packages !== change.base)) return batch;
        // Out of this empties the batch whatever its count (Codex review, PR 364).
        return mark(batch, { packages: op.empty ? 0 : Math.max(0, batch.packages + change.delta) });
      });
    }
    case 'move':
      return batches.map((batch) => (op.itemIds.includes(batch.id) && batch.location !== op.location ? mark(batch, { location: op.location }) : batch));
    case 'delete':
      return batches.filter((batch) => !op.itemIds.includes(batch.id));
    case 'edit': {
      // The server's own plan: an older count above 10,000 keeps the remainder on the batch and
      // the rest goes to new batches of the same product, shown pending (Codex review, PR 364).
      const target = batches.find((batch) => batch.id === op.itemId);
      if (!target) return batches;
      const plan = planBatchEdit(op.input);
      const edited = batches.map((batch) => (batch.id !== op.itemId ? batch : mark(batch, {
        name: plan.fields.name, nameKey: plan.fields.nameKey, location: plan.fields.location, unit: plan.fields.unit, packages: plan.fields.packages,
        packageSize: plan.fields.packageSize, expiryDate: plan.fields.expiryDate, legacy: false, needsRepair: false, repairAmount: null,
      })));
      return [...edited, ...plan.newBatches.map((fields, index) => pendingRowOf(`${pendingBatchId(op.key)}-${index + 1}`, fields, now))];
    }
    case 'add':
      return [...batches, pendingRowOf(pendingBatchId(op.key), pantryBatchFields(op.input), now)];
  }
}

const pendingRowOf = (id: string, fields: ReturnType<typeof pantryBatchFields>, now: Date): PantryBatch => ({
  id, name: fields.name, nameKey: fields.nameKey, location: fields.location, unit: fields.unit,
  packages: fields.packages, packageSize: fields.packageSize, expiryDate: fields.expiryDate, barcode: fields.barcode ?? null,
  packageText: fields.packageText ?? null, legacy: false, needsRepair: false, repairAmount: null, updatedAtMs: now.getTime(), pendingSync: true, pendingRow: true,
} as PantryBatch);

const targetsOf = (op: PantryPendingOp): string[] => {
  switch (op.kind) {
    case 'count':
      return op.changes.map((change) => change.itemId);
    case 'move':
    case 'delete':
      return op.itemIds;
    case 'edit':
      return [op.itemId];
    case 'add':
      return [];
  }
};

/**
 * The live batches with this page's pending ops laid over them, oldest first. An op the
 * listener already shows is skipped, except after an earlier op on the same batch still pending
 * (the listener's copy is from before both). A count change and its Undo both still unapplied
 * cancel out.
 */
export function overlayBatches(batches: readonly PantryBatch[], ops: readonly TrackedPantryOp[], now: Date = new Date()): PantryBatch[] {
  const waiting = new Set<string>();
  const pending = ops.filter(({ op, unsent }) => {
    const targets = targetsOf(op);
    if (!unsent && pantryOpShown(op, batches) && !targets.some((id) => waiting.has(id))) return false;
    targets.forEach((id) => waiting.add(id));
    return true;
  });
  const unapplied = new Set(pending.map(({ op }) => op.key));
  const reversed = new Set(pending.flatMap(({ op }) => (op.kind === 'count' && op.reverses && unapplied.has(op.reverses) ? [op.reverses, op.key] : [])));
  let next = [...batches];
  for (const { op, unsent } of pending) {
    if (reversed.has(op.key)) continue;
    next = applyPantryOp(next, op, now, unsent);
  }
  return next;
}

/**
 * The never-sent ops with what they will be recognised by once sent refreshed from `live` as laid
 * over by the ops ahead of them: a count's `base` (the count it now applies to), an add's
 * `baseline` and `ahead`. Ops that may have been sent keep theirs.
 */
export function rebaseUnsent(ops: readonly TrackedPantryOp[], live: readonly PantryBatch[], now: Date = new Date()): TrackedPantryOp[] {
  const next: TrackedPantryOp[] = [];
  for (const tracked of ops) {
    if (!tracked.unsent || (tracked.op.kind !== 'count' && tracked.op.kind !== 'add')) {
      next.push(tracked);
      continue;
    }
    const shown = new Map(overlayBatches(live, next, now).map((batch) => [batch.id, batch.packages]));
    const { op } = tracked;
    if (op.kind === 'count') {
      next.push({ ...tracked, op: { ...op, changes: op.changes.map((change) => {
        const base = shown.get(change.itemId) ?? change.base;
        // Out of this takes whatever is there when it runs: its delta follows the count.
        return { ...change, base, ...(op.empty ? { delta: -base } : {}) };
      }) } });
    } else if (op.kind === 'add') {
      next.push({ ...tracked, op: { ...op, baseline: addBaselineOf(live, op.input), ahead: addAheadOf(next, live, op.input) } });
    }
  }
  return next;
}

/**
 * The ops still to show after a queue read: in the queue, `queued`; one that left it is
 * `answered` from now and leaves once the listener shows it or after `ANSWERED_GRACE_MS`.
 * Ops of the queue this page has not seen yet (a reload, another tab) are added.
 */
export function reconcilePantryOps(ops: readonly TrackedPantryOp[], queued: readonly PantryPendingOp[], nowMs: number, live?: readonly PantryBatch[], unsentKeys: ReadonlySet<string> = new Set()): TrackedPantryOp[] {
  const inQueue = new Map(queued.map((op) => [op.key, op]));
  const next: TrackedPantryOp[] = [];
  const seen = new Set<string>();
  const held = new Set<string>();
  for (const tracked of ops) {
    seen.add(tracked.op.key);
    const targets = targetsOf(tracked.op);
    if (inQueue.has(tracked.op.key) || tracked.phase === 'storing') {
      next.push(inQueue.has(tracked.op.key) ? { op: tracked.op, phase: 'queued', unsent: unsentKeys.has(tracked.op.key) } : tracked);
      targets.forEach((id) => held.add(id));
      continue;
    }
    const answeredAt = tracked.phase === 'answered' && tracked.answeredAt !== undefined ? tracked.answeredAt : nowMs;
    if (nowMs - answeredAt >= ANSWERED_GRACE_MS) continue;
    if (live && pantryOpShown(tracked.op, live) && !targets.some((id) => held.has(id))) continue;
    next.push({ op: tracked.op, phase: 'answered', answeredAt });
    targets.forEach((id) => held.add(id));
  }
  for (const op of queued) if (!seen.has(op.key)) next.push({ op, phase: 'queued', unsent: unsentKeys.has(op.key) });
  return live ? rebaseUnsent(next, live, new Date(nowMs)) : next;
}

/** `ops` with any op this tab has since marked in flight no longer treated as never sent. */
export const withSendsSince = (ops: readonly TrackedPantryOp[], sentHere: (key: string) => boolean): TrackedPantryOp[] =>
  ops.some((tracked) => tracked.unsent && sentHere(tracked.op.key)) ? ops.map((tracked) => (tracked.unsent && sentHere(tracked.op.key) ? { ...tracked, unsent: false } : tracked)) : [...ops];

type QueuedLike = { opId: string; serverOpId: string; kind: 'action' | 'undo'; capability: string; intent: Readonly<Record<string, unknown>>; meta?: Readonly<Record<string, unknown>> };

const ids = (value: unknown): string[] | null => (Array.isArray(value) && value.every((id) => typeof id === 'string') ? value as string[] : null);
const changesOf = (value: unknown): CountChange[] | null => {
  if (!Array.isArray(value)) return null;
  const changes = (value as Array<Record<string, unknown>>).filter((entry) => typeof entry?.itemId === 'string' && typeof entry.delta === 'number' && typeof entry.base === 'number');
  return changes.length === value.length && changes.length > 0 ? changes as CountChange[] : null;
};
const inputOf = (value: Readonly<Record<string, unknown>>): PantryBatchInput | null => {
  if (typeof value.name !== 'string' || typeof value.location !== 'string' || typeof value.unit !== 'string' || typeof value.packages !== 'number') return null;
  return {
    name: value.name, location: value.location as PantryBatchInput['location'], unit: value.unit as PantryBatchInput['unit'], packages: value.packages,
    packageSize: typeof value.packageSize === 'number' ? value.packageSize : null,
    expiryDate: typeof value.expiryDate === 'string' ? value.expiryDate : null,
    barcode: typeof value.barcode === 'string' ? value.barcode : null,
    ...(typeof value.packageText === 'string' ? { packageText: value.packageText } : {}),
  };
};

/**
 * The overlay op of a queued Pantry page entry (another kind: null). A count change's bases and
 * an edit's base were kept on this device (`meta`); an entry without them (an older one) shows
 * nothing, as the listener has it.
 */
export function pantryOpFromQueued(entry: QueuedLike): PantryPendingOp | null {
  const meta = entry.meta ?? {};
  const key = entry.opId;
  switch (entry.capability) {
    case 'pantry.useOne':
    case 'pantry.addOne':
    case 'pantry.outOf':
    case 'pantry.useUp.undo':
    case 'pantry.restock.undo':
    case 'pantry.outOf.undo': {
      const changes = changesOf(meta.changes);
      if (!changes) return null;
      return { kind: 'count', key, changes, ...(entry.kind === 'undo' ? { reverses: entry.serverOpId } : {}), ...(entry.capability === 'pantry.outOf' ? { empty: true as const } : {}) };
    }
    case 'pantry.move': {
      const itemIds = ids(entry.intent.itemIds);
      const location = entry.intent.location;
      return itemIds && (location === 'Pantry' || location === 'Fridge' || location === 'Freezer') ? { kind: 'move', key, itemIds, location } : null;
    }
    case 'pantry.delete': {
      const itemIds = ids(entry.intent.itemIds);
      return itemIds ? { kind: 'delete', key, itemIds } : null;
    }
    case 'pantry.edit': {
      const input = inputOf(entry.intent);
      if (!input || typeof entry.intent.itemId !== 'string' || !('baseUpdatedAtMs' in meta)) return null;
      const before = meta.before && typeof meta.before === 'object' ? meta.before as EditBefore : undefined;
      return { kind: 'edit', key, itemId: entry.intent.itemId, input, baseUpdatedAtMs: typeof meta.baseUpdatedAtMs === 'number' ? meta.baseUpdatedAtMs : null, ...(before ? { before } : {}) };
    }
    case 'pantry.add': {
      const input = inputOf(entry.intent);
      if (!input) return null;
      const baseline = Array.isArray(meta.baseline) ? meta.baseline as AddBaseline : undefined;
      const ahead = typeof meta.ahead === 'number' && meta.ahead > 0 ? meta.ahead : undefined;
      return { kind: 'add', key, input, ...(baseline ? { baseline } : {}), ...(ahead ? { ahead } : {}) };
    }
    default:
      return null;
  }
}
