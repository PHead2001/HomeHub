// What an account's departure from a household keeps (docs/modules/
// household-governance/README.md, "Removal"): shared by the household server
// actions (src/lib/server/household-membership.ts) and the hourly guest-pass
// sweep (functions/src/guest-pass-sweep.ts), so both remove a person the
// same way. Pure: callers read in their transaction and write what these
// return.

import {randomBytes} from "node:crypto";
import {foldLegacyStatsKeys, readChoreStats} from "./chore-stats";
import {formerMemberKey} from "./former-member";

/** A chore or template read by an assignment query. */
export type AssignedDoc = {
  ref: {path: string};
  get(field: string): unknown;
};

/**
 * The chores or templates that are really the departing person's. Records
 * found by their email are theirs. Records found by their uid are theirs
 * unless they also carry another person's email: an older client that
 * reassigns a record rewrites only the email, so the uid is stale and the
 * email (`shared/assignee.ts`) names the real assignee.
 * @param {D[]} byEmail Records whose `assignedToEmail` is theirs.
 * @param {D[]} byUid Records whose `assignedToUid` is theirs.
 * @param {string} email Their email ("" when unknown).
 * @return {D[]} Their records, each once.
 */
export const ownedAssignments = <D extends AssignedDoc>(
  byEmail: readonly D[],
  byUid: readonly D[],
  email: string,
): D[] => {
  const found = new Map<string, D>();
  byEmail.forEach((d) => found.set(d.ref.path, d));
  const own = email.trim().toLowerCase();
  byUid.forEach((d) => {
    const stored = d.get("assignedToEmail");
    const other = typeof stored === "string" && stored.trim() !== "" &&
      stored.trim().toLowerCase() !== own;
    if (!other) found.set(d.ref.path, d);
  });
  return [...found.values()];
};

/** The household's private settlement document: `ops/former-members`. */
export const FORMER_MEMBERS_PATH = ["ops", "former-members"] as const;

/**
 * The merge-write that records a departing account's uid as the settled
 * identity of their email (`identities.<former-member key>` = uid), so the
 * ops scripts (scripts/ops/former-member-key.mjs) can still credit chores
 * that name them only by email. The key is an HMAC under the household's
 * secret, created here when missing; no email is stored.
 * @param {object | undefined} ops The settlement document's data, if any.
 * @param {string} uid Their uid.
 * @param {string | null | undefined} email Their email.
 * @param {Date} now Current instant.
 * @return {object | null} Fields to merge, or null when there is no email.
 */
export const departedIdentityFields = (
  ops: Record<string, unknown> | undefined,
  uid: string,
  email: string | null | undefined,
  now: Date,
): Record<string, unknown> | null => {
  if (!uid || typeof email !== "string" || !email.trim()) return null;
  const stored = typeof ops?.secret === "string" && ops.secret.trim() ?
    ops.secret.trim() : "";
  const secret = stored || randomBytes(32).toString("base64");
  return {
    ...(stored ? {} : {secret, createdAt: now}),
    identities: {[formerMemberKey(secret, email)]: uid},
  };
};

/** The folded stats fields a departure writes. */
export type StatsFields = {byAssignee: unknown; names: unknown};

/** A yearly chore-stats document read in the departure's transaction. */
export type StatsDoc = {id: string; data(): unknown};

/**
 * The stats documents whose legacy email-derived key for the departing
 * person must be folded into their uid key (`foldLegacyStatsKeys`), with the
 * fields to write; documents that would not change are left out.
 * @param {S[]} statsDocs The household's `stats` documents.
 * @param {string} uid Their uid.
 * @param {string | null | undefined} email Their email.
 * @return {Array} The documents and their new `byAssignee` and `names`.
 */
export const departingStatsUpdates = <S extends StatsDoc>(
  statsDocs: readonly S[],
  uid: string,
  email: string | null | undefined,
): Array<{doc: S; fields: StatsFields}> => {
  if (!uid || typeof email !== "string" || !email.trim()) return [];
  const updates: Array<{doc: S; fields: StatsFields}> = [];
  for (const statsDoc of statsDocs) {
    if (!/^chores-\d{4}$/.test(statsDoc.id)) continue;
    const year = Number(statsDoc.id.replace(/^chores-/, ""));
    const before = readChoreStats(statsDoc.data(), year);
    const after = foldLegacyStatsKeys(
      {...before, aliases: undefined}, [{uid, email}]);
    const same = (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b);
    if (same(after.byAssignee, before.byAssignee) &&
      same(after.names, before.names)) continue;
    updates.push({doc: statsDoc,
      fields: {byAssignee: after.byAssignee, names: after.names}});
  }
  return updates;
};
