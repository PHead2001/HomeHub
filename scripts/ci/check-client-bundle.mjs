// Audit 3 EH-6: after `next build`, fails if a browser chunk contains server-only code.
// Markers are strings only those packages carry. Audit 3 EH-7: also fails on a second copy of
// the barcode library (`@zxing/library`, in the lockfile or in two chunks) and on a page whose
// first load includes it (it loads only when a scanner or a QR dialog opens).
// Usage: node scripts/ci/check-client-bundle.mjs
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
// An error message only @zxing/library's decoder carries (it survives minification).
const ZXING = /No MultiFormat Readers were able to detect the code/;
const zxingChunks = [];
for (const file of walk(CHUNKS).filter((f) => f.endsWith('.js'))) {
  const text = readFileSync(file, 'utf8');
  for (const [name, pattern] of MARKERS) if (pattern.test(text)) problems.push(`${file}: ${name}`);
  if (ZXING.test(text)) zxingChunks.push(file);
}
const lockCopies = Object.keys(JSON.parse(readFileSync('package-lock.json', 'utf8')).packages ?? {}).filter((path) => /(^|\/)node_modules\/@zxing\/library$/.test(path));
if (lockCopies.length > 1) problems.push(`package-lock.json: ${lockCopies.length} copies of @zxing/library (${lockCopies.join(', ')})`);
if (zxingChunks.length > 1) problems.push(`two copies of @zxing/library in browser chunks: ${zxingChunks.join(', ')}`);
const zxingNames = zxingChunks.map((file) => file.split(/[\\/]/).pop());
const pages = existsSync('.next/server/app') ? walk('.next/server/app').filter((f) => f.endsWith('.html')) : [];
for (const page of pages) {
  const html = readFileSync(page, 'utf8');
  if (zxingNames.some((name) => html.includes(`/_next/static/chunks/${name}`))) problems.push(`${page}: @zxing/library in the first load (load it when the scanner or QR dialog opens)`);
}
if (problems.length) {
  console.error('Browser bundle problems:\n' + problems.join('\n'));
  process.exit(1);
}
console.log(`Browser chunks hold no server-only code; @zxing/library: ${zxingChunks.length} chunk, in no page's first load.`);
