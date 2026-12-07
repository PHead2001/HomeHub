// Writes the sensor alerts for one household (AU-16, AU-17, AU3-10). Shared by
// the read-time check in the web app
// (src/lib/server/home-assistant-snapshot.ts) and the scheduled sensor check
// (functions/src/home-assistant-alerts.ts), so both write the same documents
// under the same ids. The caller binds its own Firestore and Timestamp (as
// rate-budget.ts does).
import type {Firestore} from "firebase-admin/firestore";
import {safeTimeZone} from "./calendar";
import {evaluateAlerts, readAlertRules, type AlertNotice} from "./ha-alerts";
import type {HomeAssistantEntitySummary} from "./ha-entities";
import {notificationAudience} from "./notification-audience";
import {inLocalWindow, readLocalWindow} from "./push-hold";

export type AlertTimestamps = {
  fromDate(date: Date): unknown;
  fromMillis(ms: number): unknown;
};

const NOTIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ALREADY_EXISTS = 6;

/**
 * Writes each notice once: the id is deterministic and an existing document
 * is left alone, so a repeated check never notifies again. Quiet hours mute
 * all but urgent ones.
 * @param {Firestore} db Firestore.
 * @param {string} householdId Household.
 * @param {AlertNotice[]} notices What evaluateAlerts returned.
 * @param {boolean} quiet Household quiet hours now.
 * @param {Date} now Instant.
 * @param {AlertTimestamps} Timestamp The caller's Timestamp class.
 * @return {Promise<number>} How many notices were new.
 */
export const writeAlertNotices = async (
  db: Firestore,
  householdId: string,
  notices: AlertNotice[],
  quiet: boolean,
  now: Date,
  Timestamp: AlertTimestamps,
): Promise<number> => {
  const notifications = db.collection("households").doc(householdId)
    .collection("notifications");
  let created = 0;
  for (const notice of notices) {
    try {
      await notifications.doc(notice.id).create({
        householdId,
        category: notice.category,
        title: notice.title,
        message: notice.message,
        createdAt: Timestamp.fromDate(now),
        expiresAt: Timestamp.fromMillis(now.getTime() + NOTIFICATION_TTL_MS),
        deepLink: notice.deepLink,
        sourceType: notice.sourceType,
        sourceId: notice.sourceId,
        audience: notificationAudience({}),
        readBy: {},
        dismissedBy: {},
        ...(quiet && !notice.urgent ? {silent: true} : {}),
      });
      created += 1;
    } catch (error) {
      if ((error as {code?: unknown})?.code !== ALREADY_EXISTS) throw error;
    }
  }
  return created;
};

/**
 * Evaluates the household's alerts over fresh states and writes the notices.
 * A household that is gone or being deleted gets nothing. Throws on a
 * Firestore failure; callers decide whether that may fail them.
 * @param {Firestore} db Firestore.
 * @param {string} householdId Household.
 * @param {HomeAssistantEntitySummary[]} entities Fresh states.
 * @param {Date} now Instant.
 * @param {AlertTimestamps} Timestamp The caller's Timestamp class.
 * @return {Promise<number>} How many notices were new.
 */
export const runHouseholdAlerts = async (
  db: Firestore,
  householdId: string,
  entities: readonly HomeAssistantEntitySummary[],
  now: Date,
  Timestamp: AlertTimestamps,
): Promise<number> => {
  const house = db.collection("households").doc(householdId);
  const [household, config] = await Promise.all([
    house.get(),
    house.collection("home-automation").doc("config").get(),
  ]);
  if (!household.exists || household.get("deletingAt")) return 0;
  const timeZone = safeTimeZone(household.get("timeZone"));
  const notices = evaluateAlerts({
    entities, rules: readAlertRules(config.get("alerts")), timeZone, now,
  });
  if (!notices.length) return 0;
  const quiet = inLocalWindow(
    readLocalWindow(household.get("quietHours")), timeZone, now);
  return writeAlertNotices(db, householdId, notices, quiet, now, Timestamp);
};
