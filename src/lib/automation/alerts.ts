// AU-16 (maintenance from sensors) and AU-17 (automation notifications). The evaluation lives in
// functions/src/shared/ha-alerts.ts so the scheduled sensor check (AU3-10) and the read-time
// check in src/lib/server/home-assistant-snapshot.ts use the same code.
export { evaluateAlerts, inRuleWindow, isActive, type AlertNotice } from '@functions/shared/ha-alerts';
