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
// stopped. Per file: a new token is added beside the old one, the stored
// URLs (`URL_FIELDS`) are pointed at the new token, then the old token is
// dropped, so remaining members never see a broken image. Re-runnable:
// stored URLs are set to each object's current token, not swapped old for
// new, and a rerun adds a fresh token again. The profile photos of the
// people still in the household (`users/{uid}/avatars/`) are rotated the
// same way, with every copy of their link: the person's profile and their
// member record in each household (see
// docs/modules/household-governance/README.md, "Download links after a
// departure").
import {randomUUID} from "node:crypto";
import {contactEmailOf} from "./member-contact";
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
 * A stored download URL pointed at its object's current token, or null to
 * leave it as it is: not a trusted Firebase Storage URL of this bucket, not
 * a file under `allowedPrefix` (the files the record's readers may read
 * anyway), not rotated, or already current. A URL naming any other file is
 * never given a token, so nobody can obtain a file's token by writing its
 * path into a field they can read.
 * @param {unknown} value A stored value.
 * @param {string} bucket The household files' bucket.
 * @param {Map<string, string>} current Object path to current token.
 * @param {string} allowedPrefix The object path prefix this field may name.
 * @param {string[]} origins Trusted origins.
 * @return {string | null} The rewritten URL, or null.
 */
export const currentTokenUrl = (
  value: unknown,
  bucket: string,
  current: ReadonlyMap<string, string>,
  allowedPrefix: string,
  origins: readonly string[] = downloadOrigins(),
): string | null => {
  if (typeof value !== "string") return null;
  const url = parseDownloadUrl(value, origins);
  if (!url || url.bucket !== bucket || url.token === null) return null;
  if (!url.path.startsWith(allowedPrefix)) return null;
  const token = current.get(url.path);
  if (!token || token === url.token) return null;
  return value.replace("token=" + url.token,
    "token=" + encodeURIComponent(token));
};

/** Where stored URLs of household files live, and which files each may name. */
type UrlField = {
  /** Collection path under the household; "*" matches any document id. */
  path: readonly string[];
  fields: readonly string[];
  /** The household-relative prefix the field may name, or null: skip. */
  prefix: (doc: DocumentSnapshot) => string | null;
};

/**
 * Every field that stores a household file's download URL. Each may only
 * name files that everyone who can read the record may also read (the same
 * permission guards both), so a rewrite never gives a token to someone who
 * can't open the file. Any other copy of a URL is left alone (it stops
 * working, and the next save replaces it).
 */
export const URL_FIELDS: readonly UrlField[] = [
  {path: ["pets"], fields: ["photoUrl"], prefix: () => "pets/"},
  // Wall tablet product photos waiting for their card (SH3-23, server-only
  // tickets): before the library, so a product that takes a ticket's URL
  // while this runs is walked after it and gets the new token either way.
  {path: ["library-photo-uploads"], fields: ["imageUrl"],
    prefix: () => "barcode-library/tablet-"},
  {path: ["barcode-library"], fields: ["imageUrl"],
    prefix: () => "barcode-library/"},
  {path: ["shopping-lists", "*", "items"], fields: ["imageUrl"],
    prefix: () => "barcode-library/"},
  {path: ["maintenance-attachments"],
    fields: ["downloadUrl", "displayUrl", "thumbnailUrl"],
    prefix: () => "maintenance/"},
  {path: ["maintenance"], fields: ["receiptUrl"],
    prefix: () => "maintenance/"},
  // Kid profile photos: written only by the server, each in its own folder.
  {path: ["members"], fields: ["avatarUrl"],
    prefix: (doc) => /^kid_[A-Za-z0-9]{20}$/.test(doc.id) &&
      doc.get("kind") === "identity" ? "members/" + doc.id + "/avatar/" :
      null},
];

const tokenList = (raw: unknown): string[] =>
  typeof raw === "string" ?
    raw.split(",").map((token) => token.trim()).filter(Boolean) : [];

/**
 * The collections a `URL_FIELDS` path names, expanding "*" segments.
 * @param {DocumentReference} house The household document.
 * @param {string[]} path The path under the household.
 * @return {Promise<Array>} The collection references.
 */
const collectionsAt = async (
  house: DocumentReference,
  path: readonly string[],
): Promise<FirebaseFirestore.CollectionReference[]> => {
  let collections = [house.collection(path[0])];
  for (let index = 1; index < path.length; index += 2) {
    const next: FirebaseFirestore.CollectionReference[] = [];
    for (const collection of collections) {
      const docs = path[index] === "*" ?
        await collection.listDocuments() : [collection.doc(path[index])];
      docs.forEach((doc) => next.push(doc.collection(path[index + 1])));
    }
    collections = next;
  }
  return collections;
};

/**
 * Points one document's URL fields at the current tokens. The update is
 * conditional on the document's update time; a document changed meanwhile
 * is read again.
 * @param {DocumentReference} ref The document.
 * @param {string[]} fields The URL fields.
 * @param {function} prefixOf The object path prefix the document's fields
 *     may name, or null: leave the document alone.
 * @param {string} bucket The bucket name.
 * @param {Map<string, string>} current Object path to current token.
 * @param {string[]} origins Trusted origins.
 * @return {Promise<boolean>} Whether the document was rewritten.
 */
