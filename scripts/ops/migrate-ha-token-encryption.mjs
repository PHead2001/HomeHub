// Audit 3 HH-01: moves every stored Home Assistant token to encryption under the current key
// (docs/modules/home-automation/README.md, "Token encryption"). Plain tokens, v1 tokens and tokens
// under an older key id are re-encrypted; nothing is ever written in plain text. Run it by hand.
//
// Usage (keys come from the environment, exactly as the app reads them; fetch them from Secret
// Manager into this shell only, never into a file):
//   HOMEHUB_HA_TOKEN_KEY_CURRENT=K1 HOMEHUB_HA_TOKEN_KEY_K1=<base64> \
//   node scripts/ops/migrate-ha-token-encryption.mjs --project homehub-j91jb            # dry run: counts only
//   ... --apply                # re-encrypts, one transaction per household; safe to re-run
//   ... --check-connection --trust-origin https://<id>.ui.nabu.casa
//                              # also asks Home Assistant /api/ with its token (only at the listed
//                              # https origins; others count as "untrusted"): status codes only
// Optional during the transition: HOMEHUB_HA_TOKEN_KEY=<base64> reads v1 tokens.
//
// Auth: as the other scripts in this folder (./credentials.mjs): Application Default Credentials
// by default, or --firebase-tools-login. The account needs Firestore read/write.
// Output is counts only: never tokens, addresses or household ids.

import { FieldValue } from 'firebase-admin/firestore';
import * as tokenCryptoModule from '../../functions/src/shared/ha-token-crypto.ts';
import { parseOpsArgs } from './profile-privacy.mjs';
import { opsFirestore } from './credentials.mjs';
import { checkHaConnections, migrateHaTokens } from './ha-token-migration.mjs';

const argv = process.argv.slice(2);
const checkConnection = argv.includes('--check-connection');
// --trust-origin <https origin> (repeatable): the only addresses --check-connection sends a token to.
const trustedOrigins = [];
const rest = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--check-connection') continue;
  if (argv[i] === '--trust-origin') { trustedOrigins.push(argv[i + 1] ?? ''); i += 1; continue; }
  rest.push(argv[i]);
}
if (checkConnection && trustedOrigins.length === 0) throw new Error('--check-connection needs at least one --trust-origin https://<your Home Assistant origin>.');
const options = parseOpsArgs(rest, process.env);
const { projectId, apply } = options;
const { readTokenKeyring } = tokenCryptoModule.readTokenKeyring ? tokenCryptoModule : tokenCryptoModule.default;
const keyring = readTokenKeyring(process.env);
const { db, label } = await opsFirestore(options);
const target = process.env.FIRESTORE_EMULATOR_HOST ? `emulator ${process.env.FIRESTORE_EMULATOR_HOST}` : 'live Firestore';
console.log(`Project ${projectId} (${target}, ${label}). Mode: ${apply ? 'APPLY (tokens re-encrypted)' : 'dry run (no writes)'}. Current key id: ${keyring.currentId ?? 'NONE'}; key ids configured: ${keyring.keys.size}; v1 key: ${keyring.legacyV1 ? 'yes' : 'no'}.`);

const counts = await migrateHaTokens(db, keyring, { apply, deleteField: () => FieldValue.delete() });
console.log(JSON.stringify(counts));
if (checkConnection) console.log('Home Assistant /api/ status counts:', JSON.stringify(await checkHaConnections(db, keyring, trustedOrigins)));
if (counts.unreadable > 0) {
  console.log(`${counts.unreadable} stored token(s) can't be read with the configured keys and were left as they are.`);
  process.exitCode = 2;
}
