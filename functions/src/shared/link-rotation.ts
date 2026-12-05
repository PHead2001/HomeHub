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
// runs it (`rotateHouseholdLinks`), and hourly upkeep resumes one that
// stopped. Per file: a new token is added beside the old one, every stored
// URL in the household is pointed at the new token, then the old token is
// dropped, so remaining members never see a broken image. Re-runnable:
// stored URLs are set to each object's current token, not swapped old for
// new. Profile photos under users/ are not household files and are not
// rotated (see docs/modules/household-governance/README.md, "Removal").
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
const MARKER = "homehubLinkRotation";

type MillisLike = {toMillis(): number};
type TimestampFactory = {fromMillis(ms: number): unknown};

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
 * household's download links to be rotated. Several departures before a run
 * share one rotation.
 * @param {object} tx The departure's transaction.
 * @param {DocumentReference} household The household document.
 * @param {Date} now The departure's instant.
 * @param {TimestampFactory} Timestamp Timestamp from the caller's SDK copy.
 */
export const requestLinkRotation = (
  tx: {set(ref: DocumentReference, data: object, options: object): unknown},
  household: DocumentReference,
  now: Date,
  Timestamp: TimestampFactory,
): void => {
  tx.set(household.collection(LINK_ROTATION_PATH[0])
    .doc(LINK_ROTATION_PATH[1]),
  {requestedAt: Timestamp.fromMillis(now.getTime())}, {merge: true});
};

/**
 * Whether a rotation document asks for a run: requested after the last
 * completed one.
 * @param {object | undefined} data The rotation document's data.
 * @return {boolean} True when a run is due.
 */
export const linkRotationDue = (
  data: Record<string, unknown> | undefined,
): boolean => {
  const requested = millis(data?.requestedAt);
  const done = millis(data?.completedFor);
  return requested !== null && (done === null || done < requested);
};

/**
 * A Storage download URL's bucket, object path and token, or null for any
 * other string (production and emulator hosts alike).
 * @param {string} value Any string.
 * @return {object | null} The parts, or null.
 */
export const parseDownloadUrl = (
  value: string,
): {bucket: string; path: string; token: string | null} | null => {
  const match = /^https?:\/\/[^/]+\/v0\/b\/([^/]+)\/o\/([^?#]+)\?([^#]*)$/
    .exec(value);
  if (!match) return null;
  let path: string;
  try {
    path = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  const params = new URLSearchParams(match[3]);
  return {bucket: match[1], path, token: params.get("token")};
};

/**
 * A copy of `value` whose download URLs for the rotated objects carry each
 * object's current token, and whether anything changed. Strings, arrays and
 * maps at any depth; other values (Timestamps, references) are kept as is.
 * @param {unknown} value A stored value.
 * @param {string} bucket The household files' bucket.
 * @param {Map<string, string>} current Object path to current token.
 * @return {object} The value and whether it changed.
 */
export const pointAtCurrentTokens = (
  value: unknown,
  bucket: string,
  current: ReadonlyMap<string, string>,
): {value: unknown; changed: boolean} => {
  if (typeof value === "string") {
    const url = parseDownloadUrl(value);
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
      const result = pointAtCurrentTokens(item, bucket, current);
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
      const result = pointAtCurrentTokens(item, bucket, current);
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

/**
 * Points every stored download URL in one document (and, recursively, its
 * subcollections) at the current tokens. A document changed meanwhile is
 * read again (the update is conditional on its update time).
 * @param {DocumentReference} ref The document.
 * @param {string} bucket The bucket name.
 * @param {Map<string, string>} current Object path to current token.
 * @return {Promise<number>} How many documents were rewritten.
 */
const rewriteTree = async (
  ref: DocumentReference,
  bucket: string,
  current: ReadonlyMap<string, string>,
): Promise<number> => {
  let rewritten = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    const snap: DocumentSnapshot = await ref.get();
    if (!snap.exists) break;
    const patch: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(snap.data() ?? {})) {
      const result = pointAtCurrentTokens(value, bucket, current);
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
        .map((doc) => rewriteTree(doc, bucket, current)));
      rewritten += counts.reduce((sum, count) => sum + count, 0);
    }
  }
  return rewritten;
};

/** What a rotation run did. */
export type LinkRotationOutcome =
  | {status: "idle" | "busy"}
  | {status: "done"; files: number; documents: number};

/**
 * Runs a requested rotation for one household, or returns `idle` (nothing
 * due) or `busy` (another run holds the lease). Safe to call repeatedly
 * and after a crash at any step.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {RotationBucket} bucket The household files' bucket.
 * @param {string} householdId The household.
 * @param {Date} now Current instant.
 * @param {TimestampFactory} Timestamp Timestamp from the same SDK as `db`.
 * @return {Promise<LinkRotationOutcome>} What happened.
 */
export const rotateHouseholdLinks = async (
  db: Firestore,
  bucket: RotationBucket,
  householdId: string,
  now: Date,
  Timestamp: TimestampFactory,
): Promise<LinkRotationOutcome> => {
  const house = db.collection("households").doc(householdId);
  const jobRef = house.collection(LINK_ROTATION_PATH[0])
    .doc(LINK_ROTATION_PATH[1]);
  const runId = randomUUID();
  const claim = await db.runTransaction(async (tx) => {
    const [job, home] = await tx.getAll(jobRef, house);
    if (!job.exists || !linkRotationDue(job.data())) return null;
    const lease = millis(job.get("leaseUntil"));
    if (lease !== null && lease > now.getTime()) return "busy" as const;
    const target = millis(job.get("requestedAt"))!;
    tx.set(jobRef, {
      runId,
      leaseUntil: Timestamp.fromMillis(now.getTime() + LINK_ROTATION_LEASE_MS),
    }, {merge: true});
    return {target, deleting: Boolean(home.get("deletingAt"))};
  });
  if (claim === null) return {status: "idle"};
  if (claim === "busy") return {status: "busy"};

  const current = new Map<string, string>();
  const rotated: RotationFile[] = [];
  if (!claim.deleting) {
    const marker = String(claim.target);
    for (const folder of ROTATED_FOLDERS) {
      const [files] = await bucket.getFiles({
        prefix: "households/" + householdId + "/" + folder,
      });
      for (const file of files) {
        const [meta] = await file.getMetadata();
        const custom = meta.metadata ?? {};
        const tokens = tokenList(custom[TOKENS]);
        if (tokens.length === 0) continue;
        // Added by an earlier attempt of this same rotation: reuse it.
        let token = tokens[tokens.length - 1];
        if (custom[MARKER] !== marker) {
          token = randomUUID();
          await file.setMetadata({metadata: {
            [TOKENS]: [...tokens, token].join(","), [MARKER]: marker,
          }});
        }
        current.set(file.name, token);
        rotated.push(file);
      }
    }
  }
  const documents = current.size > 0 ?
    await rewriteTree(house, bucket.name, current) : 0;
  // Only now do the old links stop working.
  for (const file of rotated) {
    await file.setMetadata({metadata: {
      [TOKENS]: current.get(file.name)!, [MARKER]: null,
    }});
  }
  await db.runTransaction(async (tx) => {
    const job = await tx.get(jobRef);
    if (job.get("runId") !== runId) return;
    tx.set(jobRef, {
      completedFor: Timestamp.fromMillis(claim.target),
      completedAt: Timestamp.fromMillis(now.getTime()),
      files: rotated.length,
      documents,
      leaseUntil: null,
      runId: null,
    }, {merge: true});
  });
  return {status: "done", files: rotated.length, documents};
};
