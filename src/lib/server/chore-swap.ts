import 'server-only';

import type { TxAuthorityCheck } from '@/lib/server/operation-context';
import type { DocumentReference, DocumentSnapshot, Firestore, Transaction } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import { isDocId } from '@functions/shared/push-media';
import { isChoreDocId } from '@/lib/chores/completion';
import type { AssigneePerson } from '@functions/shared/assignee';
import { MAX_PENDING_SWAPS, SWAP_TTL_MS, isUpForGrabs, maySwapAsMember, openSwapOffers, readSwapOffer, swapAssignee, type AnswerOutcome, type ListedSwapOffer, type OfferOutcome } from '@/lib/chores/swap';
import { buildNotificationDocument } from '@/lib/notifications';
import { publicDisplayName } from '@/lib/member-directory';
import { getMemberPermissions } from '@/lib/permissions';
import type { HouseholdMember } from '@/lib/types';
import { memberNoticeBudgets } from '@/lib/server/notices';
import { checkRateBudgets } from '@/lib/server/rate-budget';

/**
 * Chore swaps (CH-31) through the Admin SDK. Offering and accepting need
 * `chores.complete` (the server action checks the caller; here both people are checked
 * again with `maySwapAsMember`: an account, not a kid or tablet-pass profile, approved
 * and current, guests included while their pass runs, with `chores.complete`). Declining
 * and withdrawing need only to be the person named in the offer, so an offer someone can
 * no longer accept can still be cleared. An offer names one open chore that is the
 * caller's and one open chore of another such member; whose a chore is follows the
 * shared assignee rule (`swapAssignee`, with the emails on the members' protected
 * contact documents), so an older email-only chore counts and a stale uid does not. A
 * sender has at most `MAX_PENDING_SWAPS` open offers (pending and not expired) at a time.
 * It is stored in `chore-swaps` and the other member gets a notification with a deep link
 * (no push actions). Accepting swaps the two assignees in one transaction while both
 * chores are still open and still the same people's, both people may still swap, and the
 * offer is pending and not expired. Each answer notifies the offerer. Nobody's points
 * change: completion credits whoever completes.
 */

export class ChoreSwapError extends Error {
  constructor(readonly code: 'invalid' | 'not-found') {
    super(code);
    this.name = 'ChoreSwapError';
  }
}

const houseOf = (db: Firestore, householdId: string) => {
  if (!isDocId(householdId)) throw new ChoreSwapError('invalid');
  return db.collection('households').doc(householdId);
};

const choreIdOf = (value: unknown) => {
  if (!isChoreDocId(value)) throw new ChoreSwapError('invalid');
  return value;
};

const nameOf = (snap: { get(field: string): unknown } | undefined) => publicDisplayName(snap?.get('displayName'));

/**
 * Every member record and the people the assignee rule matches against: each account's
 * email comes only from its protected contact document (as in upkeep and pausing).
 */
async function readMembers(tx: Transaction, house: DocumentReference) {
  const members = await tx.get(house.collection('members'));
  const accounts = members.docs.filter(doc => doc.get('kind') !== 'identity');
  const contacts = accounts.length ? await tx.getAll(...accounts.map(doc => doc.ref.collection('private').doc('contact'))) : [];
  const emails = new Map(contacts.map(snap => [snap.ref.parent.parent!.id, snap.exists ? snap.get('email') : null]));
  const people: AssigneePerson[] = members.docs.map(doc => {
    const email = emails.get(doc.id);
    return { uid: doc.id, email: typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null };
  });
  const byUid = new Map<string, DocumentSnapshot>(members.docs.map(doc => [doc.id, doc]));
  return { people, member: (uid: string) => byUid.get(uid)?.data() ?? null, snap: (uid: string) => byUid.get(uid) };
}

const notify = (tx: Transaction, house: DocumentReference, householdId: string, targetUid: string, title: string, message: string, offerId: string, state: string) => {
  tx.set(house.collection('notifications').doc(), buildNotificationDocument({
    householdId, category: 'chores', title, message, deepLink: `/chores?swap=${offerId}`,
    sourceType: 'chore-swap', sourceId: offerId, stateKey: state, targetUser: { uid: targetUid },
  }));
};