const pointAtCurrentTokens = async (
  ref: DocumentReference,
  fields: readonly string[],
  prefixOf: (snap: DocumentSnapshot) => string | null,
  bucket: string,
  current: ReadonlyMap<string, string>,
  origins: readonly string[],
): Promise<boolean> => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const snap = await ref.get();
    if (!snap.exists) return false;
    const prefix = prefixOf(snap);
    if (prefix === null) return false;
    const patch: Record<string, string> = {};
    for (const field of fields) {
      const next = currentTokenUrl(snap.get(field), bucket, current, prefix,
        origins);
      if (next !== null) patch[field] = next;
    }
    if (Object.keys(patch).length === 0) return false;
    try {
      await ref.update(patch, {lastUpdateTime: snap.updateTime!});
      return true;
    } catch (error) {
      // FAILED_PRECONDITION: changed since it was read; read it again.
      const conflict = (error as {code?: number}).code === 9;
      if (!conflict || attempt === 4) throw error;
    }
  }
  return false;
};

/**
 * Points the stored URLs in `URL_FIELDS` at the current tokens. A document
 * changed meanwhile is read again (the update is conditional on its update
 * time).
 * @param {DocumentReference} house The household document.
 * @param {string} bucket The bucket name.
 * @param {Map<string, string>} current Object path to current token.
 * @param {string[]} origins Trusted origins.
 * @return {Promise<number>} How many documents were rewritten.
 */
const rewriteStoredUrls = async (
  house: DocumentReference,
  bucket: string,
  current: ReadonlyMap<string, string>,
  origins: readonly string[],
): Promise<number> => {
  const base = "households/" + house.id + "/";
  let rewritten = 0;
  for (const target of URL_FIELDS) {
    for (const collection of await collectionsAt(house, target.path)) {
      for (const ref of await collection.listDocuments()) {
        if (await pointAtCurrentTokens(ref, target.fields, (snap) => {
          const prefix = target.prefix(snap);
          return prefix === null ? null : base + prefix;
        }, bucket, current, origins)) rewritten++;
      }
    }
  }
  return rewritten;
};

/**
 * A person's profile photo folder (`users/{uid}/avatars/`, the account-ID
 * folder; older email-named folders are never copied to member records).
 * @param {string} uid The account.
 * @return {string} The object path prefix.
 */
const profilePhotoPrefix = (uid: string): string =>
  "users/" + uid + "/avatars/";

/** An account listed in the household, whose profile photo members see. */
type PhotoOwner = {uid: string; email: string};

/**
 * The accounts listed in the household (every membership record but a kid
 * or tablet identity), with the email from their contact document.
 * @param {DocumentReference} house The household document.
 * @return {Promise<PhotoOwner[]>} The accounts.
 */
const photoOwners = async (
  house: DocumentReference,
): Promise<PhotoOwner[]> => {
  const owners: PhotoOwner[] = [];
  for (const member of (await house.collection("members").get()).docs) {
    if (member.get("kind") === "identity") continue;
    const contact = await member.ref.collection("private").doc("contact")
      .get();
    owners.push({uid: member.id, email: contactEmailOf(contact.data())});
  }
  return owners;
};

/**
 * The profile photos of these accounts, with their custom metadata.
 * @param {RotationBucket} bucket The bucket.
 * @param {PhotoOwner[]} owners The accounts.
 * @return {Promise<Array>} The files and their custom metadata.
 */
const profilePhotoFiles = async (
  bucket: RotationBucket,
  owners: readonly PhotoOwner[],
): Promise<Array<{file: RotationFile; custom: Record<string, unknown>}>> => {
  const out: Array<{file: RotationFile; custom: Record<string, unknown>}> = [];
  for (const owner of owners) {
    const [files] = await bucket.getFiles({
      prefix: profilePhotoPrefix(owner.uid),
    });
    for (const file of files) {
      const [meta] = await file.getMetadata();
      out.push({file, custom: meta.metadata ?? {}});
    }
  }
  return out;
};

/**
 * Points every copy of each account's profile photo link at its current
 * token: the profile (`users/{email}`) and the account's membership record
 * in every household (the record whose id is the account). Only a link
 * into the account's own photo folder is rewritten.
 * @param {Firestore} db Firestore (Admin SDK).
 * @param {DocumentReference} house The household document.
 * @param {string} bucket The bucket name.
 * @param {PhotoOwner[]} owners The accounts.
 * @param {Map<string, string>} current Object path to current token.
 * @param {string[]} origins Trusted origins.
 * @return {Promise<number>} How many documents were rewritten.
 */
