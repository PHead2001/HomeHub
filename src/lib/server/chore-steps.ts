import 'server-only';

import { FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { isChoreDocId, stringList } from '@/lib/chores/completion';
import { isDocId } from '@functions/shared/push-media';
import { OperationError } from '@/lib/server/operation-errors';
import { isLedgerEntry, undoPlan, type OperationContext, type OperationUndoContext } from '@/lib/server/operation-context';
import type { OpLedgerEntry } from '@/lib/server/op-ledger';

// One chore step ticked or unticked through the server (docs/modules/chores/README.md,
// "Steps"; audit 3 CH3-1): a wall tablet's `chores.steps.tick` and its Undo. The write is the
// one a phone's step toggle makes under the rules (`arrayUnion` / `arrayRemove` of that step
// on `completedSubTasks`, nothing else), so two devices ticking different steps both count.
// A step tick never completes a chore and never touches its completion fields, its proof or
// its points: completing (the last open step, or Done) is `chores.complete`, which applies the
// photo proof rule (CH-30) and credits the points once. Attribution lives in the op ledger,
// never on the chore (`deviceAttribution` describes a completion).

/** The most characters a step may have (the rules bound the lists; the library editor the names). */
const MAX_STEP_LENGTH = 500;

export type StepTickResult =
  /** The step is now as asked; `completedSubTasks` is the chore's list after the write. */
  | { status: 'ticked' | 'unticked'; choreId: string; step: string; completedSubTasks: string[] }
  /** The step was already as asked: nothing was written (a recorded no-op; its Undo answers `already`). */
  | { status: 'unchanged'; choreId: string; step: string; completedSubTasks: string[] }
  /** The chore was completed meanwhile: its steps are left alone (reopen it on a phone). */
  | { status: 'completed'; choreId: string }
  /** The chore is gone, or no longer has this step (its library chore was edited). */
  | { status: 'gone'; choreId: string };

export type StepUndoResult = { status: 'undone'; completedSubTasks: string[] } | { status: 'already' } | { status: 'not_applied' };

const choresOf = (db: Firestore, householdId: string) => {
  if (!isDocId(householdId)) throw new OperationError('invalid');
  return db.collection('households').doc(householdId).collection('chores');
};

const stepOf = (value: unknown): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STEP_LENGTH) throw new OperationError('invalid');
  return value;
};

/** The step list after ticking (or unticking) `step`, in the order `arrayUnion` / `arrayRemove` leave it. */
const afterWrite = (stored: string[], step: string, done: boolean): string[] =>
  (done ? (stored.includes(step) ? stored : [...stored, step]) : stored.filter((entry) => entry !== step));

/**
 * Ticks (`done: true`) or unticks one step of an open chore as the context's actor. One
 * transaction: the hooks' precheck first (a replay returns the stored answer and writes
 * nothing), then the chore, then the write, then finalize. Every answer is recorded, a no-op
 * too (already in that state, completed meanwhile, gone), so a retry replays it and its Undo
 * never reverses a change this action did not make.
 */
export async function tickChoreStepAs(
  db: Firestore,
  householdId: string,
  input: { choreId: unknown; step: unknown; done: unknown },
  ctx: OperationContext,
): Promise<StepTickResult> {
  if (!isChoreDocId(input?.choreId)) throw new OperationError('invalid');
  if (typeof input.done !== 'boolean') throw new OperationError('invalid');
  const choreId = input.choreId;
  const step = stepOf(input.step);
  const done = input.done;
  const ref = choresOf(db, householdId).doc(choreId);
  return db.runTransaction(async (tx): Promise<StepTickResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) {
      if (replay.targetPath !== ref.path) throw new OperationError('conflict');
      return replay.summary.result as StepTickResult;
    }
    const [home, snap] = await tx.getAll(ref.parent.parent!, ref);
    if (!home.exists || home.get('deletingAt')) throw new OperationError('invalid');
    const task = typeof snap.get('task') === 'string' ? snap.get('task') as string : null;
    const record = (result: StepTickResult, noop: boolean) => {
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, ...(noop ? { noop: true } : {}) }, targetName: task });
      return result;
    };
    const steps = snap.exists ? stringList(snap.get('subTasks')) ?? [] : [];
    if (!snap.exists || !steps.includes(step)) return record({ status: 'gone', choreId }, true);
    if (snap.get('isCompleted') === true) return record({ status: 'completed', choreId }, true);
    const stored = stringList(snap.get('completedSubTasks')) ?? [];
    if (stored.includes(step) === done) return record({ status: 'unchanged', choreId, step, completedSubTasks: stored }, true);
    tx.update(ref, { completedSubTasks: done ? FieldValue.arrayUnion(step) : FieldValue.arrayRemove(step) });
    return record({ status: done ? 'ticked' : 'unticked', choreId, step, completedSubTasks: afterWrite(stored, step, done) }, false);
  });
}

/** The chore a ledger entry of `chores.steps.tick` points at. */
const choreOfEntry = (db: Firestore, householdId: string, entry: OpLedgerEntry): DocumentReference => {
  const chores = choresOf(db, householdId);
  const prefix = `${chores.path}/`;
  const id = entry.targetPath?.startsWith(prefix) ? entry.targetPath.slice(prefix.length) : '';
  if (!isChoreDocId(id) || id.includes('/')) throw new OperationError('not_undoable');
  return chores.doc(id);
};

/**
 * The Undo of a step tick (`chores.steps.tick.undo`), by the original's opId: the step goes
 * back only while the chore is still open and the step is still as this tick left it. A chore
 * completed since (its last step, Done, a phone), a step someone toggled back, or a chore
 * whose library chore dropped the step is `changed_since` and nothing is written.
 */
export async function undoTickChoreStepAs(db: Firestore, householdId: string, ctx: OperationUndoContext): Promise<StepUndoResult> {
  return db.runTransaction(async (tx): Promise<StepUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const ref = choreOfEntry(db, householdId, planned);
    const stored = (planned.summary.result ?? {}) as { status?: unknown; step?: unknown };
    if ((stored.status !== 'ticked' && stored.status !== 'unticked') || typeof stored.step !== 'string') throw new OperationError('not_undoable');
    const step = stored.step;
    const ticked = stored.status === 'ticked';
    const snap = await tx.get(ref);
    const steps = snap.exists ? stringList(snap.get('subTasks')) ?? [] : [];
    const current = snap.exists ? stringList(snap.get('completedSubTasks')) ?? [] : [];
    const unchanged = snap.exists && snap.get('isCompleted') !== true && steps.includes(step) && current.includes(step) === ticked;
    if (!unchanged) throw new OperationError('changed_since');
    tx.update(ref, { completedSubTasks: ticked ? FieldValue.arrayRemove(step) : FieldValue.arrayUnion(step) });
    ctx.hooks!.finalize(tx, { targetPath: ref.path, summary: { choreId: ref.id }, undo: 'reversed', targetName: typeof snap.get('task') === 'string' ? snap.get('task') as string : null });
    return { status: 'undone', completedSubTasks: afterWrite(current, step, !ticked) };
  });
}