export async function offerSwapAs(
  db: Firestore,
  householdId: string,
  caller: { uid: string; authorize?: TxAuthorityCheck },
  input: { myChoreId?: unknown; theirChoreId?: unknown },
  now: Date,
): Promise<OfferOutcome> {
  const house = houseOf(db, householdId);
  const myChoreId = choreIdOf(input?.myChoreId);
  const theirChoreId = choreIdOf(input?.theirChoreId);
  if (myChoreId === theirChoreId) throw new ChoreSwapError('invalid');
  return db.runTransaction(async (tx): Promise<OfferOutcome> => {
    await caller.authorize?.(tx);
    const [home, mine, theirs] = await tx.getAll(house, house.collection('chores').doc(myChoreId), house.collection('chores').doc(theirChoreId));
    if (!home.exists || home.get('deletingAt')) throw new ChoreSwapError('not-found');
    const members = await readMembers(tx, house);
    const nowMs = now.getTime();
    if (!maySwapAsMember(members.member(caller.uid), nowMs)) return { status: 'refused', refused: 'not-member' };
    if (!mine.exists || !theirs.exists) return { status: 'refused', refused: 'missing' };
    if (mine.get('isCompleted') === true || theirs.get('isCompleted') === true) return { status: 'refused', refused: 'done' };
    if (swapAssignee(mine.data()!, members.people) !== caller.uid) return { status: 'refused', refused: 'not-yours' };
    if (isUpForGrabs(theirs.data()!)) return { status: 'refused', refused: 'not-theirs' };
    const toUid = swapAssignee(theirs.data()!, members.people);
    // Assigned to someone who is no longer a member (or a uid an older email contradicts).
    if (!toUid) return { status: 'refused', refused: 'not-member' };
    if (toUid === caller.uid) return { status: 'refused', refused: 'same-person' };
    // Kid profiles have no account to answer with.
    if (toUid.startsWith('kid_') || !isDocId(toUid) || members.member(toUid)?.kind === 'identity') return { status: 'refused', refused: 'kid-profile' };
    // Only someone who may accept is asked (an approved account with chores.complete).
    if (!maySwapAsMember(members.member(toUid), nowMs)) return { status: 'refused', refused: 'not-member' };
    const pending = await tx.get(house.collection('chore-swaps').where('fromUid', '==', caller.uid).where('status', '==', 'pending'));
    // A cap on open offers, so nobody can flood a housemate's notifications.
    const open = openSwapOffers(pending.docs.map(doc => ({ status: 'pending' as const, expiresAt: String(doc.get('expiresAt') ?? '') })), now.toISOString()).length;
    if (open >= MAX_PENDING_SWAPS) return { status: 'refused', refused: 'too-many' };
    // Phase 6 re-audit (HH-06): the offer's notice is charged to the shared member budgets, so
    // offering and withdrawing over and over can't flood anyone.
    const budget = await checkRateBudgets(tx, db, memberNoticeBudgets(householdId, caller.uid, toUid), nowMs);
    if (!budget.ok) return { status: 'refused', refused: 'rate-limited' };
    budget.record();
    const offerRef = house.collection('chore-swaps').doc();
    const fromName = nameOf(members.snap(caller.uid));
    const fromTask = String(mine.get('task') ?? '');
    const toTask = String(theirs.get('task') ?? '');
    tx.set(offerRef, {
      fromUid: caller.uid, fromName, toUid, toName: nameOf(members.snap(toUid)),
      fromChoreId: myChoreId, fromTask, toChoreId: theirChoreId, toTask,
      status: 'pending', createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + SWAP_TTL_MS).toISOString(),
      createdAtServer: FieldValue.serverTimestamp(),
    });
    notify(tx, house, householdId, toUid, 'Swap a chore?', `${fromName} offers to do ${toTask} if you do ${fromTask}.`, offerRef.id, 'offered');
    return { status: 'offered', offerId: offerRef.id };
  });
}

