// Audit 3 HH-11 (second half): download links to household files stop
// working once someone leaves. A Storage download URL carries a token
// (`?alt=media&token=…`) that works without signing in, so a person who
// copied the link of a pet photo, a product image, a kid's photo or a
// maintenance receipt kept it after removal. Storage rules already refuse
// them a new link (every household path needs current membership), so
// rotating the tokens ends the old links.
//
// A departure (leaving, removal, an ended account guest pass) requests a
// rotation in its own transaction (`requestLinkRotation`); a Cloud Function
// runs it (`rotateHouseholdLinks`), and hourly upkeep nudges one that
// stopped. Per file: a new token is added beside the old one, every stored
// URL in the household is pointed at the new token, then the old token is
// dropped, so remaining members never see a broken image. Re-runnable:
// stored URLs are set to each object's current token, not swapped old for
// new, and a rerun adds a fresh token again. Profile photos under users/
// are not household files and are not rotated (see
// docs/modules/household-governance/README.md, "Download links after a
// departure").
import {randomUUID} from "node:crypto";
import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore,
} from "firebase-admin/firestore";

/** The household's rotation document: `ops/link-rotation`. */
export const LINK_ROTATION_PATH = ["ops", "link-rotation"] as const;

/** Household folders whose files are rotated (all need membership to read). */
export const ROTATED_FOLDERS = [
  "pets/", "barcode-library/", "maintenance/", "members/",
] as const;

/** How long a run holds the job before another may take over. */
export const LINK_ROTATION_LEASE_MS = 9 * 60 * 1000;

const TOKENS = "firebaseStorageDownloadTokens";

type MillisLike = {toMillis(): number};
type TimestampFactory = {fromMillis(ms: number): unknown};
type FieldValueFactory = {
  increment(n: number): unknown;
  serverTimestamp(): unknown;
};

/**
 * The trusted download origins: Firebase Storage's, and an emulator's only
 * while running against the emulator.
 * @param {object} env The environment.
 * @return {string[]} The origins.
 */
export const downloadOrigins = (
  env: Partial<Record<string, string | undefined>> = process.env,
): string[] => [
  "https://firebasestorage.googleapis.com",
  ...(env.FIREBASE_STORAGE_EMULATOR_HOST ?
    ["http://" + env.FIREBASE_STORAGE_EMULATOR_HOST] : []),
];

/** The part of a Storage file the rotation uses. */
export type RotationFile = {
  name: string;
  getMetadata(): Promise<[{metadata?: Record<string, unknown> | null}]>;
  setMetadata(
    metadata: {metadata: Record<string, string | null>},
  ): Promise<unknown>;
};

/** The part of a Storage bucket the rotation uses. */
export type RotationBucket = {
  name: string;
  getFiles(query: {prefix: string}): Promise<[RotationFile[]]>;
};

const millis = (value: unknown): number | null =>
  value && typeof (value as MillisLike).toMillis === "function" ?
    (value as MillisLike).toMillis() : null;

/**
 * Inside a departure's transaction (after its reads): asks for the
 * household's download links to be rotated. Requests are counted with an
 * increment, so they are ordered by commit, never by when a transaction
 * started: a departure that commits after a run started is always due again.
 * Several departures before a run share one rotation.
 * @param {object} tx The departure's transaction.
 * @param {DocumentReference} household The household document.
 * @param {FieldValueFactory} FieldValue FieldValue from the caller's SDK.
 */
