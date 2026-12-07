import {
  onDocumentCreated, onDocumentUpdated, onDocumentWritten,
} from "firebase-functions/v2/firestore";
import {onSchedule} from "firebase-functions/v2/scheduler";
import {defineSecret} from "firebase-functions/params";
import {applicationDefault, getApp, initializeApp} from "firebase-admin/app";
import {
  FieldPath,
  FieldValue,
  getFirestore,
  Timestamp,
  type DocumentReference,
  type WriteResult,
} from "firebase-admin/firestore";
import {getMessaging, type MulticastMessage} from "firebase-admin/messaging";
import * as logger from "firebase-functions/logger";
import {
  readMemberContacts, runHouseholdReminders, sweepDeviceRevocations,
} from "./reminders";
import {sweepEndedGuestPasses} from "./guest-pass-sweep";
import {
  sweepExpiredProofUploads, sweepOrphanProofPhotos, type ProofSweepBucket,
} from "./chore-proof-sweep";
import {sweepExpiredLibraryPhotoUploads} from "./library-photo-sweep";
import {getAuth} from "firebase-admin/auth";
import {getStorage} from "firebase-admin/storage";
import {resumePetDeletions, type PetPhotoBucket} from "./shared/pet-delete";
import {
  resumeMaintenanceDeletions, type MaintenanceFileBucket,
} from "./shared/maintenance-delete";
import {withContactEmails} from "./shared/member-contact";
import {
  downloadOrigins, firebaseTokenRemover, linkRepairDue, linkRotationDue,
  repairHouseholdLinks, rotateHouseholdLinks, type RotationBucket,
} from "./shared/link-rotation";
import {
  clampText,
  isApprovedMember,
  pushOnCreate,
  pushOnUpdate,
  releasedUids,
  safeDeepLink,
  selectRecipientEmails,
  type MemberRecord,
} from "./push-policy";
import {filterRecipientsByCategory} from "./shared/push-audience";
import {pushActionsFor} from "./shared/push-actions";
import {
  pushHoldUntil, pushTtlSeconds, readLocalWindow,
} from "./shared/push-hold";
import {safeTimeZone} from "./shared/calendar";
import {releaseHeldPushes} from "./held-pushes";
import {
  ALERT_CHECK_SCHEDULE, sweepHomeAssistantAlerts,
} from "./home-assistant-alerts";
import {readTokenKeyring} from "./shared/ha-token-crypto";
import {mutesCategory, readPushPrefs} from "./shared/push-prefs";
import {
  memberCanView,
  resolvePushImage,
  webpushNotification,
  type PushImage,
} from "./shared/push-media";

initializeApp();

const db = getFirestore();
const messaging = getMessaging();

type TokenOwner = {
  token: string;
  // Every document that holds this token: the owner-only
  // users/{email}/private/push doc and, until the migration empties it, the
  // legacy users/{email}.fcmTokens field.
  refs: DocumentReference[];
  showImage: boolean;
};

// Firestore reads for the push image. Paths are built by push-media from the
// trigger's own householdId, so reads never leave that household.
const readDoc = async (path: string) => (await db.doc(path).get()).data();

/**
 * Sends one notification document as a push to its approved recipients and
 * removes tokens FCM reports as invalid.
 * @param {string} householdId Household from the document path.
 * @param {string} notificationId Notification document ID (the push tag).
 * @param {Record<string, unknown>} notificationData The document.
 * @param {string[]} onlyUids Send only to these members (a held push
 *   released by upkeep); every addressed member when absent.
 * @return {Promise<unknown>} Settles when sending and cleanup are done.
 */
