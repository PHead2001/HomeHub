import 'server-only';

import { format } from 'date-fns';
import type { DocumentSnapshot, Firestore } from 'firebase-admin/firestore';
import { assignmentNotificationId, getDeterministicNotificationId } from '@/lib/notifications';
import { resolveMemberAuthority } from '@/lib/member-authority';
import { createNoticeAs, type CreateNoticeOutcome, type NoticeFields, type NoticeSource } from '@/lib/server/notices';
import type { TxAuthorityCheck } from '@/lib/server/operation-context';
import { assigneeEmailOf, assigneeUidOf } from '../../../functions/src/shared/assignee';
import type { HouseholdPermission } from '@/lib/types';
import { MAX_ASSIGNMENT_NOTICE_TEMPLATES as MAX_TEMPLATES } from '@/lib/chores/notice-outbox';

/**
 * "New chore assigned" notices, created by the server (audit 3 HH-06). The client names only
 * what it just saved; the server reads it, checks that the caller really assigned it to
 * someone else who may see chores, composes the text from the stored chore and creates the
 * notice through `createNoticeAs` (dedup by id, durable member budgets). Ids are the ones the
 * clients used before, so a retry, or an older build that still writes its own copy, never
 * makes a second notice.
 */
export type ChoreAssignmentSource =
  | { kind: 'chore'; choreId: string; otherChoreIds?: string[] }
  | { kind: 'template'; templateId: string }
  | { kind: 'assignment'; templateIds: string[]; targetUid: string; assignmentId: string; choreIds?: string[] };

export type ChoreAssignmentNoticeOutcome =
  | { status: CreateNoticeOutcome }
  | { status: 'skipped'; reason: 'self' | 'unassigned' | 'recipient-cannot-see' | 'done' }
  | { status: 'refused'; reason: 'invalid' | 'missing' | 'not-yours' | 'not-assigned' };

/** A library assignment's one-time chores count as evidence this long after they were added (the outbox keeps a request 7 days). */
const ASSIGNMENT_EVIDENCE_MS = 8 * 24 * 60 * 60 * 1000;
/** Most one-time chores a library assignment notice names (its library chores times their rooms). */
const MAX_ASSIGNMENT_CHORES = 300;
/** Most other room chores one notice names (one chore document per room). */
const MAX_ROOM_CHORES = 30;
const ASSIGNMENT_ID = /^[A-Za-z0-9_-]{1,100}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A Firestore document id the client may name (no `/`; no `,`, which joins template ids). */
const isDocId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200
  && !value.includes('/') && !value.includes(',') && value !== '.' && value !== '..' && !/^__.*__$/.test(value);

/** The source as the client sent it, or null. */
export const parseAssignmentSource = (value: unknown): ChoreAssignmentSource | null => {
  if (!value || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;
  if (source.kind === 'chore') {
    if (!isDocId(source.choreId)) return null;
    // A chore added to several rooms is one chore document per room (CH-25), one notice.
    const others = source.otherChoreIds;
    if (others === undefined) return { kind: 'chore', choreId: source.choreId };
    if (!Array.isArray(others) || others.length > MAX_ROOM_CHORES || !others.every(isDocId) || new Set([source.choreId, ...others]).size !== others.length + 1) return null;
    return { kind: 'chore', choreId: source.choreId, otherChoreIds: others as string[] };
  }
  if (source.kind === 'template') return isDocId(source.templateId) ? { kind: 'template', templateId: source.templateId } : null;
  if (source.kind === 'assignment') {
    const ids = source.templateIds;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_TEMPLATES || !ids.every(isDocId) || new Set(ids).size !== ids.length) return null;
    if (!isDocId(source.targetUid) || typeof source.assignmentId !== 'string' || !ASSIGNMENT_ID.test(source.assignmentId)) return null;
    const choreIds = source.choreIds;
    if (choreIds !== undefined && (!Array.isArray(choreIds) || choreIds.length > MAX_ASSIGNMENT_CHORES || !choreIds.every(isDocId) || new Set(choreIds).size !== choreIds.length)) return null;
    return {
      kind: 'assignment', templateIds: ids as string[], targetUid: source.targetUid, assignmentId: source.assignmentId,
      ...(choreIds !== undefined ? { choreIds: choreIds as string[] } : {}),
    };
  }
  return null;
};