export const requestLinkRotation = (
  tx: {set(ref: DocumentReference, data: object, options: object): unknown},
  household: DocumentReference,
  FieldValue: FieldValueFactory,
): void => {
  tx.set(household.collection(LINK_ROTATION_PATH[0])
    .doc(LINK_ROTATION_PATH[1]), {
    requests: FieldValue.increment(1),
    requestedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
};

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

/**
 * Whether a rotation document asks for a run: more requests than the last
 * completed run covered.
 * @param {object | undefined} data The rotation document's data.
 * @return {boolean} True when a run is due.
 */
export const linkRotationDue = (
  data: Record<string, unknown> | undefined,
): boolean => count(data?.requests) > count(data?.completedThrough);

/**
 * Whether stored URLs should still be repaired: a rotation finished
 * recently, and a save that was in flight may have written a URL with a
 * token that no longer works.
 * @param {object | undefined} data The rotation document's data.
 * @param {Date} now Current instant.
 * @return {boolean} True while the repair window is open.
 */
export const linkRepairDue = (
  data: Record<string, unknown> | undefined,
  now: Date,
): boolean => {
  const until = millis(data?.repairUntil);
  return until !== null && until > now.getTime();
};

/**
 * A Storage download URL's bucket, object path and token, or null for any
 * other string. Only a trusted origin counts (`downloadOrigins`): a URL that
 * names a household file on any other host is never given a fresh token, so
 * a planted link can't send one elsewhere.
 * @param {string} value Any string.
 * @param {string[]} origins Trusted origins.
 * @return {object | null} The parts, or null.
 */
export const parseDownloadUrl = (
  value: string,
  origins: readonly string[] = downloadOrigins(),
): {bucket: string; path: string; token: string | null} | null => {
  const match = /^(https?:\/\/[^/]+)\/v0\/b\/([^/]+)\/o\/([^?#]+)\?([^#]*)$/
    .exec(value);
  if (!match || !origins.includes(match[1])) return null;
  let path: string;
  try {
    path = decodeURIComponent(match[3]);
  } catch {
    return null;
  }
  const params = new URLSearchParams(match[4]);
  return {bucket: match[2], path, token: params.get("token")};
};

/**
 * A copy of `value` whose download URLs for the rotated objects carry each
 * object's current token, and whether anything changed. Strings, arrays and
 * maps at any depth; other values (Timestamps, references) are kept as is.
 * @param {unknown} value A stored value.
 * @param {string} bucket The household files' bucket.
 * @param {Map<string, string>} current Object path to current token.
 * @param {string[]} origins Trusted origins.
 * @return {object} The value and whether it changed.
 */
export const pointAtCurrentTokens = (
  value: unknown,
  bucket: string,
  current: ReadonlyMap<string, string>,
  origins: readonly string[] = downloadOrigins(),
): {value: unknown; changed: boolean} => {
  if (typeof value === "string") {
    const url = parseDownloadUrl(value, origins);
    if (!url || url.bucket !== bucket || url.token === null) {
      return {value, changed: false};
    }
    const token = current.get(url.path);
    if (!token || token === url.token) return {value, changed: false};
    const next = value.replace("token=" + url.token,
      "token=" + encodeURIComponent(token));
    return {value: next, changed: next !== value};
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = pointAtCurrentTokens(item, bucket, current, origins);
      changed = changed || result.changed;
      return result.value;
    });
    return {value: changed ? next : value, changed};
  }
  if (value && typeof value === "object" &&
      Object.getPrototypeOf(value) === Object.prototype) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const result = pointAtCurrentTokens(item, bucket, current, origins);
      changed = changed || result.changed;
      next[key] = result.value;
    }
    return {value: changed ? next : value, changed};
  }
  return {value, changed: false};
};

const tokenList = (raw: unknown): string[] =>
  typeof raw === "string" ?
    raw.split(",").map((token) => token.trim()).filter(Boolean) : [];

const APPROVED_ROLES = ["owner", "admin", "member", "child", "guest"];

/**
 * Whether a membership record may read household files now: an approved
 * role, active, and for a guest pass an `accessUntil` still ahead (as
 * storage.rules; a malformed value fails closed).
 * @param {DocumentSnapshot} snap The record.
 * @param {number} nowMs Current instant.
 * @return {boolean} True for a record with file access.
 */
