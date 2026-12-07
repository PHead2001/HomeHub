// AU3-10: what the scheduled sensor check (functions/src/home-assistant-alerts.ts) last
// recorded for a household, at households/{h}/home-automation/alert-check (server-only), and
// how the Automation page says it. Pure: tests/unit/automation-alert-check.test.ts.
// "No result yet" and "failing" are kept apart from "checked": a page never implies the
// sensors are fine when HomeHub has not heard from them.

import { ALERT_CHECK_INTERVAL_MINUTES } from '@functions/shared/ha-alerts';
import { sinceLabel } from './entities';

export type AlertCheck = {
  /** ISO time of the last attempt, successful or not. */
  lastAttemptAt: string | null;
  /** ISO time of the last check that read states and ran the alerts. */
  lastSuccessAt: string | null;
  /** Why the last attempt failed; null when it succeeded. */
  lastFailure: string | null;
};

const iso = (value: unknown): string | null =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;

/** The stored record, or null when there is none (or nothing usable in it). */
export function readAlertCheck(value: unknown): AlertCheck | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  const check = {
    lastAttemptAt: iso(data.lastAttemptAt),
    lastSuccessAt: iso(data.lastSuccessAt),
    lastFailure: typeof data.lastFailure === 'string' && data.lastFailure.trim() ? data.lastFailure.trim().slice(0, 300) : null,
  };
  return check.lastAttemptAt || check.lastSuccessAt ? check : null;
}

/** A success older than this means the scheduled check has stopped running. */
export const ALERT_CHECK_STALE_MINUTES = ALERT_CHECK_INTERVAL_MINUTES * 4;

export type AlertCheckView = { tone: 'ok' | 'pending' | 'warning'; text: string };

const ago = (at: string, now: Date) => {
  const label = sinceLabel(at, now);
  return label === 'just now' ? 'just now' : `${label} ago`;
};

/** One line for the Automation page. */
export function describeAlertCheck(check: AlertCheck | null, now: Date): AlertCheckView {
  const every = `every ${ALERT_CHECK_INTERVAL_MINUTES} minutes`;
  if (!check) {
    return { tone: 'pending', text: `Sensor alerts: no background check has finished yet. HomeHub checks ${every}, even with no screen open.` };
  }
  const lastGood = check.lastSuccessAt ? `Last successful check ${ago(check.lastSuccessAt, now)}.` : 'No check has succeeded yet.';
  if (check.lastFailure) {
    return { tone: 'warning', text: `Sensor alerts: the last background check failed: ${check.lastFailure} ${lastGood}` };
  }
  if (!check.lastSuccessAt) {
    return { tone: 'pending', text: `Sensor alerts: no background check has finished yet. HomeHub checks ${every}, even with no screen open.` };
  }
  const minutes = (now.getTime() - Date.parse(check.lastSuccessAt)) / 60000;
  if (minutes > ALERT_CHECK_STALE_MINUTES) {
    return { tone: 'warning', text: `Sensor alerts: the background check has not run for a while. ${lastGood} It should run ${every}.` };
  }
  return { tone: 'ok', text: `Sensor alerts: checked ${ago(check.lastSuccessAt, now)} in the background, ${every}, even with no screen open.` };
}
