// Durable rate budgets (audit 3 HH-09, reused by HH-06): a rolling window per
// key, kept in one server-only Firestore document per key
// (`rateBudgets/{key}`), so every server instance and every Cloud Function
// shares the same count and a restart resets nothing. Each document holds the
// times (ms) of the uses still inside its window; a use is recorded only when
// every budget it is charged to has room, all in one transaction, so concurrent
// callers can never overshoot and a refused use is never counted. The rules
// deny every client (firestore.rules, `rateBudgets`); a TTL policy on
// `expiresAt` removes a document once its window has long passed.
//
// Types come from the "firebase-admin/firestore" entry point both packages
// provide; the caller binds the Timestamp class (as pet-delete.ts does).
import type {Firestore, Transaction} from "firebase-admin/firestore";

export const RATE_BUDGET_COLLECTION = "rateBudgets";
// A document is kept this long after its newest use; then the TTL policy may
// remove it.
const RETENTION_AFTER_WINDOW_MS = 24 * 60 * 60 * 1000;

export type RateBudget = {
  /** Unique, stable key; becomes the document id (`/` is not allowed). */
  key: string;
  /** Uses allowed inside any window of `windowMs`. */
  limit: number;
  windowMs: number;
};

type TimestampFactory = {fromMillis(ms: number): unknown};

const validBudget = (budget: RateBudget) =>
  typeof budget.key === "string" && budget.key.length > 0 &&
  budget.key.length <= 1500 && !budget.key.includes("/") &&
  Number.isInteger(budget.limit) && budget.limit > 0 &&
  Number.isFinite(budget.windowMs) && budget.windowMs > 0;

// Inside a transaction the caller runs (Firestore needs every read before any
// write): reads the budgets and returns whether all have room, with
// `record()` to charge the use to each of them in the same transaction.
// Call `record()` only after the rest of the transaction's reads.
export const checkRateBudgets = async (
  tx: Transaction,
  db: Firestore,
  budgets: readonly RateBudget[],
  nowMs: number,
  Timestamp: TimestampFactory,
): Promise<{ok: boolean; record: () => void}> => {
  if (!budgets.every(validBudget)) throw new Error("Invalid rate budget");
  const refs = budgets.map((budget) =>
    db.collection(RATE_BUDGET_COLLECTION).doc(budget.key));
  const snaps = await Promise.all(refs.map((ref) => tx.get(ref)));
  const recent = budgets.map((budget, index) => {
    const hits = snaps[index].get("hits");
    return (Array.isArray(hits) ? hits : [])
      .filter((at): at is number => typeof at === "number" &&
        // A use from the future (another instance's clock ahead) still counts
        // until it leaves the window, so clock skew cannot reopen a budget.
        nowMs - at < budget.windowMs);
  });
  const ok = budgets.every((budget, index) =>
    recent[index].length < budget.limit);
  return {
    ok,
    record: () => {
      if (!ok) throw new Error("A refused rate budget cannot be recorded");
      budgets.forEach((budget, index) => {
        const hits = [...recent[index], nowMs].sort((a, b) => a - b);
        tx.set(refs[index], {
          hits,
          windowMs: budget.windowMs,
          limit: budget.limit,
          expiresAt: Timestamp.fromMillis(
            Math.max(nowMs, hits[hits.length - 1]) + budget.windowMs +
            RETENTION_AFTER_WINDOW_MS),
        });
      });
    },
  };
};

// Charges one use to every budget, in its own transaction, or returns false
// (and records nothing) when any of them is full. Throws when Firestore cannot
// be reached: callers fail closed.
export const takeRateBudgets = (
  db: Firestore,
  budgets: readonly RateBudget[],
  nowMs: number,
  Timestamp: TimestampFactory,
): Promise<boolean> => db.runTransaction(async (tx) => {
  const check = await checkRateBudgets(tx, db, budgets, nowMs, Timestamp);
  if (check.ok) check.record();
  return check.ok;
});