const deliverPush = async (
  householdId: string,
  notificationId: string,
  notificationData: Record<string, unknown>,
  onlyUids?: string[],
) => {
  if (notificationData.householdId !== householdId) {
    logger.warn("Notification householdId does not match its path.");
    return;
  }

  // Membership records are the only authority for who receives a push.
  const house = db.collection("households").doc(householdId);
  const membersSnap = await house.collection("members").get();
  const records: MemberRecord[] = membersSnap.docs
    .map((doc) => ({uid: doc.id, ...doc.data()}));
  // Emails come only from each approved member's contact document; any
  // legacy email on a membership record is ignored. A failed read is
  // retried briefly; if it keeps failing, readMemberContacts throws and
  // the invocation fails (logged as an error, nothing sent; neither trigger
  // has retries, so a notification is never pushed twice).
  const members = withContactEmails(records, await readMemberContacts(
    house, records.filter(isApprovedMember).map((m) => m.uid)));
  // Members who cannot see this category in the app (for example no
  // pets.view for a pets reminder) get no push at all, matching the bell.
  const uidByEmail = new Map(members.filter(isApprovedMember)
    .flatMap((m) => typeof m.email === "string" ?
      [[m.email.toLowerCase(), m.uid] as const] : []));
  const only = onlyUids ? new Set(onlyUids) : null;
  // NO-11: the person who caused it (for example the one who transferred
  // ownership) is not pushed about it; it is still in their bell.
  const creator = typeof notificationData.createdByUid === "string" ?
    notificationData.createdByUid : null;
  const addressed = filterRecipientsByCategory(
    members.filter(isApprovedMember),
    selectRecipientEmails(members, notificationData),
    notificationData.category)
    .filter((email) => {
      const uid = uidByEmail.get(email.toLowerCase()) ?? "";
      return (!only || only.has(uid)) && uid !== creator;
    });
  if (addressed.length === 0) {
    logger.log("No approved recipients for notification.");
    return;
  }

  // Each addressed member's push document (tokens and, NO-24, their own
  // preferences) and legacy profile tokens, read once.
  const addressedDocs = await Promise.all(
    addressed.map((email) => {
      const profileRef = db.collection("users").doc(email);
      return Promise.all([
        profileRef.collection("private").doc("push").get(),
        profileRef.get(),
      ]);
    }),
  );
  const docsByEmail = new Map(addressed.map((email, index) =>
    [email, addressedDocs[index]] as const));
  const prefsOf = (email: string) =>
    readPushPrefs(docsByEmail.get(email)?.[0].data()?.prefs);

  // NO-3 and household quiet hours (16.3): a push that may not be sent now
  // is recorded on the notification and sent by hourly upkeep
  // (./held-pushes.ts). NO-24: a member who muted the category gets no push,
  // and a member's own quiet hours hold theirs. The notification itself is
  // already in the bell.
  const householdData = (await house.get()).data() ?? {};
  const timeZone = safeTimeZone(householdData.timeZone);
  const audience = notificationData.audience;
  const householdWide = Array.isArray(audience) ? audience.includes("*") :
    !notificationData.targetUserUid && !notificationData.targetUserEmail;
  const now = new Date();
  const held = new Map<string, Date>();
  const recipientEmails = addressed.filter((email) => {
    const prefs = prefsOf(email);
    if (mutesCategory(prefs, notificationData.category)) return false;
    const uid = uidByEmail.get(email.toLowerCase());
    const until = uid ? pushHoldUntil({
      now, timeZone, householdWide,
      morningHold: notificationData.holdUntilMorning === true,
      householdQuiet: readLocalWindow(householdData.quietHours),
      memberQuiet: prefs.quietHours,
    }) : null;
    if (uid && until) held.set(uid, until);
    return !until;
  });
  if (held.size > 0) {
    const times = [...held.values()].map((d) => d.getTime());
    const stored = notificationData.pushHeldNext as Timestamp | undefined;
    if (stored && typeof stored.toMillis === "function") {
      times.push(stored.toMillis());
    }
    const pairs = [...held].flatMap(([uid, until]) =>
      [new FieldPath("pushHeld", uid), Timestamp.fromDate(until)]);
    await house.collection("notifications").doc(notificationId).update(
      "pushHeldNext", Timestamp.fromMillis(Math.min(...times)), ...pairs);
    logger.log("Push held for later.", {held: held.size});
  }
  if (recipientEmails.length === 0) return;

  const image: PushImage | null = await resolvePushImage(
    readDoc, householdId, notificationData,
    getApp().options.storageBucket ?? "");
  // Only recipients who could open the pet or product in the app see its
  // picture; everyone else gets the same push without the image.
  const canSeeImage = (email: string): boolean => {
    if (!image) return false;
    const lower = email.toLowerCase();
    const member = members.find((m) => isApprovedMember(m) &&
      typeof m.email === "string" && m.email.toLowerCase() === lower);
    return member ? memberCanView(member, image.permission) : false;
  };

  const tokenOwners: TokenOwner[] = [];
  recipientEmails.forEach((email) => {
    const docs = docsByEmail.get(email) ?? [];
    const showImage = canSeeImage(email);
    const byToken = new Map<string, TokenOwner>();
    for (const tokenDoc of docs) {
      const raw = tokenDoc.data()?.fcmTokens;
      const tokens: unknown[] = Array.isArray(raw) ? raw : [];
      for (const token of tokens) {
        if (typeof token !== "string") continue;
        const owner = byToken.get(token) ?? {token, refs: [], showImage};
        owner.refs.push(tokenDoc.ref);
        byToken.set(token, owner);
      }
    }
    tokenOwners.push(...byToken.values());
  });

  if (tokenOwners.length === 0) {
    logger.log("No FCM tokens found for notification recipients.");
    return;
  }

  const title = clampText(notificationData.title, "HomeHub", 120);
  const body = clampText(
    notificationData.message, "You have a new notification.", 500);
  const tag = notificationId;
  const actions = pushActionsFor(notificationData);
  const ttl = pushTtlSeconds(notificationData.holdUntilMorning === true,
    new Date(), timeZone);
  const groups = [true, false]
    .map((withImage) => tokenOwners.filter((o) => o.showImage === withImage))
    .filter((group) => group.length > 0);

  const tokensToRemove: Promise<WriteResult>[] = [];
  for (const group of groups) {
    const options = webpushNotification(
      tag, group[0].showImage && image ? image.url : null);
    const payload: MulticastMessage = {
      notification: {title, body},
      webpush: {
        headers: {TTL: String(ttl)},
        fcmOptions: {link: safeDeepLink(notificationData.deepLink)},
        notification: options,
        // The service worker's own display reads these (the SDK does not
        // pass badge or tag through to onBackgroundMessage). NO-23: action
        // buttons that open in-app links; the worker re-checks them.
        data: {
          tag: options.tag, badge: options.badge,
          ...(actions.length > 0 ? {actions: JSON.stringify(actions)} : {}),
        },
      },
      tokens: group.map((entry) => entry.token),
    };

    const response = await messaging.sendEachForMulticast(payload);
    logger.log("Push notification send completed.", {
      successCount: response.successCount,
      failureCount: response.failureCount,
      withImage: Boolean(options.image),
    });

    response.responses.forEach((result, index) => {
      const error = result.error;
      if (result.success || !error) return;
      logger.error("Failure sending notification.", {code: error.code});
      if (
        error.code === "messaging/invalid-registration-token" ||
        error.code === "messaging/registration-token-not-registered"
      ) {
        for (const ref of group[index].refs) {
          tokensToRemove.push(ref.update({
            fcmTokens: FieldValue.arrayRemove(
              group[index].token),
          }));
        }
      }
    });
  }

  return Promise.all(tokensToRemove);
};

