import 'server-only';

import { FieldValue, type DocumentReference, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { isChoreDocId } from '@/lib/chores/completion';
import { addDaysToKey } from '@/lib/chores/dates';
import { householdDayStart } from '@/lib/household-zone';
import { publicDisplayName } from '@/lib/member-directory';
import { resolveMemberAuthority } from '@/lib/member-authority';
import { isDocId } from '@functions/shared/push-media';
import { OperationError } from '@/lib/server/operation-errors';
import { isLedgerEntry, undoPlan, type OperationContext, type OperationUndoContext } from '@/lib/server/operation-context';
import { oneTimeChoreNoticeId } from '@/lib/server/chore-assignment-notice';
import type { OpLedgerEntry } from '@/lib/server/op-ledger';

// A one-time chore added at a wall tablet (docs/modules/chores/README.md, "Adding chores";
// audit 3 CH3-7, OD-9 c): `chores.create` at face level and its Undo. The chore is the one a
// phone's Add Chore (one time) writes under the rules (`sourceType: 'temporary'`, the creator
// in `createdByUid`) plus the server-only `noReward`: two faces at one tablet may be one
// person, so a chore added at face level earns nobody points, stickers or allowance until an
// adult gives it points from a personal account (`giveChorePointsAs`). Nothing here sets
// points, steps, a repeat or anything else that decides a reward. Only the name, one room,
// today or tomorrow, and an assignee are taken; any other field is refused. Naming someone
// other than the actor needs `chores.assign`, as the rules ask of a phone
// (`choreCreateAssignmentAllowed`), re-read in the transaction.

/** The longest name a tablet may give a chore (the rules allow 500; the form keeps it short). */
export const MAX_TABLET_CHORE_NAME = 120;

/** Who the chore is for: nobody (unassigned), whoever is adding it, or a named member. */
export type ChoreCreateAssignee = { kind: 'none' } | { kind: 'actor' } | { kind: 'member'; uid: string };

export type ChoreCreateInput = { task: unknown; roomId: unknown; day: unknown; assignee: unknown };

export type ChoreCreateResult =
  /** Added; `assigneeUid` '' when unassigned. */
  | { status: 'created'; choreId: string; task: string; roomId: string; day: string; assigneeUid: string; assigneeName: string }
  /** Nothing added (a recorded no-op): the room was removed, or the person can't be given chores (a kid profile, someone who left). */
  | { status: 'refused'; reason: 'room_gone' | 'not_assignable' };

export type ChoreCreateUndoResult = { status: 'undone' } | { status: 'already' } | { status: 'not_applied' };

const INPUT_KEYS = new Set(['task', 'roomId', 'day', 'assignee']);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const choresOf = (db: Firestore, householdId: string) => {
  if (!isDocId(householdId)) throw new OperationError('invalid');
  return db.collection('households').doc(householdId).collection('chores');
};

/** The intent, checked: a name, a room id or '', a day, an assignee; nothing else (no points, steps, repeat or notes). */
export function parseChoreCreate(input: unknown): { task: string; roomId: string; day: string; assignee: ChoreCreateAssignee } {
  if (!input || typeof input !== 'object') throw new OperationError('invalid');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => !INPUT_KEYS.has(key))) throw new OperationError('invalid');
  const task = typeof value.task === 'string' ? value.task.replace(/\s+/g, ' ').trim() : '';
  if (!task || task.length > MAX_TABLET_CHORE_NAME) throw new OperationError('invalid');
  const roomId = value.roomId === '' || value.roomId === null || value.roomId === undefined ? '' : value.roomId;
  if (roomId !== '' && (!isChoreDocId(roomId) || roomId === 'general')) throw new OperationError('invalid');
  if (typeof value.day !== 'string' || !DAY.test(value.day)) throw new OperationError('invalid');
  const raw = value.assignee as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') throw new OperationError('invalid');
  let assignee: ChoreCreateAssignee;
  if (raw.kind === 'none' && Object.keys(raw).length === 1) assignee = { kind: 'none' };
  else if (raw.kind === 'actor' && Object.keys(raw).length === 1) assignee = { kind: 'actor' };
  else if (raw.kind === 'member' && Object.keys(raw).length === 2 && isDocId(raw.uid) && !String(raw.uid).startsWith('device_')) assignee = { kind: 'member', uid: raw.uid as string };
  else throw new OperationError('invalid');
  return { task, roomId: roomId as string, day: value.day, assignee };
}