export async function answerSwapAs(
  db: Firestore,
  householdId: string,
  caller: { uid: string; authorize?: TxAuthorityCheck },
  input: { offerId?: unknown; answer?: unknown },
  now: Date,
): Promise<AnswerOutcome> {
  const house = houseOf(db, householdId);
  const offerId = input?.offerId;
  if (typeof offerId !== 'string' || !isDocId(offerId)) throw new ChoreSwapError('invalid');
  const answer = input.answer;
  if (answer !== 'accept' && answer !== 'decline' && answer !== 'cancel') throw new ChoreSwapError('invalid');
  return db.runTransaction(async (tx): Promise<AnswerOutcome> => {
    await caller.authorize?.(tx);
    const offerRef = house.collection('chore-swaps').doc(offerId);
    const [home, offerSnap, callerSnap] = await tx.getAll(house, offerRef, house.collection('members').doc(caller.uid));
    if (!home.exists || home.get('deletingAt')) throw new ChoreSwapError('not-found');
    const offer = offerSnap.exists ? readSwapOffer(offerSnap.data()) : null;
    if (!offer) return { status: 'refused', refused: 'missing' };
    if (answer === 'cancel' ? offer.fromUid !== caller.uid : offer.toUid !== caller.uid) return { status: 'refused', refused: 'not-for-you' };
    if (offer.status !== 'pending') return { status: 'refused', refused: 'answered' };
    const answeredAt = now.toISOString();
    const callerName = nameOf(callerSnap);
    if (answer === 'cancel') {
      tx.update(offerRef, { status: 'cancelled', answeredAt });
      return { status: 'cancelled' };
    }
    // Phase 6 re-audit (HH-06): the answer's notice to the offerer is charged to the shared
    // member budgets too; over budget, the answer still counts, without a notice.
    const noticeBudget = () => checkRateBudgets(tx, db, memberNoticeBudgets(householdId, caller.uid, offer.fromUid), now.getTime());
    if (answer === 'decline') {
      const budget = await noticeBudget();
      tx.update(offerRef, { status: 'declined', answeredAt });
      if (budget.ok) {
        budget.record();
        notify(tx, house, householdId, offer.fromUid, 'Swap declined', `${callerName} kept ${offer.toTask}. You still have ${offer.fromTask}.`, offerId, 'declined');
      }
      return { status: 'declined' };
    }
    if (answeredAt > offer.expiresAt) return { status: 'refused', refused: 'expired' };
    const [mine, theirs] = await tx.getAll(house.collection('chores').doc(offer.fromChoreId), house.collection('chores').doc(offer.toChoreId));
    const members = await readMembers(tx, house);
    const nowMs = now.getTime();
    // Both chores still open and still the same people's (by the shared assignee rule, so an
    // email-only reassignment since counts), and both people may still swap.
    const intact = mine.exists && theirs.exists && mine.get('isCompleted') !== true && theirs.get('isCompleted') !== true
      && swapAssignee(mine.data()!, members.people) === offer.fromUid && swapAssignee(theirs.data()!, members.people) === offer.toUid
      && maySwapAsMember(members.member(offer.fromUid), nowMs) && maySwapAsMember(members.member(offer.toUid), nowMs);
    if (!intact) return { status: 'refused', refused: 'changed' };
    const budget = await noticeBudget();
    const from = members.snap(offer.fromUid);
    tx.update(mine.ref, { assignedToUid: offer.toUid, assignedToDisplayName: callerName, assignedToEmail: FieldValue.delete() });
    tx.update(theirs.ref, { assignedToUid: offer.fromUid, assignedToDisplayName: nameOf(from), assignedToEmail: FieldValue.delete() });
    tx.update(offerRef, { status: 'accepted', answeredAt });
    if (budget.ok) {
      budget.record();
      notify(tx, house, householdId, offer.fromUid, 'Swap accepted', `${callerName} does ${offer.fromTask} and you do ${offer.toTask}.`, offerId, 'accepted');
    }
    return { status: 'accepted' };
  });
}

/** The caller's open offers (pending, not expired), sent and received, oldest first. */
export async function listSwapOffersAs(db: Firestore, householdId: string, caller: { uid: string }, now: Date): Promise<ListedSwapOffer[]> {
  // Phase 6 re-audit (HH-05): offers name chores, so none for someone who may not view chores.
  const me = await houseOf(db, householdId).collection('members').doc(caller.uid).get();
  if (!me.exists || !getMemberPermissions(me.data() as HouseholdMember, now.getTime())['chores.view']) return [];
  const offers = houseOf(db, householdId).collection('chore-swaps');
  const [sent, received] = await Promise.all([
    offers.where('fromUid', '==', caller.uid).where('status', '==', 'pending').get(),
    offers.where('toUid', '==', caller.uid).where('status', '==', 'pending').get(),
  ]);
  const listed = [...sent.docs, ...received.docs].flatMap(doc => {
    const offer = readSwapOffer(doc.data());
    return offer ? [{ ...offer, id: doc.id }] : [];
  });
  return openSwapOffers(listed, now.toISOString()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
