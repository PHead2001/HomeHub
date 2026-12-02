// Audit 3 EH-6: after `next build`, fails if a browser chunk contains server-only code.
// Markers are strings only those packages carry. Usage: node scripts/ci/check-client-bundle.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const CHUNKS = '.next/static/chunks';
const MARKERS = [
  ['openai SDK', /api\.openai\.com/],
  ['firebase-admin', /firebase-admin|FIREBASE_CONFIG_VAR|credential\.applicationDefault/],
  ['Firestore Admin client', /@google-cloud\/firestore/],
];

if (!existsSync(CHUNKS)) {
  console.error(`${CHUNKS} not found: run next build first.`);
  process.exit(2);
}
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
const problems = [];
for (const file of walk(CHUNKS).filter((f) => f.endsWith('.js'))) {
  const text = readFileSync(file, 'utf8');
  for (const [name, pattern] of MARKERS) if (pattern.test(text)) problems.push(`${file}: ${name}`);
}
if (problems.length) {
  console.error('Server-only code in browser chunks:\n' + problems.join('\n'));
  process.exit(1);
}
console.log('Browser chunks hold no server-only code.');
