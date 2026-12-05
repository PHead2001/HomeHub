// Hourly removal of guest passes that have ended (audit HO-14, HO-24; see
// docs/modules/household-governance/README.md, "Guest passes"). An ended
// pass already grants nothing (rules, server actions, push); this removes the
// record without anyone opening the app, as the Household page's
// expireGuestPassesAction also does. One transaction per record, which
// re-reads it and removes it only if its pass has still ended. An account is
// removed as removeAccountInTransaction removes one (shared/departure.ts):
// chores and templates assigned by email or uid (never one an older client
// reassigned to someone else), legacy stats keys folded, the email's settled
// identity recorded, a legacy memberEmails entry dropped.

import {
  FieldValue,
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
} from "firebase-admin/firestore";
import {unassignedChoreFields} from "./shared/assignee";
import {contactEmailOf} from "./shared/member-contact";
import {
  FORMER_MEMBERS_PATH,
  departedIdentityFields,
  departingStatsUpdates,
  ownedAssignments,
} from "./shared/departure";
import {guestPassCurrent} from "./push-policy";
import {requestLinkRotation} from "./shared/link-rotation";

/** The SDK values the sweep writes, from the same SDK copy as its db. */
export type FirestoreValues = {
  Timestamp: typeof Timestamp;
  FieldValue: typeof FieldValue;
};

/**
 * Removes every membership record of a household whose guest pass ended.
 * Accounts lose their record, contact and PIN documents, tablet PIN state,
 * profile pointer and open chores and templates; tablet passes (guest_
 * identities) their record and open chores. Logged as
 * member.guest_pass_ended with no person as the actor.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {string} householdId Household to sweep.
 * @param {Date} now Current instant.
 * @param {FirestoreValues} values Timestamp and FieldValue from the same
 *     firebase-admin copy as `db` (the default is this package's own; the
 *     server tests pass the app's, since a value from another copy of the SDK
 *     is refused).
 * @return {Promise<number>} How many passes were removed.
 */