/**
 * The days a chore may be added for (household days): today and tomorrow. A replay from the
 * tablet's queue may also keep the day it was made for, the day before (made late at night,
 * sent in the morning): never earlier, so nothing is added already overdue by more than that.
 */
export const allowedChoreDays = (today: string, queued: boolean): string[] =>
  [...(queued ? [addDaysToKey(today, -1)] : []), today, addDaysToKey(today, 1)];

/** Noon of a household day as an ISO instant (`dueDate`; `originalDueDate` holds the day itself). */
const noonOf = (day: string, timeZone: string) => new Date(householdDayStart(timeZone, day).getTime() + 12 * 60 * 60 * 1000).toISOString();

/**
 * Adds one one-time chore as the context's actor. One transaction: the hooks' precheck (a
 * replay returns the stored answer and writes nothing), the household, the room, the actor's
 * and the assignee's memberships, then the chore with `create`, then finalize.
 */
export async function createOneTimeChoreAs(
  db: Firestore,
  householdId: string,
  input: ChoreCreateInput,
  ctx: OperationContext,
  options: { days: string[]; timeZone: string },
): Promise<ChoreCreateResult> {
  const intent = parseChoreCreate(input);
  if (!options.days.includes(intent.day)) throw new OperationError('invalid');
  const chores = choresOf(db, householdId);
  const ref = chores.doc();
  return db.runTransaction(async (tx): Promise<ChoreCreateResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) {
      if (!replay.targetPath?.startsWith(`${chores.path}/`)) throw new OperationError('conflict');
      return replay.summary.result as ChoreCreateResult;
    }
    const house = chores.parent!;
    const actorUid = ctx.actor.uid;
    const assigneeUid = intent.assignee.kind === 'none' ? '' : intent.assignee.kind === 'actor' ? actorUid : intent.assignee.uid;
    const reads: DocumentReference[] = [house, house.collection('members').doc(actorUid)];
    if (intent.roomId) reads.push(house.collection('rooms').doc(intent.roomId));
    if (assigneeUid && assigneeUid !== actorUid) reads.push(house.collection('members').doc(assigneeUid));
    const [home, actorSnap, ...rest] = await tx.getAll(...reads);
    if (!home.exists || home.get('deletingAt')) throw new OperationError('invalid');
    const roomSnap = intent.roomId ? rest.shift()! : null;
    const assigneeSnap = assigneeUid && assigneeUid !== actorUid ? rest.shift()! : actorSnap;
    const nowMs = Date.now();
    const recordNoop = (result: ChoreCreateResult) => {
      ctx.hooks?.finalize(tx, { targetPath: `${chores.path}/${ref.id}`, summary: { result, noop: true }, targetName: intent.task });
      return result;
    };
    // Someone other than the actor needs chores.assign (re-read here, as the rules read it);
    // chores.create alone covers a chore for yourself or an unassigned one.
    if (assigneeUid && assigneeUid !== actorUid) {
      const authority = resolveMemberAuthority(actorUid, actorSnap.exists ? actorSnap.data() : null, nowMs);
      if (!authority?.permissions['chores.assign']) throw new OperationError('forbidden');
    }
    if (roomSnap && !roomSnap.exists) return recordNoop({ status: 'refused', reason: 'room_gone' });
    // Up for grabs is stored as the phone stores it (CH-31: "Anyone").
    let assigneeName = 'Anyone';
    if (assigneeUid) {
      const data = assigneeSnap.exists ? assigneeSnap.data() ?? {} : null;
      // Someone else: accounts only (kid profiles are not offered as assignees yet, HO-15d), current
      // members, never guests. "For me" is the actor the gate already accepted, a kid profile
      // included, as Take makes a kid profile the assignee of the chore it takes.
      if (!data || (assigneeUid !== actorUid && (data.kind === 'identity' || data.role === 'guest' || !resolveMemberAuthority(assigneeUid, data, nowMs)))) {
        return recordNoop({ status: 'refused', reason: 'not_assignable' });
      }
      assigneeName = publicDisplayName(data.displayName);
    }
    tx.create(ref, {
      task: intent.task,
      notes: '',
      assignedToUid: assigneeUid,
      assignedToDisplayName: assigneeName,
      dueDate: noonOf(intent.day, options.timeZone),
      originalDueDate: intent.day,
      roomIds: intent.roomId ? [intent.roomId] : [],
      isCompleted: false,
      completedSubTasks: [],
      sourceType: 'temporary',
      // CH-20: a one-time chore its creator completes earns them nothing; CH-24: they may remove it while open.
      createdByUid: actorUid,
      // CH3-7: a chore added at face level earns nobody anything (two faces at one tablet may be one
      // person) until an adult gives it points from a personal account (`giveChorePointsAs`).
      noReward: true,
    });
    const result: ChoreCreateResult = { status: 'created', choreId: ref.id, task: intent.task, roomId: intent.roomId, day: intent.day, assigneeUid, assigneeName };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result }, targetName: intent.task });
    return result;
  });
}

