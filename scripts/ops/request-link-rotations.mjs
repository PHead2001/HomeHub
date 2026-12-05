// Audit 3 HH-11: asks every household to rotate its download links once
// (docs/modules/household-governance/README.md, "Download links after a departure"). Departures
// from now on request a rotation themselves; this covers people who left before that shipped,
// whose copied links would otherwise keep working until the next departure. It only writes the
// request (`ops/link-rotation.requestedAt`); the rotateLinksOnRequest Cloud Function does the
// work. Run it by hand, once, after the HH-11 build and functions are live. Owner's call.
//
// Usage:
//   node scripts/ops/request-link-rotations.mjs --project homehub-j91jb          # dry run: counts only
//   node scripts/ops/request-link-rotations.mjs --project homehub-j91jb --apply  # writes the requests; safe to re-run
// Auth: as the other scripts in this folder (./credentials.mjs). Output is counts only.
import { FieldValue } from 'firebase-admin/firestore';
import { parseOpsArgs } from './profile-privacy.mjs';
import { opsFirestore } from './credentials.mjs';

const options = parseOpsArgs(process.argv.slice(2), process.env);
const { db, label } = await opsFirestore(options);
console.log(`${label}. Mode: ${options.apply ? 'APPLY (rotation requested)' : 'dry run (no writes)'}.`);
const households = await db.collection('households').select('deletingAt').get();
const counts = { households: households.size, requested: 0, skippedDeleting: 0 };
for (const household of households.docs) {
  if (household.get('deletingAt')) {
    counts.skippedDeleting += 1;
    continue;
  }
  if (options.apply) {
    await household.ref.collection('ops').doc('link-rotation').set({ requests: FieldValue.increment(1), requestedAt: FieldValue.serverTimestamp() }, { merge: true });
  }
  counts.requested += 1;
}
console.log(JSON.stringify(counts));
