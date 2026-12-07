// AU3-10: the scheduled sensor check. Every few minutes (index.ts,
// homeAssistantAlerts) the server reads each connected household's Home
// Assistant states with the stored token and runs the sensor alerts, so a leak
// or a low battery is noticed with no screen open. The read-time check in the
// web app stays as a bonus; both write the same notification ids, so an event
// notifies once whichever sees it first.
//
// It reuses the web app's own code, never a weaker copy: the token is read by
// shared/ha-token-crypto.ts, the request goes through shared/ha-transport.ts
// (https only, public addresses only, re-checked when the socket connects,
// no redirects, timeout and size cap), and the notices are written by
// shared/ha-alert-run.ts. Credentials are read fresh on every run and read
// again before anything is written, so a disconnect or a replaced token stops
// it at once. A durable rate budget (shared/rate-budget.ts) allows one check
// per household per ALERT_CHECK_GAP_MS (2 minutes) across every instance, so
// overlapping runs never ask Home Assistant twice.
//
// Each check records its outcome in households/{h}/home-automation/
// alert-check (server-only, like the rest of home-automation/*): when it last
// ran, when it last succeeded and why it last failed, so the app can tell "no
// data yet" or "the check is failing" apart from "checked, all normal".
import type {Firestore} from "firebase-admin/firestore";
import {runHouseholdAlerts, type AlertTimestamps} from "./shared/ha-alert-run";
import {ALERT_CHECK_INTERVAL_MINUTES} from "./shared/ha-alerts";
import {
  readStoredToken, type TokenKeyring,
} from "./shared/ha-token-crypto";
import {
  HomeAssistantError, fetchHomeAssistantSnapshot,
  type HomeAssistantSnapshot,
} from "./shared/ha-transport";
import {takeRateBudgets} from "./shared/rate-budget";

/** How often the schedule runs (index.ts). */
export const ALERT_CHECK_SCHEDULE =
  `every ${ALERT_CHECK_INTERVAL_MINUTES} minutes`;
/**
 * At most one check per household in this window, across every instance. Well
 * under the schedule, so a household reached later in one run than in the next
 * is never skipped, yet two overlapping runs never ask Home Assistant twice.
 */
export const ALERT_CHECK_GAP_MS = 2 * 60 * 1000;
/** Households checked at once. */
export const ALERT_CHECK_CONCURRENCY = 8;
/**
 * How long a run keeps starting new households. The function's timeout is
 * 240 s (index.ts); a household that has started takes at most one request
 * (8 s timeout) plus a few Firestore calls, so stopping new starts at 150 s
 * leaves ample room for those to finish and for the cursor to be saved.
 */
export const ALERT_SWEEP_BUDGET_MS = 150 * 1000;
/**
 * Where the sweep remembers the last household it started, so the next run
 * carries on after it instead of starting from the top again. Server-only:
 * no client rule matches this collection, so the rules deny it.
 */
export const ALERT_SWEEP_CURSOR = {
  collection: "serverJobs", doc: "ha-alert-sweep",
};

export const ALERT_CHECK_DOC = "alert-check";

export const TOKEN_UNREADABLE = "The saved Home Assistant token can no " +
  "longer be read. An owner or admin can replace the token.";
export const CHECK_FAILED = "HomeHub could not check Home Assistant just " +
  "now. It tries again in a few minutes.";

export type AlertCheckDeps = {
  db: Firestore;
  Timestamp: AlertTimestamps;
  keyring: TokenKeyring;
  /** When the sweep started; the time used when no clock is given (tests). */
  now: Date;
  /**
   * The current time, sampled for each household when its states have been
   * read, so rule windows and durations are judged at that instant, not at
   * the start of a sweep that may have run for minutes. Defaults to `now`.
   */
  clock?: () => Date;
  /** The Home Assistant read; tests pass a fake. */
  fetchSnapshot?: (url: string, token: string) =>
    Promise<HomeAssistantSnapshot>;
  /** Milliseconds for the run's time budget; tests pass a fake clock. */
  nowMs?: () => number;
  /** Overrides ALERT_SWEEP_BUDGET_MS (tests). */
  budgetMs?: number;
  /** Called with a failure that is not Home Assistant's answer. */
  logError?: (message: string, detail: Record<string, unknown>) => void;
};