const choreOfEntry = (db: Firestore, householdId: string, entry: OpLedgerEntry): DocumentReference => {
  const chores = choresOf(db, householdId);
  const prefix = `${chores.path}/`;
  const id = entry.targetPath?.startsWith(prefix) ? entry.targetPath.slice(prefix.length) : '';
  if (!isChoreDocId(id) || id.includes('/')) throw new OperationError('not_undoable');
  return chores.doc(id);
};

/**
 * The Undo of an added chore (`chores.create.undo`), by the original's opId: the chore is
 * removed, with its assignment notice, only while nobody has touched it since it was added
 * (its update time is its create time: no step, edit, reassignment, move or completion).
 * Anything else is `changed_since` and nothing is written.
 */
export async function undoCreateOneTimeChoreAs(db: Firestore, householdId: string, ctx: OperationUndoContext): Promise<ChoreCreateUndoResult> {
  return db.runTransaction(async (tx): Promise<ChoreCreateUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const stored = (planned.summary.result ?? {}) as { status?: unknown };
    if (stored.status !== 'created') throw new OperationError('not_undoable');
    const ref = choreOfEntry(db, householdId, planned);
    const snap = await tx.get(ref);
    const untouched = snap.exists && snap.get('isCompleted') !== true && snap.get('sourceType') === 'temporary'
      && snap.get('createdByUid') === planned.actorUid
      && Boolean(snap.updateTime && snap.createTime && snap.updateTime.isEqual(snap.createTime));
    if (!untouched) throw new OperationError('changed_since');
    const noticeId = oneTimeChoreNoticeId(ref.id, snap.data() ?? {});
    tx.delete(ref);
    if (noticeId) tx.delete(ref.parent.parent!.collection('notifications').doc(noticeId));
    ctx.hooks!.finalize(tx, { targetPath: ref.path, summary: { choreId: ref.id }, undo: 'reversed', targetName: typeof snap.get('task') === 'string' ? snap.get('task') as string : null });
    return { status: 'undone' };
  });
}

export type GiveChorePointsOutcome = { status: 'given' | 'already' | 'missing' | 'completed' };

/** Household roles that count as adults for giving a tablet-added chore points. */
const ADULT_ROLES = new Set(['owner', 'admin', 'member']);

/**
 * "Give it points" (CH3-7): an adult with `chores.edit` (the personal action checks it) removes
 * `noReward` from an open chore added at face level on a tablet, so completing it earns the usual
 * points (CH-20 still gives its creator nothing). A completed chore keeps what it earned (none);
 * a chore without the marker answers `already`. Never reachable from a tablet face.
 */
export async function giveChorePointsAs(
  db: Firestore,
  householdId: string,
  input: { choreId: unknown },
  caller: { uid: string; role: string; authorize?: (tx: Transaction) => Promise<void> },
): Promise<GiveChorePointsOutcome> {
  if (!isChoreDocId(input?.choreId)) throw new OperationError('invalid');
  if (!ADULT_ROLES.has(caller.role)) throw new OperationError('forbidden');
  const ref = choresOf(db, householdId).doc(input.choreId as string);
  return db.runTransaction(async (tx): Promise<GiveChorePointsOutcome> => {
    await caller.authorize?.(tx);
    const snap = await tx.get(ref);
    if (!snap.exists) return { status: 'missing' };
    if (snap.get('noReward') !== true) return { status: 'already' };
    if (snap.get('isCompleted') === true) return { status: 'completed' };
    tx.update(ref, { noReward: FieldValue.delete() });
    return { status: 'given' };
  });
}