export const sendPushOnNewNotification = onDocumentCreated(
  "households/{householdId}/notifications/{notificationId}",
  async (event) => {
    const notificationData = event.data?.data();
    if (!notificationData) {
      logger.log("No data in notification, exiting.");
      return;
    }
    if (!pushOnCreate(notificationData)) {
      logger.log("Notification created silently.");
      return;
    }
    return deliverPush(event.params.householdId, event.params.notificationId,
      notificationData);
  },
);

// A notification updated in place is pushed again only when upkeep asks for
// it (`renotifyAt` moved): the per-person overdue notification when a chore
// the person was not told about becomes overdue. Every other update (read,
// dismiss, refresh, resolve) returns at once.
export const sendPushOnRenotify = onDocumentUpdated(
  "households/{householdId}/notifications/{notificationId}",
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;
    if (pushOnUpdate(before, after)) {
      return deliverPush(event.params.householdId,
        event.params.notificationId, after);
    }
    // A held push whose time has come (released by hourly upkeep).
    const uids = releasedUids(before, after);
    if (uids.length === 0) return;
    return deliverPush(event.params.householdId, event.params.notificationId,
      after, uids);
  },
);

// Audit 3 HH-11: a departure asks for the household's download links to be
// rotated (shared/link-rotation.ts); this runs it. Its own writes to the
// document trigger it again, which finds nothing due (or the next request).
// Hourly upkeep resumes a run that stopped.
export const rotateLinksOnRequest = onDocumentWritten(
  {document: "households/{householdId}/ops/link-rotation",
    timeoutSeconds: 540, retry: false},
  async (event) => {
    const after = event.data?.after.data();
    if (!after || !getApp().options.storageBucket) return;
    const bucket = getStorage().bucket() as unknown as RotationBucket;
    const now = new Date();
    if (linkRotationDue(after)) {
      // Production: Firebase Storage with the functions' own credentials;
      // the emulator (local runs) accepts "owner".
      const origins = downloadOrigins();
      const emulated = Boolean(process.env.FIREBASE_STORAGE_EMULATOR_HOST);
      const removeToken = firebaseTokenRemover(origins[origins.length - 1],
        async () => emulated ? "owner" :
          (await applicationDefault().getAccessToken()).access_token);
      const outcome = await rotateHouseholdLinks(db, bucket,
        event.params.householdId, now, Timestamp,
        {removeToken, settleMs: 30_000});
      logger.info("Download link rotation.", {
        householdId: event.params.householdId, ...outcome,
      });
      return;
    }
    // Upkeep's hourly nudge during the repair window.
    const before = event.data?.before.data();
    const nudged = after.repairNudgedAt &&
      !after.repairNudgedAt.isEqual?.(before?.repairNudgedAt);
    if (nudged && linkRepairDue(after, now)) {
      const repaired = await repairHouseholdLinks(db, bucket,
        event.params.householdId);
      if (repaired > 0) {
        logger.info("Repaired download links.", {
          householdId: event.params.householdId, repaired,
        });
      }
    }
  },
);