const approvedRecord = (snap: DocumentSnapshot, nowMs: number): boolean => {
  if (!APPROVED_ROLES.includes(String(snap.get("role")))) return false;
  if ((snap.get("status") ?? "active") !== "active") return false;
  const until = snap.get("accessUntil");
  if (until === undefined || until === null) return true;
  const ms = millis(until);
  return ms !== null && ms > nowMs;
};

/**
 * Points every stored download URL in one document (and, recursively, its
 * subcollections) at the current tokens. A document changed meanwhile is
 * read again (the update is conditional on its update time).
 * @param {DocumentReference} ref The document.
 * @param {string} bucket The bucket name.
 * @param {Map<string, string>} current Object path to current token.
 * @param {string[]} origins Trusted origins.
 * @return {Promise<number>} How many documents were rewritten.
 */
const rewriteTree = async (
  ref: DocumentReference,
  bucket: string,
  current: ReadonlyMap<string, string>,
  origins: readonly string[],
): Promise<number> => {
  let rewritten = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    const snap: DocumentSnapshot = await ref.get();
    if (!snap.exists) break;
    // A membership record its own person may read while they can't read the
    // household's files (an applicant, an inactive or departing record, a
    // guest pass that has ended) is never given a fresh token: it could hand
    // one to someone without access.
    if (ref.parent.id === "members" && !approvedRecord(snap, Date.now())) {
      break;
    }
    const patch: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(snap.data() ?? {})) {
      const result = pointAtCurrentTokens(value, bucket, current, origins);
      if (result.changed) patch[field] = result.value;
    }
    if (Object.keys(patch).length === 0) break;
    try {
      await ref.update(patch, {lastUpdateTime: snap.updateTime!});
      rewritten++;
      break;
    } catch (error) {
      // FAILED_PRECONDITION: changed since it was read; read it again.
      if ((error as {code?: number}).code !== 9 || attempt === 4) throw error;
    }
  }
  for (const sub of await ref.listCollections()) {
    const docs = await sub.listDocuments();
    for (let start = 0; start < docs.length; start += 20) {
      const counts = await Promise.all(docs.slice(start, start + 20)
        .map((doc) => rewriteTree(doc, bucket, current, origins)));
      rewritten += counts.reduce((sum, n) => sum + n, 0);
    }
  }
  return rewritten;
};

/**
 * Every household file that has a download token, with its custom metadata.
 * @param {RotationBucket} bucket The household files' bucket.
 * @param {string} householdId The household.
 * @return {Promise<Array>} The files and their custom metadata.
 */
const householdFiles = async (
  bucket: RotationBucket,
  householdId: string,
): Promise<Array<{file: RotationFile; custom: Record<string, unknown>}>> => {
  const out: Array<{file: RotationFile; custom: Record<string, unknown>}> = [];
  for (const folder of ROTATED_FOLDERS) {
    const [files] = await bucket.getFiles({
      prefix: "households/" + householdId + "/" + folder,
    });
    for (const file of files) {
      const [meta] = await file.getMetadata();
      const custom = meta.metadata ?? {};
      if (tokenList(custom[TOKENS]).length > 0) out.push({file, custom});
    }
  }
  return out;
};

/**
 * Points every stored URL of a household file at that file's current token
 * (its newest one). Repairs a URL a save wrote with a token a rotation had
 * already dropped (an upload in flight during the rotation). Changes no
 * token.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {RotationBucket} bucket The household files' bucket.
 * @param {string} householdId The household.
 * @param {string[]} origins Trusted origins.
 * @return {Promise<number>} How many documents were rewritten.
 */
export const repairHouseholdLinks = async (
  db: Firestore,
  bucket: RotationBucket,
  householdId: string,
  origins: readonly string[] = downloadOrigins(),
): Promise<number> => {
  const current = new Map<string, string>();
  for (const {file, custom} of await householdFiles(bucket, householdId)) {
    const tokens = tokenList(custom[TOKENS]);
    current.set(file.name, tokens[tokens.length - 1]);
  }
  if (current.size === 0) return 0;
  return rewriteTree(db.collection("households").doc(householdId),
    bucket.name, current, origins);
};

