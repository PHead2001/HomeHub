import 'server-only';

import { FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/server/firebase-admin';
import { HomeHubAiError } from '@/ai/errors';

// Durable daily AI quota, shared by every server instance. The in-memory guard in
// action-auth.ts only limits bursts on one instance and resets on cold start; this
// caps spend per person and per household per UTC day, and (SH3-24, OD-5) what the
// household's wall tablets spend together.
const positive = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
export const AI_DAILY_USER_LIMIT = positive(process.env.AI_DAILY_USER_LIMIT, 150);
export const AI_DAILY_HOUSEHOLD_LIMIT = positive(process.env.AI_DAILY_HOUSEHOLD_LIMIT, 400);
/** SH3-24: every AI request made on the household's wall tablets together, per UTC day. */
export const AI_DAILY_TABLET_LIMIT = positive(process.env.AI_DAILY_TABLET_LIMIT, 100);
// Usage documents are removed by the Firestore TTL policy on aiUsage.expiresAt.
const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

export type AiQuotaLimits = { user: number; household: number; tablets?: number };

/** Which daily limit refused a request: the person's, the household's, or the household's tablets'. */
export type AiQuotaScope = 'user' | 'household' | 'tablets';

/** `quota_exceeded`, with the limit that was reached (the tablet tells them apart; a phone shows the one message). */
export class AiQuotaExceededError extends HomeHubAiError {
  readonly scope: AiQuotaScope;

  constructor(scope: AiQuotaScope) {
    super('quota_exceeded');
    this.scope = scope;
  }
}

/**
 * Records one AI request for the caller and their household, atomically, or throws
 * `quota_exceeded` (an `AiQuotaExceededError`) without recording anything when a daily
 * limit is reached. Call only after the caller has been authorized for the household.
 *
 * `tablet` (SH3-24): the request comes from one of the household's wall tablets for the person
 * chosen there; it also counts against the household's tablet cap (`aiUsage/tablet_{householdId}_{day}`),
 * in the same transaction. `recheck` runs first inside the transaction (reads only): the device
 * gate's precheck, so a person removed or a tablet revoked after the first check is never
 * charged and the model is never asked (HH-03).
 */
export const consumeAiQuota = async (
  { uid, householdId, flowName, tablet = false, recheck }: {
    uid: string;
    householdId: string;
    flowName: string;
    tablet?: boolean;
    recheck?: (transaction: Transaction) => Promise<unknown>;
  },
  now = new Date(),
  limits: AiQuotaLimits = { user: AI_DAILY_USER_LIMIT, household: AI_DAILY_HOUSEHOLD_LIMIT, tablets: AI_DAILY_TABLET_LIMIT },
) => {
  const day = utcDay(now);
  const usage = adminDb.collection('aiUsage');
  const userRef = usage.doc(`user_${uid}_${day}`);
  const householdRef = usage.doc(`household_${householdId}_${day}`);
  const tabletRef = tablet ? usage.doc(`tablet_${householdId}_${day}`) : null;
  const tabletLimit = limits.tablets ?? AI_DAILY_TABLET_LIMIT;
  const expiresAt = Timestamp.fromMillis(Date.parse(`${day}T00:00:00Z`) + RETENTION_MS);

  await adminDb.runTransaction(async transaction => {
    if (recheck) await recheck(transaction);
    const [userSnap, householdSnap, tabletSnap] = await Promise.all([
      transaction.get(userRef),
      transaction.get(householdRef),
      tabletRef ? transaction.get(tabletRef) : Promise.resolve(null),
    ]);
    const countOf = (snap: FirebaseFirestore.DocumentSnapshot | null) => (snap?.get('count') as number | undefined) ?? 0;
    if (countOf(userSnap) >= limits.user) throw new AiQuotaExceededError('user');
    if (countOf(householdSnap) >= limits.household) throw new AiQuotaExceededError('household');
    if (tabletSnap && countOf(tabletSnap) >= tabletLimit) throw new AiQuotaExceededError('tablets');
    const record = (scope: string, id: string) => ({
      scope,
      id,
      day,
      count: FieldValue.increment(1),
      [`byFlow.${flowName}`]: FieldValue.increment(1),
      updatedAt: Timestamp.fromDate(now),
      expiresAt,
    });
    // set+merge with dotted keys would create a literal "byFlow.x" field, so build the
    // nested map explicitly for a new document and use update for an existing one.
    const write = (ref: typeof userRef, exists: boolean, scope: 'user' | 'household' | 'tablet', id: string) => {
      if (exists) {
        transaction.update(ref, record(scope, id));
      } else {
        transaction.set(ref, {
          scope, id, day, count: 1, byFlow: { [flowName]: 1 },
          updatedAt: Timestamp.fromDate(now), expiresAt,
        });
      }
    };
    write(userRef, userSnap.exists, 'user', uid);
    write(householdRef, householdSnap.exists, 'household', householdId);
    if (tabletRef && tabletSnap) write(tabletRef, tabletSnap.exists, 'tablet', householdId);
  });
};