/**
 * The record's assignee uid as current builds write it. A record that still carries an
 * assignee email (written by a build from before member privacy release A) is not used to
 * notify anyone: the uid next to such an email may be stale.
 */
const assigneeOf = (data: Record<string, unknown>): string => (assigneeEmailOf(data) ? '' : assigneeUidOf(data));

const dueText = (data: Record<string, unknown>): string | null => {
  const original = typeof data.originalDueDate === 'string' && DAY.test(data.originalDueDate) ? data.originalDueDate : null;
  const fromDue = typeof data.dueDate === 'string' && DAY.test(data.dueDate.slice(0, 10)) ? data.dueDate.slice(0, 10) : null;
  return original ?? fromDue;
};

/** The deterministic id of a one-time chore's assignment notice (the id the pages always used). */
export const oneTimeChoreNoticeId = (choreId: string, data: Record<string, unknown>): string | null => {
  const recipient = assigneeOf(data);
  const day = dueText(data);
  if (!recipient || !day) return null;
  return getDeterministicNotificationId({ sourceType: 'chore-assignment', sourceId: choreId, stateKey: `assigned|${day}|${recipient}` });
};

/** Still the open chore or repeating chore of `recipient` the notice announces. */
const stillAssigned = (recipient: string, mustBeOpen: boolean) => (snaps: DocumentSnapshot[]) => snaps.every((snap) =>
  snap.exists && assigneeOf(snap.data() ?? {}) === recipient && !(mustBeOpen && snap.get('isCompleted') === true));

const taskOf = (snap: DocumentSnapshot) => {
  const task = snap.get('task');
  return typeof task === 'string' && task.trim() ? task.trim().slice(0, 200) : 'a chore';
};