/** What a rotation run did. */
export type LinkRotationOutcome =
  | {status: "idle" | "busy"}
  | {status: "done"; files: number; documents: number};

/** How long after a rotation stored URLs are still repaired. */
export const LINK_REPAIR_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Runs a requested rotation for one household, or returns `idle` (nothing
 * due) or `busy` (another run holds the lease). Safe to call repeatedly
 * and after a crash at any step.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {RotationBucket} bucket The household files' bucket.
 * @param {string} householdId The household.
 * @param {Date} now Current instant.
 * @param {TimestampFactory} Timestamp Timestamp from the same SDK as `db`.
 * @param {object} options `settleMs`: pause before the final repair pass;
 *     `origins`: trusted download origins.
 * @return {Promise<LinkRotationOutcome>} What happened.
 */
export const rotateHouseholdLinks = async (
  db: Firestore,
  bucket: RotationBucket,
  householdId: string,
  now: Date,
  Timestamp: TimestampFactory,
  options: {settleMs?: number; origins?: readonly string[]} = {},
): Promise<LinkRotationOutcome> => {
  const origins = options.origins ?? downloadOrigins();
  const house = db.collection("households").doc(householdId);
  const jobRef = house.collection(LINK_ROTATION_PATH[0])
    .doc(LINK_ROTATION_PATH[1]);
  const runId = randomUUID();
  const claim = await db.runTransaction(async (tx) => {
    const [job, home] = await tx.getAll(jobRef, house);
    if (!job.exists || !linkRotationDue(job.data())) return null;
    const lease = millis(job.get("leaseUntil"));
    if (lease !== null && lease > now.getTime()) return "busy" as const;
    tx.set(jobRef, {
      runId,
      leaseUntil: Timestamp.fromMillis(now.getTime() + LINK_ROTATION_LEASE_MS),
    }, {merge: true});
    return {
      target: count(job.get("requests")),
      deleting: Boolean(home.get("deletingAt")),
    };
  });
  if (claim === null) return {status: "idle"};
  if (claim === "busy") return {status: "busy"};

  const current = new Map<string, string>();
  const rotated: RotationFile[] = [];
  if (!claim.deleting) {
    for (const {file, custom} of await householdFiles(bucket, householdId)) {
      // Always a fresh token, never one already on the file (a token left by
      // an interrupted attempt, or anything a client put in the metadata):
      // the final step keeps only this one.
      const token = randomUUID();
      await file.setMetadata({metadata: {
        [TOKENS]: [...tokenList(custom[TOKENS]), token].join(","),
      }});
      current.set(file.name, token);
      rotated.push(file);
    }
  }
  let documents = current.size > 0 ?
    await rewriteTree(house, bucket.name, current, origins) : 0;
  // Only now do the old links stop working.
  for (const file of rotated) {
    await file.setMetadata({metadata: {[TOKENS]: current.get(file.name)!}});
  }
  if (rotated.length > 0) {
    // A save in flight may have written an old token meanwhile: repair it now,
    // and hourly upkeep repairs any later one for a day (`linkRepairDue`).
    await new Promise((resolve) => setTimeout(resolve, options.settleMs ?? 0));
    documents += await repairHouseholdLinks(db, bucket, householdId, origins);
  }
  await db.runTransaction(async (tx) => {
    const job = await tx.get(jobRef);
    if (job.get("runId") !== runId) return;
    tx.set(jobRef, {
      completedThrough: claim.target,
      completedAt: Timestamp.fromMillis(now.getTime()),
      repairUntil: rotated.length > 0 ?
        Timestamp.fromMillis(now.getTime() + LINK_REPAIR_WINDOW_MS) : null,
      files: rotated.length,
      documents,
      leaseUntil: null,
      runId: null,
    }, {merge: true});
  });
  return {status: "done", files: rotated.length, documents};
};
