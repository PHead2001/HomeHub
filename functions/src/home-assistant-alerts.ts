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
const CONCURRENCY = 8;

export const ALERT_CHECK_DOC = "alert-check";

export const TOKEN_UNREADABLE = "The saved Home Assistant token can no " +
  "longer be read. An owner or admin can replace the token.";
export const CHECK_FAILED = "HomeHub could not check Home Assistant just " +
  "now. It tries again in a few minutes.";

export type AlertCheckDeps = {
  db: Firestore;
  Timestamp: AlertTimestamps;
  keyring: TokenKeyring;
  now: Date;
  /** The Home Assistant read; tests pass a fake. */
  fetchSnapshot?: (url: string, token: string) =>
    Promise<HomeAssistantSnapshot>;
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
  const {db, now} = deps;
  const house = db.collection("households").doc(householdId);
  const automation = house.collection("home-automation");
  const credentialsRef = automation.doc("credentials");
  const statusRef = automation.doc(ALERT_CHECK_DOC);
  const record = (fields: Record<string, unknown>) => statusRef.set({
    lastAttemptAt: now.toISOString(), ...fields,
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
        await record({lastFailure: message});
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
    }], now.getTime(), deps.Timestamp);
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
    // Disconnected or given another address or token meanwhile: what was read
    // belongs to a connection that no longer exists, so nothing is written.
    const after = await credentialsRef.get();
    if (!isSameConnection(after.data(), original)) {
      return {status: "skipped", reason: "changed"};
    }
    const created = await runHouseholdAlerts(db, householdId,
      snapshot.entities, now, deps.Timestamp);
    await record({
      lastSuccessAt: now.toISOString(),
      lastFailure: null,
      entityCount: snapshot.entities.length,
    });
    return {status: "checked", created, entities: snapshot.entities.length};
  } catch (error) {
    deps.logError?.("Sensor check failed.", {
      householdId, error: errorText(error),
    });
    return fail(CHECK_FAILED);
  }
};

export type AlertSweepTotals = {
  households: number;
  checked: number;
  skipped: number;
  failed: number;
  created: number;
};

/**
 * Every household that says it is connected, a few at a time. One
 * household's failure never stops the others.
 * @param {AlertCheckDeps} deps Firestore, clock, keys and the reader.
 * @return {Promise<AlertSweepTotals>} Counts for the log.
 */
export const sweepHomeAssistantAlerts = async (
  deps: AlertCheckDeps,
): Promise<AlertSweepTotals> => {
  const connected = await deps.db.collection("households")
    .where("homeAssistant.connected", "==", true).select().get();
  const ids = connected.docs.map((doc) => doc.id);
  const totals: AlertSweepTotals = {
    households: ids.length, checked: 0, skipped: 0, failed: 0, created: 0,
  };
  for (let index = 0; index < ids.length; index += CONCURRENCY) {
    const outcomes = await Promise.all(ids.slice(index, index + CONCURRENCY)
      .map((id) => checkHouseholdAlerts(deps, id)));
    for (const outcome of outcomes) {
      if (outcome.status === "checked") {
        totals.checked++;
        totals.created += outcome.created;
      } else if (outcome.status === "skipped") {
        totals.skipped++;
      } else {
        totals.failed++;
      }
    }
  }
  return totals;
};
