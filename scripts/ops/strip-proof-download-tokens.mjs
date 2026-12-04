// Audit 3 HH-11: removes download tokens from chore proof photos (docs/modules/chores/README.md,
// "Photo proof for kids"). Links made with getDownloadURL before HH-11 stop working; reviewers
// see waiting photos through the server. Run it by hand, once, after the HH-11 build is live.
//
// Usage:
//   node scripts/ops/strip-proof-download-tokens.mjs --project homehub-j91jb          # dry run: counts only
//   node scripts/ops/strip-proof-download-tokens.mjs --project homehub-j91jb --apply  # removes the tokens; safe to re-run
// Bucket: <project>.firebasestorage.app, or HOMEHUB_STORAGE_BUCKET.
// Auth: as the other scripts in this folder (./credentials.mjs). Output is counts only.

import { parseOpsArgs } from './profile-privacy.mjs';
import { opsStorage } from './credentials.mjs';
import { stripProofDownloadTokens } from './proof-download-tokens.mjs';

const options = parseOpsArgs(process.argv.slice(2), process.env);
const bucketName = process.env.HOMEHUB_STORAGE_BUCKET || `${options.projectId}.firebasestorage.app`;
const bucketNamed = await opsStorage(options);
console.log(`Project ${options.projectId}, bucket ${bucketName}. Mode: ${options.apply ? 'APPLY (tokens removed)' : 'dry run (no writes)'}.`);
const counts = await stripProofDownloadTokens(bucketNamed(bucketName), { apply: options.apply });
console.log(JSON.stringify(counts));
if (counts.failed > 0) process.exitCode = 2;
