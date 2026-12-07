// AU-12, audit 3 HH-01: the Home Assistant token at rest. A long-lived token
// can do anything in the house, so it is only ever stored AES-256-GCM encrypted
// (`accessTokenEnc`), bound to the household id. There is no plaintext
// fallback: with no usable key a token is refused, never written in the clear
// (fail closed).
//
// Keys are versioned like the PIN pepper (src/lib/server/pin-hash.ts):
// HOMEHUB_HA_TOKEN_KEY_CURRENT = <id> the id new tokens use (letters and
// digits) HOMEHUB_HA_TOKEN_KEY_<id> = <base64> 32 random bytes per id (id used
// case-exact) Stored text: `v2:<id>:<iv>:<tag>:<ciphertext>`. Rotation adds a
// new id and points CURRENT at it, keeping the old id until nothing uses it
// (docs/modules/home-automation/README.md).
//
// Transition only: `v1:<iv>:<tag>:<ciphertext>` (written by the first version,
// key HOMEHUB_HA_TOKEN_KEY) and a legacy plain `accessToken` are still read so
// existing connections keep working, and are re-encrypted under the current key
// on use or by scripts/ops/migrate-ha-token-encryption.mjs. A plain token is
// read only while a current key exists, so it can be upgraded at once. Both
// readers go once the migration reports zero.
//
// Node-only (node:crypto). Shared by the web app's server
// (src/lib/automation/token-crypto.ts re-exports it; only
// src/lib/server/home-assistant-store.ts uses it there), the ops scripts and
// the scheduled sensor check (functions/src/home-assistant-alerts.ts, AU3-10).

import {createCipheriv, createDecipheriv, randomBytes} from "node:crypto";

const V1 = "v1";
const V2 = "v2";
const KEY_ID = /^[A-Za-z0-9]{1,32}$/;
const ENV_PREFIX = "HOMEHUB_HA_TOKEN_KEY_";

export type TokenEnv = Record<string, string | undefined>;

/**
 * The usable keys: the current id (null when unset or its key is missing or
 * invalid), every id's key, and the v1 key.
 */
export type TokenKeyring = {
  currentId: string | null;
  keys: ReadonlyMap<string, Buffer>;
  legacyV1: Buffer | null;
};

/** The key from its base64 text, or null when absent or not 32 bytes. */
export function readTokenKey(value: string | undefined | null): Buffer | null {
  if (!value) return null;
  const key = Buffer.from(value.trim(), "base64");
  return key.length === 32 ? key : null;
}

/**
 * Reads the keyring from the environment (read on every call, so a new secret
 * needs no rebuild).
 */
export function readTokenKeyring(env: TokenEnv): TokenKeyring {
  const keys = new Map<string, Buffer>();
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(ENV_PREFIX) || name === `${ENV_PREFIX}CURRENT`) {
      continue;
    }
    const id = name.slice(ENV_PREFIX.length);
    const key = KEY_ID.test(id) ? readTokenKey(value) : null;
    if (key) keys.set(id, key);
  }
  const wanted = env[`${ENV_PREFIX}CURRENT`]?.trim();
  const currentId =
    wanted && KEY_ID.test(wanted) && keys.has(wanted) ? wanted : null;
  return {currentId, keys, legacyV1: readTokenKey(env.HOMEHUB_HA_TOKEN_KEY)};
}

/** No current key: tokens can be neither saved nor upgraded. */
export class TokenKeyUnavailableError extends Error {
  constructor() {
    super("The Home Assistant token encryption key is not configured.");
    this.name = "TokenKeyUnavailableError";
  }
}

const seal = (token: string, key: Buffer, householdId: string) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(householdId, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(token, "utf8"),
    cipher.final(),
  ]);
  return [
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    ciphertext.toString("base64"),
  ];
};

const open = (
  parts: string[],
  key: Buffer,
  householdId: string,
): string | null => {
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(parts[0], "base64"),
    );
    decipher.setAAD(Buffer.from(householdId, "utf8"));
    decipher.setAuthTag(Buffer.from(parts[1], "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[2], "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
};

/**
 * `v2:<id>:<iv>:<tag>:<ciphertext>` under the current key; throws
 * TokenKeyUnavailableError without one.
 */
export function encryptToken(
  token: string,
  keyring: TokenKeyring,
  householdId: string,
): string {
  const id = keyring.currentId;
  const key = id ? keyring.keys.get(id) : undefined;
  if (!id || !key) throw new TokenKeyUnavailableError();
  return [V2, id, ...seal(token, key, householdId)].join(":");
}

/**
 * The token from stored text, or null when malformed, tampered with, for
 * another household, or its key is unknown.
 */
export function decryptToken(
  text: string,
  keyring: TokenKeyring,
  householdId: string,
): string | null {
  const parts = text.split(":");
  if (parts[0] === V2 && parts.length === 5) {
    const key = keyring.keys.get(parts[1]);
    return key ? open(parts.slice(2), key, householdId) : null;
  }
  if (parts[0] === V1 && parts.length === 4) {
    return keyring.legacyV1 ?
      open(parts.slice(1), keyring.legacyV1, householdId) :
      null;
  }
  return null;
}

export type StoredToken = {accessToken?: unknown; accessTokenEnc?: unknown};

/**
 * The only fields a token is ever stored as. Throws TokenKeyUnavailableError
 * when no key is set (never plaintext).
 */
export function storedTokenFields(
  token: string,
  keyring: TokenKeyring,
  householdId: string,
): {accessTokenEnc: string} {
  return {accessTokenEnc: encryptToken(token, keyring, householdId)};
}

/** How a stored token is held, for the migration's counts (never the token). */
export type TokenForm =
  "none" | "plain" | "v1" | "v2-current" | "v2-other" | "malformed";

export function tokenForm(
  data: StoredToken | undefined | null,
  keyring: TokenKeyring,
): TokenForm {
  if (!data) return "none";
  if (typeof data.accessTokenEnc === "string") {
    const parts = data.accessTokenEnc.split(":");
    if (parts[0] === V2 && parts.length === 5) {
      return parts[1] === keyring.currentId ? "v2-current" : "v2-other";
    }
    if (parts[0] === V1 && parts.length === 4) return "v1";
    return "malformed";
  }
  return typeof data.accessToken === "string" && data.accessToken ?
    "plain" :
    "none";
}

export type ReadToken = {token: string; upgrade: boolean};

/**
 * The usable token from a stored document, or null when it can't be read (no
 * key, wrong household, tampered). `upgrade` is true when it should be
 * re-encrypted under the current key: a plain or v1 token, or v2 under an older
 * id. A plain token is returned only when a current key exists.
 */
export function readStoredToken(
  data: StoredToken | undefined | null,
  keyring: TokenKeyring,
  householdId: string,
): ReadToken | null {
  const form = tokenForm(data, keyring);
  if (form === "none" || form === "malformed") return null;
  if (form === "plain") {
    return keyring.currentId ?
      {token: data!.accessToken as string, upgrade: true} :
      null;
  }
  const token = decryptToken(
    data!.accessTokenEnc as string,
    keyring,
    householdId,
  );
  if (!token) return null;
  return {token, upgrade: form !== "v2-current" && keyring.currentId !== null};
}