export type AlertCheckOutcome =
  | {status: "checked"; created: number; entities: number}
  | {status: "skipped"; reason: "gone" | "not-connected" | "changed" | "busy"}
  | {status: "failed"; message: string};

/**
 * Whether stored credentials are still the connection a run read: same
 * address and same updatedAt (written on every connect and token replacement).
 * @param {Record<string, unknown> | undefined} stored Credentials now.
 * @param {{url: unknown, updatedAt: unknown} | null} read What the run read.
 * @return {boolean} True when unchanged.
 */
export const isSameConnection = (
  stored: Record<string, unknown> | undefined,
  read: {url: unknown; updatedAt: unknown} | null,
): boolean => Boolean(stored && read && stored.url === read.url &&
  stored.updatedAt === read.updatedAt);

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * One household's check. Never throws: every failure becomes an outcome (and,
 * when the household is still connected, the recorded last failure).
 * @param {AlertCheckDeps} deps Firestore, clock, keys and the reader.
 * @param {string} householdId Household.
 * @return {Promise<AlertCheckOutcome>} What happened.
 */
export const checkHouseholdAlerts = async (
  deps: AlertCheckDeps,
  householdId: string,
): Promise<AlertCheckOutcome> => {
  const {db} = deps;
  const clock = deps.clock ?? (() => deps.now);
  const attemptAt = clock();
  const house = db.collection("households").doc(householdId);
  const automation = house.collection("home-automation");
  const credentialsRef = automation.doc("credentials");
  const statusRef = automation.doc(ALERT_CHECK_DOC);
  const record = (fields: Record<string, unknown>, at = attemptAt) =>
    statusRef.set({
      lastAttemptAt: at.toISOString(), ...fields,
    }, {merge: true});
  // The connection this run read. A failure is recorded only while that same
  // connection is still stored: a disconnect is never undone, and a token
  // replaced meanwhile (whose status persistCredentials cleared) never shows
  // the old token's failure.
  let original: {url: unknown; updatedAt: unknown} | null = null;
  const fail = async (message: string): Promise<AlertCheckOutcome> => {
    try {
      const still = original ? await credentialsRef.get() : null;
      if (still && isSameConnection(still.data(), original)) {
        await record({lastFailure: message}, clock());
      }
    } catch (error) {
      deps.logError?.("Recording the sensor check failed.", {
        householdId, error: errorText(error),
      });
    }
    return {status: "failed", message};
  };
  try {
    const [household, credentials] = await Promise.all([
      house.get(), credentialsRef.get(),
    ]);
    if (!household.exists || household.get("deletingAt")) {
      return {status: "skipped", reason: "gone"};
    }
    const data = credentials.data();
    if (!credentials.exists || typeof data?.url !== "string") {
      return {status: "skipped", reason: "not-connected"};
    }
    original = {url: data.url, updatedAt: data.updatedAt};
    // Read only: an older form of the token is upgraded by the web app on
    // its next use, never here.
    const token = readStoredToken(data, deps.keyring, householdId);
    if (!token) return fail(TOKEN_UNREADABLE);
    const allowed = await takeRateBudgets(db, [{
      key: `ha-alert-check-${householdId}`,
      limit: 1,
      windowMs: ALERT_CHECK_GAP_MS,
    }], attemptAt.getTime(), deps.Timestamp);
    if (!allowed) return {status: "skipped", reason: "busy"};
    let snapshot: HomeAssistantSnapshot;
    try {
      snapshot = await (deps.fetchSnapshot ?? fetchHomeAssistantSnapshot)(
        data.url, token.token);
    } catch (error) {
      if (error instanceof HomeAssistantError) return fail(error.userMessage);
      deps.logError?.("Home Assistant read failed.", {
        householdId, error: errorText(error),
      });
      return fail(CHECK_FAILED);
    }
    // The instant these states describe: rule windows, durations and the
    // month of a battery notice are judged now, not when the sweep began.
    const readAt = clock();
    // Disconnected or given another address or token meanwhile: what was read
    // belongs to a connection that no longer exists, so nothing is written.
    const after = await credentialsRef.get();
    if (!isSameConnection(after.data(), original)) {
      return {status: "skipped", reason: "changed"};
    }
    const created = await runHouseholdAlerts(db, householdId,
      snapshot.entities, readAt, deps.Timestamp);
    await record({
      lastSuccessAt: readAt.toISOString(),
      lastFailure: null,
      entityCount: snapshot.entities.length,
    }, readAt);
    return {status: "checked", created, entities: snapshot.entities.length};
  } catch (error) {
    deps.logError?.("Sensor check failed.", {
      householdId, error: errorText(error),
    });
    return fail(CHECK_FAILED);
  }
};

