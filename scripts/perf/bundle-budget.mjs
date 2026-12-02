// Audit 3 19.7.4 / OD-10: first-load JavaScript budgets per page (gzipped), from a production
// build. Fails when a page exceeds its budget in scripts/perf/bundle-budgets.json. A budget may
// only go up in a PR that says why; lower it when a change makes a page smaller.
// Usage (after next build): node scripts/perf/bundle-budget.mjs [--write]   (--write prints the current sizes)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const NEXT = '.next';
const budgets = JSON.parse(readFileSync('scripts/perf/bundle-budgets.json', 'utf8'));
const chunkDir = `${NEXT}/static/chunks`;
if (!existsSync(chunkDir)) { console.error('Run next build first.'); process.exit(2); }
const gz = new Map(readdirSync(chunkDir).filter((f) => f.endsWith('.js')).map((f) => [f, gzipSync(readFileSync(`${chunkDir}/${f}`)).length]));
const pageHtml = (route) => `${NEXT}/server/app/${route === '/' ? 'index' : route.slice(1)}.html`;
const sizes = {};
for (const route of Object.keys(budgets.firstLoadKB)) {
  const html = pageHtml(route);
  if (!existsSync(html)) { console.error(`${route}: no prerendered page at ${html}`); process.exitCode = 1; continue; }
  const chunks = [...new Set([...readFileSync(html, 'utf8').matchAll(/\/_next\/static\/chunks\/([^"'?\s]+\.js)/g)].map((m) => m[1]))];
  sizes[route] = Math.round(chunks.reduce((sum, c) => sum + (gz.get(c) ?? 0), 0) / 1024);
}
if (process.argv.includes('--write')) { console.log(JSON.stringify(sizes, null, 2)); process.exit(0); }
const over = Object.entries(sizes).filter(([route, kb]) => kb > budgets.firstLoadKB[route]);
for (const [route, kb] of Object.entries(sizes)) console.log(`${route.padEnd(14)} ${String(kb).padStart(5)} KB  (budget ${budgets.firstLoadKB[route]} KB)`);
if (over.length) { console.error(`Over budget: ${over.map(([r, kb]) => `${r} ${kb} KB > ${budgets.firstLoadKB[r]} KB`).join(', ')}`); process.exit(1); }
