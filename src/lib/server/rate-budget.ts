import 'server-only';

import { Timestamp } from 'firebase-admin/firestore';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  checkRateBudgets as checkShared,
  takeRateBudgets as takeShared,
  type RateBudget,
} from '../../../functions/src/shared/rate-budget';

export { RATE_BUDGET_COLLECTION, type RateBudget } from '../../../functions/src/shared/rate-budget';

/** The shared durable budgets (functions/src/shared/rate-budget.ts) with the Admin SDK's Timestamp bound. */
export const takeRateBudgets = (db: Firestore, budgets: readonly RateBudget[], nowMs = Date.now()) =>
  takeShared(db, budgets, nowMs, Timestamp);

export const checkRateBudgets = (tx: Transaction, db: Firestore, budgets: readonly RateBudget[], nowMs = Date.now()) =>
  checkShared(tx, db, budgets, nowMs, Timestamp);