const rewriteProfilePhotoUrls = async (
  db: Firestore,
  house: DocumentReference,
  bucket: string,
  owners: readonly PhotoOwner[],
  current: ReadonlyMap<string, string>,
  origins: readonly string[],
): Promise<number> => {
  let rewritten = 0;
  for (const owner of owners) {
    const prefix = profilePhotoPrefix(owner.uid);
    if (![...current.keys()].some((path) => path.startsWith(prefix))) continue;
    const records = await db.collectionGroup("members")
      .where("uid", "==", owner.uid).get();
    const refs = new Map<string, DocumentReference>();
    const own = house.collection("members").doc(owner.uid);
    refs.set(own.path, own);
    for (const doc of records.docs) {
      if (doc.id === owner.uid &&
        doc.ref.parent.parent?.parent.id === "households") {
        refs.set(doc.ref.path, doc.ref);
      }
    }
    if (owner.email) {
      const profile = db.collection("users").doc(owner.email);
      refs.set(profile.path, profile);
    }
    for (const ref of refs.values()) {
      if (await pointAtCurrentTokens(ref, ["avatarUrl"], () => prefix, bucket,
        current, origins)) rewritten++;
    }
  }
  return rewritten;
};

/**
 * Every household file under the rotated folders, with its custom metadata.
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
      out.push({file, custom: meta.metadata ?? {}});
    }
  }
  return out;
};

/**
 * Points every stored URL of a household file, and every copy of the
 * household's people's profile photo links, at that file's current token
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
  const house = db.collection("households").doc(householdId);
  const owners = await photoOwners(house);
  const current = new Map<string, string>();
  for (const {file, custom} of [
    ...await householdFiles(bucket, householdId),
    ...await profilePhotoFiles(bucket, owners),
  ]) {
    const tokens = tokenList(custom[TOKENS]);
    if (tokens.length > 0) current.set(file.name, tokens[tokens.length - 1]);
  }
  if (current.size === 0) return 0;
  return await rewriteStoredUrls(house, bucket.name, current, origins) +
    await rewriteProfilePhotoUrls(db, house, bucket.name, owners, current,
      origins);
};

/** Removes one download token from a file (Firebase Storage's token API). */
export type TokenRemover = (
  bucket: string, path: string, token: string,
) => Promise<void>;

/**
 * A `TokenRemover` over Firebase Storage's `delete_token` endpoint, the one
 * way both production and the emulator drop a token (writing the metadata
 * list only adds to it in the emulator).
 * @param {string} origin `downloadOrigins()`'s origin to call.
 * @param {function} accessToken An OAuth access token for the server
 *     (the emulator accepts "owner").
 * @return {TokenRemover} The remover.
 */
export const firebaseTokenRemover = (
  origin: string,
  accessToken: () => Promise<string>,
): TokenRemover => async (bucket, path, token) => {
  const response = await fetch(origin + "/v0/b/" + bucket + "/o/" +
    encodeURIComponent(path) + "?delete_token=" + encodeURIComponent(token), {
    method: "POST",
    headers: {Authorization: "Bearer " + await accessToken()},
  });
  if (!response.ok) {
    throw new Error("A download token could not be removed (" +
      response.status + ").");
  }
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
 * @param {object} options `removeToken`: drops an old token;
 *     `settleMs`: pause before the final repair pass; `origins`: trusted
 *     download origins.
 * @return {Promise<LinkRotationOutcome>} What happened.
 */
export const rotateHouseholdLinks = async (
  db: Firestore,
  bucket: RotationBucket,
  householdId: string,
  now: Date,
  Timestamp: TimestampFactory,
  options: {
    removeToken: TokenRemover;
    settleMs?: number;
    origins?: readonly string[];
  },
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
  const found = new Map<string, string[]>();
  const rotated: RotationFile[] = [];
  const owners = claim.deleting ? [] : await photoOwners(house);
  if (!claim.deleting) {
    for (const {file, custom} of [
      ...await householdFiles(bucket, householdId),
      ...await profilePhotoFiles(bucket, owners),
    ]) {
      const tokens = tokenList(custom[TOKENS]);
      if (tokens.length === 0) continue;
      // Always a fresh token, never one already on the file (a token left by
      // an interrupted attempt, or anything a client put in the metadata):
      // the final step drops every token listed here.
      const token = randomUUID();
      await file.setMetadata({metadata: {
        [TOKENS]: [...tokens, token].join(","),
      }});
      current.set(file.name, token);
      found.set(file.name, tokens);
      rotated.push(file);
    }
  }
  let documents = current.size > 0 ?
    await rewriteStoredUrls(house, bucket.name, current, origins) +
    await rewriteProfilePhotoUrls(db, house, bucket.name, owners, current,
      origins) : 0;
  // Only now do the old links stop working.
  for (const file of rotated) {
    // The tokens the file had before this run added its own go, one by one.
    // A token added after that listing is never removed here: neither this
    // run's own nor one added by an overlapping run (a profile photo is
    // shared by every household its owner belongs to, and each household's
    // run has its own lease). So the token of whichever run listed last
    // always survives, and a file is never left without a token, wherever
    // a run stops. A token an overlapping run added is dropped by the next
    // rotation, which lists it.
    for (const token of found.get(file.name)!) {
      if (token === current.get(file.name)) continue;
      await options.removeToken(bucket.name, file.name, token);
    }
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
