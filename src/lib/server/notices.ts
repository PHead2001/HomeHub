import 'server-only';

import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { buildNotificationDocument } from '@/lib/notifications';
import { checkRateBudgets, type RateBudget } from '@/lib/server/rate-budget';
import type { TxAuthorityCheck } from '@/lib/server/operation-context';

/**
 * Who caused a notice. A `member` notice is triggered by a person's action (assigning a chore)
 * and is charged to durable budgets, per person, per recipient and per household (audit 3
 * HH-06). Those budgets are separate from everything the server raises on its own (reminders,
 * safety alerts, membership and device events), so members can never use up the capacity of
 * system or safety notices.
 */
export type NoticeSender = { kind: 'member'; uid: string };

const HOUR_MS = 60 * 60 * 1000;
/** HH-06: what members may cause per rolling hour. */
export const MEMBER_NOTICE_BUDGETS = { perSender: 30, perRecipient: 30, perHousehold: 120, windowMs: HOUR_MS } as const;

export const memberNoticeBudgets = (householdId: string, senderUid: string, recipientUid: string | undefined): RateBudget[] => {
  const { perSender, perRecipient, perHousehold, windowMs } = MEMBER_NOTICE_BUDGETS;
  return [
    { key: `notice:member:household:${householdId}`, limit: perHousehold, windowMs },
    { key: `notice:member:sender:${householdId}:${senderUid}`, limit: perSender, windowMs },
    ...(recipientUid ? [{ key: `notice:member:recipient:${householdId}:${recipientUid}`, limit: perRecipient, windowMs }] : []),
  ];
};

export type NoticeFields = Omit<Parameters<typeof buildNotificationDocument>[0], 'householdId' | 'createdBy'>;
export type CreateNoticeOutcome = 'created' | 'duplicate' | 'rate_limited';

/**
 * The shared way the server creates a notice (audit 3 EH-25, HH-06). One transaction:
 * - `authorize` (HH-03) runs first, so a sender who lost access meanwhile writes nothing;
 * - a notice whose id already exists is a duplicate: nothing is written, no budget spent,
 *   and no second push (the push trigger runs on create only);
 * - a member's notice is charged to `memberNoticeBudgets`; a full budget writes nothing;
 * - the notice is created with `create`, never overwritten.
 * The caller decides who may receive it (HH-05) and composes its text from stored data,
 * never from the client.
 */
export async function createNoticeAs(
  db: Firestore,
  input: { householdId: string; id: string; sender: NoticeSender; notice: NoticeFields; authorize?: TxAuthorityCheck },
  nowMs: number = Date.now(),
): Promise<CreateNoticeOutcome> {
  const ref = db.collection('households').doc(input.householdId).collection('notifications').doc(input.id);
  return db.runTransaction(async (tx: Transaction) => {
    await input.authorize?.(tx);
    if ((await tx.get(ref)).exists) return 'duplicate';
    const budget = await checkRateBudgets(tx, db, memberNoticeBudgets(input.householdId, input.sender.uid, input.notice.targetUser?.uid), nowMs);
    if (!budget.ok) return 'rate_limited';
    budget.record();
    tx.create(ref, buildNotificationDocument({ ...input.notice, householdId: input.householdId, createdBy: { uid: input.sender.uid } }));
    return 'created';
  });
}
