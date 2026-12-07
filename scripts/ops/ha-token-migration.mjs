// Audit 3 HH-01: re-encrypts every stored Home Assistant token under the current key.
// Pure enough to test against the emulator (tests/server/home-assistant-store.test.ts); the CLI is
// migrate-ha-token-encryption.mjs. Imports the app's TypeScript crypto directly (Node 24 strips the types).
// Output is counts only: never tokens, addresses or household ids.

import { FieldPath } from 'firebase-admin/firestore';
import * as tokenCryptoModule from '../../functions/src/shared/ha-token-crypto.ts';

// Node loads the app's .ts as CommonJS here (no "type": "module"), so its exports arrive on
// `default`; under tsx (the server tests) they are named. Accept both.
const tokenCrypto = tokenCryptoModule.readStoredToken ? tokenCryptoModule : tokenCryptoModule.default;
const { readStoredToken, storedTokenFields, tokenForm } = tokenCrypto;

const PAGE_SIZE = 300;

/** Every household's credentials document, a page at a time. */
async function* credentialDocs(db) {
  let cursor = null;
  for (;;) {
    let page = db.collection('households').orderBy(FieldPath.documentId()).select().limit(PAGE_SIZE);
    if (cursor) page = page.startAfter(cursor);
    const snapshot = await page.get();
    if (snapshot.empty) return;
    for (const household of snapshot.docs) yield { householdId: household.id, ref: household.ref.collection('home-automation').doc('credentials') };
    cursor = snapshot.docs[snapshot.docs.length - 1];
    if (snapshot.size < PAGE_SIZE) return;
  }
}

/**
 * Counts every stored token by form and, with `apply`, re-encrypts plain, v1 and older-key tokens
 * under the current key, each in its own transaction that re-reads the document (idempotent: a
 * second run changes nothing). `unreadable` counts tokens that exist but can't be decrypted with
 * the configured keys (they are never touched). `deleteField` is FieldValue.delete from the
 * caller's firebase-admin copy.
 * @param {FirebaseFirestore.Firestore} db
 * @param {import('../../functions/src/shared/ha-token-crypto.ts').TokenKeyring} keyring
 * @param {{ apply?: boolean, deleteField: () => unknown }} options
 */
export async function migrateHaTokens(db, keyring, { apply = false, deleteField }) {
  const counts = { households: 0, none: 0, plain: 0, v1: 0, 'v2-current': 0, 'v2-other': 0, malformed: 0, readable: 0, unreadable: 0, upgraded: 0 };
  if (apply && !keyring.currentId) throw new Error('No current key (HOMEHUB_HA_TOKEN_KEY_CURRENT and HOMEHUB_HA_TOKEN_KEY_<id>): nothing can be re-encrypted.');
  for await (const { householdId, ref } of credentialDocs(db)) {
    counts.households += 1;
    const data = (await ref.get()).data();
    const form = tokenForm(data, keyring);
    counts[form] += 1;
    if (form === 'none') continue;
    const read = readStoredToken(data, keyring, householdId);
    if (!read) { counts.unreadable += 1; continue; }
    counts.readable += 1;
    if (!apply || !read.upgrade) continue;
    const changed = await db.runTransaction(async (transaction) => {
      const fresh = (await transaction.get(ref)).data();
      const current = readStoredToken(fresh, keyring, householdId);
      if (!current?.upgrade) return false;
      transaction.update(ref, { ...storedTokenFields(current.token, keyring, householdId), accessToken: deleteField() });
      return true;
    });
    if (changed) counts.upgraded += 1;
  }
  return counts;
}

/**
 * Whether a stored Home Assistant address may receive its token from this script: https only, and
 * its origin must be on the operator's allowlist (--trust-origin), so a tampered or unexpected
 * address never gets the bearer token from an operator's machine.
 * @param {unknown} url Stored address.
 * @param {readonly string[]} trustedOrigins Allowed origins, e.g. https://abc.ui.nabu.casa.
 * @returns {URL | null} The address to call, or null when it is not trusted.
 */
export function trustedHaBase(url, trustedOrigins) {
  if (typeof url !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  const allowed = new Set(trustedOrigins.map((origin) => {
    try { return new URL(origin).origin; } catch { return null; }
  }).filter(Boolean));
  return allowed.has(parsed.origin) ? parsed : null;
}

/**
 * For --check-connection: whether each readable token still works against its Home Assistant
 * (GET <url>/api/, status code only), only for https addresses whose origin is in
 * `trustedOrigins` (others count as "untrusted"). Never prints the token or the address.
 * @returns {Promise<Record<string, number>>} counts by HTTP status (or "error").
 */
export async function checkHaConnections(db, keyring, trustedOrigins, fetchImpl = fetch) {
  const byStatus = {};
  for await (const { householdId, ref } of credentialDocs(db)) {
    const data = (await ref.get()).data();
    const read = readStoredToken(data, keyring, householdId);
    if (!read) continue;
    const base = trustedHaBase(data?.url, trustedOrigins);
    if (!base) { byStatus.untrusted = (byStatus.untrusted ?? 0) + 1; continue; }
    let key = 'error';
    try {
      const response = await fetchImpl(new URL('/api/', base), { headers: { Authorization: `Bearer ${read.token}` }, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      key = String(response.status);
    } catch {
      key = 'error';
    }
    byStatus[key] = (byStatus[key] ?? 0) + 1;
  }
  return byStatus;
}