// Hourly upkeep for every household: maintenance and chore reminders, the
// next recurring chores, and finishing interrupted pet deletes. Runs without
// anyone opening the app. Each household is isolated so one failure is
// logged and never blocks the others.
export const householdUpkeep = onSchedule(
  {schedule: "every 60 minutes", timeZone: "UTC", retryCount: 0},
  async () => {
    const now = new Date();
    const ts = (d: Date) => Timestamp.fromDate(d);
    const households = await db.collection("households").select().get();
    const proofBucket = getApp().options.storageBucket ?
      getStorage().bucket() as unknown as ProofSweepBucket : null;
    const totals = {households: 0, failed: 0, generatedChores: 0,
      purgedChores: 0, expiredChores: 0, createdNotifications: 0,
      refreshedNotifications: 0,
      resolvedNotifications: 0, reopenedNotifications: 0};
    for (const household of households.docs) {
      // Guest passes that ended (HO-14): removed without anyone opening the
      // app, before the reminders, so an ended pass never takes a rotation
      // turn (the reminders also skip it). Isolated, so a failure never
      // blocks the reminders below.
      try {
        const ended = await sweepEndedGuestPasses(db, household.id, now);
        if (ended > 0) {
          logger.info("Removed ended guest passes.", {
            householdId: household.id, removed: ended,
          });
        }
      } catch (error) {
        totals.failed++;
        logger.error("Guest pass sweep failed.", {
          householdId: household.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // A download link rotation that stopped (HH-11): resumed once its
      // lease has passed. Isolated like the sweep above.
      if (proofBucket) {
        try {
          const job = await db.collection("households").doc(household.id)
            .collection("ops").doc("link-rotation").get();
          // Upkeep only nudges the rotation worker (rotateLinksOnRequest),
          // which has its own time budget: a run that stopped is resumed once
          // its lease has passed, and for a day after a rotation the stored
          // links are repaired.
          const data = job.data();
          const lease = data?.leaseUntil?.toMillis?.() ?? 0;
          if (job.exists && linkRotationDue(data) && lease <= now.getTime()) {
            await job.ref.update({nudgedAt: FieldValue.serverTimestamp()});
          } else if (job.exists && linkRepairDue(data, now)) {
            await job.ref.update({
              repairNudgedAt: FieldValue.serverTimestamp(),
            });
          }
        } catch (error) {
          totals.failed++;
          logger.error("Download link rotation failed.", {
            householdId: household.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // Kids' proof photos nothing points at any more (CH-30): a chore deleted,
      // paused or skipped while its photo waited, or a send that never came.
      try {
        // Expired upload tickets first (HH-12), then anything unreferenced.
        const tickets = await sweepExpiredProofUploads(db, proofBucket,
          household.id, now);
        if (tickets > 0) {
          logger.info("Removed expired chore proof upload tickets.", {
            householdId: household.id, tickets,
          });
        }
        const removed = await sweepOrphanProofPhotos(db, proofBucket,
          household.id, now);
        if (removed > 0) {
          logger.info("Removed unused chore proof photos.", {
            householdId: household.id, removed,
          });
        }
      } catch (error) {
        totals.failed++;
        logger.error("Chore proof photo sweep failed.", {
          householdId: household.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // A wall tablet's product photos no scan card took (SH3-23): the
      // ticket expired, so it is claimed and its photo removed.
      try {
        const photos = await sweepExpiredLibraryPhotoUploads(db, proofBucket,
          household.id, now);
        if (photos > 0) {
          logger.info("Removed unused tablet product photos.", {
            householdId: household.id, removed: photos,
          });
        }
      } catch (error) {
        totals.failed++;
        logger.error("Tablet product photo sweep failed.", {
          householdId: household.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        const result = await runHouseholdReminders(db, household.id, now, ts);
        // Pushes held for the morning or for quiet hours whose time has come.
        await releaseHeldPushes(db, household.ref, now, ts);
        totals.households++;
        totals.generatedChores += result.generatedChores;
        totals.purgedChores += result.purgedChores;
        totals.expiredChores += result.expiredChores;
        totals.createdNotifications += result.createdNotifications;
        totals.refreshedNotifications += result.refreshedNotifications;
        totals.resolvedNotifications += result.resolvedNotifications;
        totals.reopenedNotifications += result.reopenedNotifications;
      } catch (error) {
        totals.failed++;
        logger.error("Household upkeep failed.", {
          householdId: household.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Daily: finish the sign-out of removed, unpaired or re-paired wall
    // tablets (docs/modules/devices/README.md). Isolated like a household.
    try {
      const sweep = await sweepDeviceRevocations(db, getAuth(), now);
      if (sweep.ran) logger.info("Wall-tablet sign-out sweep finished.", sweep);
      if (sweep.failed > 0) totals.failed++;
    } catch (error) {
      totals.failed++;
      logger.error("Wall-tablet sign-out sweep failed.", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Finish any pet delete that stopped after its pet was gone (its
    // tombstone is still there): histories, photos and reminders
    // (docs/modules/pets/README.md). Isolated like a household.
    try {
      const bucket = getApp().options.storageBucket ?
        getStorage().bucket() as unknown as PetPhotoBucket : null;
      const pets = await resumePetDeletions(db, bucket, now, ts,
        (path, error) => logger.error("Resuming a pet delete failed.", {
          path, error: error instanceof Error ? error.message : String(error),
        }));
      if (pets.found > 0) logger.info("Pet delete resume finished.", pets);
      if (pets.failed > 0) totals.failed++;
    } catch (error) {
      totals.failed++;
      logger.error("Pet delete resume failed.", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Finish any maintenance delete (asset, vehicle or log with its files)
    // that stopped after its record was gone: logs kept as history, files,
    // reminders (docs/modules/maintenance-center/README.md).
    try {
      const bucket = getApp().options.storageBucket ?
        getStorage().bucket() as unknown as MaintenanceFileBucket : null;
      const records = await resumeMaintenanceDeletions(db, bucket, now, ts,
        FieldValue.delete(),
        (path, error) => logger.error("Resuming a maintenance delete failed.", {
          path, error: error instanceof Error ? error.message : String(error),
        }));
      if (records.found > 0) {
        logger.info("Maintenance delete resume finished.", records);
      }
      if (records.failed > 0) totals.failed++;
    } catch (error) {
      totals.failed++;
      logger.error("Maintenance delete resume failed.", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    logger.info("Household upkeep finished.", totals);
    if (totals.failed > 0) {
      // Surface partial failure in Error Reporting without retrying the rest.
      logger.error("Household upkeep had failures.", {failed: totals.failed});
    }
  },
);

// AU3-10: Home Assistant sensor alerts (leaks, smoke, batteries, filters and
// the household's rules) checked on the server every few minutes, whether or
// not any screen is open (./home-assistant-alerts.ts). The token key is the
// same Secret Manager secret the web app reads (apphosting.yaml,
// homehubHaTokenKeyK1), bound here under its own name and handed to the
// shared keyring as key id K1. Rotation: bind the new secret here too, add it
// below as K2 and make K2 current, keeping K1 until no token uses it.
const haTokenKeyK1 = defineSecret("homehubHaTokenKeyK1");

export const homeAssistantAlerts = onSchedule(
  // One instance taking one request at a time: a sweep never runs beside
  // another, even on a duplicate scheduler delivery (the per-household rate
  // budget already stops a repeat check; this also keeps the saved position
  // from being written by two sweeps at once).
  {schedule: ALERT_CHECK_SCHEDULE, timeZone: "UTC", retryCount: 0,
    timeoutSeconds: 240, maxInstances: 1, concurrency: 1,
    secrets: [haTokenKeyK1]},
  async () => {
    const key = haTokenKeyK1.value();
    const keyring = readTokenKeyring({
      HOMEHUB_HA_TOKEN_KEY_K1: key,
      HOMEHUB_HA_TOKEN_KEY_CURRENT: "K1",
      // Tokens still in the first version's form use the same secret.
      HOMEHUB_HA_TOKEN_KEY: key,
    });
    if (keyring.keys.size === 0) {
      logger.error("Home Assistant sensor check has no token key.");
      return;
    }
    const totals = await sweepHomeAssistantAlerts({
      db, Timestamp, keyring, now: new Date(),
      // Sampled per household after its states are read (AU3-10).
      clock: () => new Date(),
      logError: (message, detail) => logger.error(message, detail),
    });
    logger.info("Home Assistant sensor check finished.", totals);
  },
);