export const sweepEndedGuestPasses = async (
  db: Firestore,
  householdId: string,
  now: Date,
  values: FirestoreValues = {Timestamp, FieldValue},
): Promise<number> => {
  const {Timestamp, FieldValue} = values;
  const house = db.collection("households").doc(householdId);
  const ended = await house.collection("members")
    .where("accessUntil", "<=", Timestamp.fromDate(now)).get();
  let removed = 0;
  for (const candidate of ended.docs) {
    const done = await db.runTransaction(async (tx) => {
      const uid = candidate.id;
      const memberRef = candidate.ref;
      const contactRef = memberRef.collection("private").doc("contact");
      const [home, member, contact] =
        await tx.getAll(house, memberRef, contactRef);
      if (!home.exists || home.get("deletingAt")) return false;
      if (!member.exists) return false;
      if (guestPassCurrent(member.get("accessUntil"), now.getTime())) {
        return false;
      }
      // As removeAccountInTransaction (src/lib/server/household-membership.ts):
      // the contact document's email, else one left on an older record.
      const email =
        contactEmailOf(contact.exists ? contact.data() : undefined) ||
        (typeof member.get("email") === "string" ?
          (member.get("email") as string).trim() : "");
      const profileRef = email ? db.collection("users").doc(email) : null;
      const devices = await tx.get(house.collection("devices"));
      // Assigned by email (older clients) or by uid; open chores only.
      const openChores = house.collection("chores")
        .where("isCompleted", "==", false);
      const templateCol = house.collection("chore-templates");
      const [profile, choresByUid, choresByEmail, templatesByUid,
        templatesByEmail, stats, ops, sessions, guards] = await Promise.all([
        profileRef ? tx.get(profileRef) : Promise.resolve(null),
        tx.get(openChores.where("assignedToUid", "==", uid)),
        email ? tx.get(openChores.where("assignedToEmail", "==", email)) :
          Promise.resolve(null),
        tx.get(templateCol.where("assignedToUid", "==", uid)),
        email ? tx.get(templateCol.where("assignedToEmail", "==", email)) :
          Promise.resolve(null),
        email ? tx.get(house.collection("stats")) : Promise.resolve(null),
        email ? tx.get(house.collection(FORMER_MEMBERS_PATH[0])
          .doc(FORMER_MEMBERS_PATH[1])) : Promise.resolve(null),
        Promise.all(devices.docs.map((d) => tx.get(
          d.ref.collection("pinSessions").where("memberUid", "==", uid)))),
        Promise.all(devices.docs.map((d) =>
          tx.get(d.ref.collection("pinGuards").doc(uid)))),
      ]);
      // A record found by uid that an older client reassigned by email only
      // is someone else's now, and is left alone.
      const chores = ownedAssignments(
        choresByEmail?.docs ?? [], choresByUid.docs, email);
      const templates = ownedAssignments(
        templatesByEmail?.docs ?? [], templatesByUid.docs, email);
      const iso = now.toISOString();
      const deletions: DocumentReference[] = [
        memberRef,
        contactRef,
        memberRef.collection("private").doc("pin"),
        memberRef.collection("private").doc("pinGuard"),
        ...sessions.flatMap((s) => s.docs.map((d) => d.ref)),
        ...guards.filter((g: DocumentSnapshot) => g.exists).map((g) => g.ref),
      ];
      deletions.forEach((ref) => tx.delete(ref));
      if (profileRef && profile?.exists &&
        profile.get("householdId") === householdId) {
        tx.set(profileRef,
          {householdId: null, role: "member", permissions: {}},
          {merge: true});
      }
      chores.forEach((d) => tx.update(d.ref, {
        ...unassignedChoreFields(),
        assignedToEmail: FieldValue.delete(),
      }));
      templates.forEach((d) => tx.update(d.ref, {
        assignedToUid: FieldValue.delete(),
        assignedToEmail: FieldValue.delete(),
        ...(d.get("recurrence") && typeof d.get("recurrence") === "object" ?
          {"recurrence.assignedToEmail": FieldValue.delete()} : {}),
      }));
      // Their archived credit and email-only completions stay one score
      // (as on removal): legacy stats keys fold into their uid, and their
      // uid is recorded as the settled identity of their email.
      if (stats) {
        departingStatsUpdates(stats.docs, uid, email)
          .forEach(({doc, fields}) => tx.update(doc.ref, fields));
      }
      if (ops) {
        const settled = departedIdentityFields(
          ops.exists ? ops.data() : undefined, uid, email, now);
        if (settled) tx.set(ops.ref, settled, {merge: true});
      }
      // HH-11: an account's copied download links stop working
      // (shared/link-rotation.ts); a tablet pass never had any.
      if (member.get("kind") !== "identity") {
        requestLinkRotation(tx, house, now, Timestamp);
      }
      const memberEmails = home.get("memberEmails");
      tx.update(house, {
        updatedAt: iso,
        ...(email && Array.isArray(memberEmails) ?
          {memberEmails: FieldValue.arrayRemove(email)} : {}),
      });
      const until = member.get("accessUntil");
      const untilMs = until && typeof until.toMillis === "function" ?
        until.toMillis() : null;
      tx.set(house.collection("auditLogs").doc(), {
        actorUid: null,
        actorEmail: null,
        actorName: null,
        action: "member.guest_pass_ended",
        targetUid: uid,
        targetEmail: email || null,
        targetName: typeof member.get("displayName") === "string" ?
          member.get("displayName") : null,
        createdAt: iso,
        details: {
          accessUntil: untilMs === null ?
            null : new Date(untilMs).toISOString(),
          tablet: member.get("kind") === "identity",
          by: "upkeep",
        },
      });
      return true;
    });
    if (done) removed++;
  }
  return removed;
};