export async function notifyChoreAssignmentAs(
  db: Firestore,
  householdId: string,
  caller: { uid: string; permissions: Partial<Record<HouseholdPermission, boolean>>; authorize?: TxAuthorityCheck },
  source: ChoreAssignmentSource,
  nowMs: number = Date.now(),
): Promise<ChoreAssignmentNoticeOutcome> {
  const house = db.collection('households').doc(householdId);

  // HH-05: only someone who may see chores is told about one.
  const recipientMaySee = async (uid: string) => {
    const member = await house.collection('members').doc(uid).get();
    return Boolean(resolveMemberAuthority(uid, member.data(), nowMs)?.permissions['chores.view']);
  };
  const create = async (id: string, recipient: string, source: NoticeSource, notice: Omit<NoticeFields, 'targetUser' | 'category' | 'deepLink' | 'sourceType'>): Promise<ChoreAssignmentNoticeOutcome> => {
    if (!(await recipientMaySee(recipient))) return { status: 'skipped', reason: 'recipient-cannot-see' };
    const status = await createNoticeAs(db, {
      householdId,
      id,
      sender: { kind: 'member', uid: caller.uid },
      authorize: caller.authorize,
      source,
      notice: { ...notice, category: 'chores', deepLink: '/chores', sourceType: 'chore-assignment', targetUser: { uid: recipient } },
    }, nowMs);
    return { status };
  };

  if (source.kind === 'chore') {
    // The first room's chore names the notice (the id the pages always used); the notice is
    // due while any of the room chores is still open and the recipient's.
    const snaps = await db.getAll(...[source.choreId, ...(source.otherChoreIds ?? [])].map((id) => house.collection('chores').doc(id)));
    const [chore] = snaps;
    if (!chore.exists) return { status: 'refused', reason: 'missing' };
    const data = chore.data() ?? {};
    // Only the person who added it tells its assignee about it (the chore records its creator).
    if (data.createdByUid !== caller.uid) return { status: 'refused', reason: 'not-yours' };
    const recipient = assigneeOf(data);
    if (!recipient) return { status: 'skipped', reason: 'unassigned' };
    if (recipient === caller.uid) return { status: 'skipped', reason: 'self' };
    const theirs = snaps.filter((snap) => snap.exists && snap.get('createdByUid') === caller.uid && assigneeOf(snap.data() ?? {}) === recipient);
    if (theirs.every((snap) => snap.get('isCompleted') === true)) return { status: 'skipped', reason: 'done' };
    const day = dueText(data);
    if (!day) return { status: 'refused', reason: 'invalid' };
    const stateKey = `assigned|${day}|${recipient}`;
    return create(getDeterministicNotificationId({ sourceType: 'chore-assignment', sourceId: chore.id, stateKey }), recipient, {
      refs: theirs.map((snap) => snap.ref),
      // Still the recipient's, and at least one room's chore still open.
      stillValid: (current) => current.some((snap) => snap.exists && snap.get('isCompleted') !== true && assigneeOf(snap.data() ?? {}) === recipient),
    }, {
      title: 'New chore assigned',
      message: `You have a new chore: ${taskOf(chore)}. Due ${format(new Date(`${day}T12:00:00`), 'MMM d, yyyy')}.`,
      sourceId: chore.id,
      stateKey,
    });
  }

  if (source.kind === 'template') {
    const template = await house.collection('chore-templates').doc(source.templateId).get();
    if (!template.exists) return { status: 'refused', reason: 'missing' };
    const data = template.data() ?? {};
    if (data.createdByUid !== caller.uid) return { status: 'refused', reason: 'not-yours' };
    const recipient = assigneeOf(data);
    if (!recipient) return { status: 'skipped', reason: 'unassigned' };
    if (recipient === caller.uid) return { status: 'skipped', reason: 'self' };
    return create(assignmentNotificationId(template.id, recipient), recipient, { refs: [template.ref], stillValid: stillAssigned(recipient, false) }, {
      title: 'New chore assigned',
      message: `You have a new repeating chore: ${taskOf(template)}.`,
      sourceId: template.id,
    });
  }

  // A library assignment (Assign from the library): assigning to someone else needs chores.assign.
  if (!caller.permissions['chores.assign']) return { status: 'refused', reason: 'not-yours' };
  const recipient = source.targetUid;
  if (recipient === caller.uid) return { status: 'skipped', reason: 'self' };
  const templates = await db.getAll(...source.templateIds.map((id) => house.collection('chore-templates').doc(id)));
  if (templates.some((template) => !template.exists)) return { status: 'refused', reason: 'missing' };
  // Each chore is now the recipient's: the repeating chore itself (a recurring assignment), or a
  // one-time chore of it that this assignment added for them (named by the page, read here;
  // done or not: completing one before a delayed notice is sent does not undo the assignment),
  // added in the last 8 days so an old chore cannot stand in for a new assignment.
  const since = nowMs - ASSIGNMENT_EVIDENCE_MS;
  const added = source.choreIds?.length ? await db.getAll(...source.choreIds.map((id) => house.collection('chores').doc(id))) : [];
  const evidence = new Set(added
    .filter((snap) => snap.exists && snap.get('createdByUid') === caller.uid && assigneeOf(snap.data() ?? {}) === recipient
      && (snap.createTime?.toMillis() ?? 0) >= since)
    .map((snap) => snap.get('templateId')));
  for (const template of templates) {
    if (assigneeOf(template.data() ?? {}) !== recipient && !evidence.has(template.id)) return { status: 'refused', reason: 'not-assigned' };
  }
  const sourceId = source.templateIds.join(',');
  return create(assignmentNotificationId(sourceId, recipient, source.assignmentId), recipient, { refs: templates.map((template) => template.ref), stillValid: (snaps) => snaps.every((snap) => snap.exists) }, {
    title: templates.length > 1 ? 'New chores assigned' : 'New chore assigned',
    message: templates.length > 1 ? `You have been assigned ${templates.length} new chores.` : `You have a new chore: ${taskOf(templates[0])}.`,
    sourceId,
    // The assignment is part of the notice's identity, so a later assignment of the same chores is a new notice.
    stateKey: source.assignmentId,
  });
}