/**
 * The households in the order this run visits them: those after the cursor
 * (the last one the previous run started), then from the top round to it.
 * Each run therefore starts where the last one stopped, and a run cut short
 * never leaves the same households unvisited run after run.
 * @param {string[]} ids Household ids.
 * @param {string | null} cursor The last id the previous run started.
 * @return {string[]} The visiting order.
 */
export const orderFromCursor = (
  ids: readonly string[],
  cursor: string | null,
): string[] => {
  const sorted = [...ids].sort();
  if (!cursor) return sorted;
  const next = sorted.findIndex((id) => id > cursor);
  return next === -1 ? sorted :
    [...sorted.slice(next), ...sorted.slice(0, next)];
};

/**
 * Runs `task` over `ids` in order, `concurrency` at a time, starting no new
 * one once `budgetMs` has passed (the first always starts). Waits for every
 * started task. A task must not throw.
 * @param {string[]} ids In visiting order.
 * @param {Function} task One household.
 * @param {object} options Concurrency, budget and clock.
 * @return {Promise<{started: string[], results: T[]}>} What was started, in
 *   order, and each one's result.
 */
export const runWithinBudget = async <T>(
  ids: readonly string[],
  task: (id: string) => Promise<T>,
  options: {concurrency: number; budgetMs: number; nowMs: () => number},
): Promise<{started: string[]; results: T[]}> => {
  const begin = options.nowMs();
  const started: string[] = [];
  const results: T[] = [];
  let next = 0;
  const worker = async () => {
    while (next < ids.length &&
      (started.length === 0 || options.nowMs() - begin < options.budgetMs)) {
      const index = next++;
      started.push(ids[index]);
      results[index] = await task(ids[index]);
    }
  };
  await Promise.all(Array.from(
    {length: Math.max(1, Math.min(options.concurrency, ids.length))}, worker));
  return {started, results: results.slice(0, started.length)};
};

export type AlertSweepTotals = {
  households: number;
  started: number;
  checked: number;
  skipped: number;
  failed: number;
  created: number;
};

/**
 * Every household that says it is connected, a few at a time, carrying on
 * from where the previous run stopped (orderFromCursor) and starting no new
 * household once the run's time budget is used, so the function never times
 * out part-way and no household is starved. One household's failure never
 * stops the others.
 * @param {AlertCheckDeps} deps Firestore, clock, keys and the reader.
 * @return {Promise<AlertSweepTotals>} Counts for the log.
 */
export const sweepHomeAssistantAlerts = async (
  deps: AlertCheckDeps,
): Promise<AlertSweepTotals> => {
  const cursorRef = deps.db.collection(ALERT_SWEEP_CURSOR.collection)
    .doc(ALERT_SWEEP_CURSOR.doc);
  const [connected, cursorDoc] = await Promise.all([
    deps.db.collection("households")
      .where("homeAssistant.connected", "==", true).select().get(),
    cursorRef.get(),
  ]);
  const stored = cursorDoc.get("lastStarted");
  const order = orderFromCursor(connected.docs.map((doc) => doc.id),
    typeof stored === "string" ? stored : null);
  const {started, results} = await runWithinBudget(order,
    (id) => checkHouseholdAlerts(deps, id), {
      concurrency: ALERT_CHECK_CONCURRENCY,
      budgetMs: deps.budgetMs ?? ALERT_SWEEP_BUDGET_MS,
      nowMs: deps.nowMs ?? Date.now,
    });
  if (started.length > 0) {
    await cursorRef.set({
      lastStarted: started[started.length - 1],
      updatedAt: (deps.clock ?? (() => deps.now))().toISOString(),
    });
  }
  const totals: AlertSweepTotals = {
    households: order.length, started: started.length,
    checked: 0, skipped: 0, failed: 0, created: 0,
  };
  for (const outcome of results) {
    if (outcome.status === "checked") {
      totals.checked++;
      totals.created += outcome.created;
    } else if (outcome.status === "skipped") {
      totals.skipped++;
    } else {
      totals.failed++;
    }
  }
  return totals;
};
