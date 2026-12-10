// `npm run perf`: the runtime performance harness (audit 3 section 19.7, OD-10). Builds the app
// for production (unless --skip-build), starts the Firebase emulators and `next start` on
// 127.0.0.1:9002, seeds them, runs the phases and writes perf-results/<stamp>/ with a summary
// compared to docs/perf/baseline-2026-12-02.json. Local or a dedicated runner only: wall-clock
// numbers on shared CI machines are too noisy to gate on (19.7.4).
//
//   npm run perf -- [--skip-build] [--headed] [--phases personal,taps,tablet,offline,sync,large] [--no-streak-days]
//
// Needs Java 21 for the emulators (JAVA_HOME or PATH) and Playwright's Chromium.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { e2eEnvironment } from '../e2e/environment.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const phases = option('--phases', 'personal,taps,tablet,offline,sync,large').split(',');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = resolve('perf-results', stamp);
mkdirSync(out, { recursive: true });

// The production persistent Firestore cache (emulator builds otherwise use the memory cache), so
// the offline phase measures what a device does (audit 3 PF-8). Inlined at build time.
const env = { ...e2eEnvironment, NEXT_PUBLIC_FIRESTORE_PERSISTENT_CACHE: 'true', PERF_OUT: out, NEXT_TELEMETRY_DISABLED: '1', NEXT_PUBLIC_HOMEHUB_DEVICES: 'true', HOMEHUB_DEVICES_ENABLED: 'true', HOMEHUB_PIN_PEPPER_CURRENT: 'E2E', HOMEHUB_PIN_PEPPER_E2E: 'e2e-only-pin-pepper-not-a-secret-000000000', ...(flag('--headed') ? { PERF_HEADED: '1' } : {}) };
// Real time, as a household would see it (the e2e suite pins HOMEHUB_TEST_NOW; the baseline did not).
delete env.HOMEHUB_TEST_NOW;

// Steps run asynchronously (so SIGINT/SIGTERM handlers run at once) and the active one is
// tracked, so cancelling stops it along with the owned server and emulators.
let active = null;
const run = (cmd, cmdArgs, label) => new Promise((done, fail) => {
  console.log(`\n== ${label}`);
  const child = spawn(cmd, cmdArgs, { env, stdio: 'inherit', detached: process.platform !== 'win32' });
  active = child;
  child.on('error', fail);
  child.on('exit', (code) => { active = null; if (code === 0) done(); else fail(new Error(`${label} failed (${code})`)); });
});
const portOpen = (port) => new Promise((ok) => { const s = createConnection({ host: '127.0.0.1', port }); s.on('connect', () => { s.end(); ok(true); }); s.on('error', () => ok(false)); });
const waitPort = async (port, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await portOpen(port)) return; await new Promise((r) => setTimeout(r, 1000)); } throw new Error(`port ${port} did not open`); };
const children = [];
// Each owned process runs in its own process group (POSIX) so the whole tree stops, as in
// scripts/e2e/run-local.mjs; on Windows taskkill /T does the same.
const own = (command, commandArgs) => { const child = spawn(command, commandArgs, { env, stdio: 'ignore', detached: process.platform !== 'win32' }); children.push(child); return child; };
const stopAll = () => {
  for (const child of [...(active ? [active] : []), ...children.splice(0)]) {
    if (child.exitCode !== null) continue;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    else { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } }
  }
};
process.on('exit', stopAll);
// Ctrl-C or a kill must not leave the detached server and emulators holding the ports.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopAll(); process.exit(130); });

try {
  for (const port of [8080, 9099, 9199, 9002]) if (await portOpen(port)) throw new Error(`port ${port} is busy: stop the dev server or emulators first`);
  if (!flag('--skip-build')) await run(process.execPath, [resolve('node_modules/next/dist/bin/next'), 'build'], 'production build');
  const firebaseCli = resolve('node_modules/firebase-tools/lib/bin/firebase.js');
  own(process.execPath, [firebaseCli, 'emulators:start', '--project', 'demo-homehub-e2e', '--only', 'auth,firestore,storage']);
  await waitPort(8080, 120000); await waitPort(9099, 60000);
  await run(process.execPath, ['scripts/e2e/seed.mjs'], 'e2e seed');
  await run(process.execPath, ['scripts/perf/seed-base.mjs'], 'perf seed');
  own(process.execPath, [resolve('node_modules/next/dist/bin/next'), 'start', '-p', '9002', '-H', '127.0.0.1']);
  await waitPort(9002, 120000);
  const phase = (file, ...rest) => run(process.execPath, [`scripts/perf/${file}`, ...rest], `${file} ${rest.join(' ')}`);
  if (phases.includes('personal')) { await phase('phase-personal.mjs', 'desktop'); await phase('phase-personal.mjs', 'phone'); }
  if (phases.includes('taps')) { await phase('phase-taps.mjs', 'desktop'); await phase('phase-taps.mjs', 'phone'); }
  if (phases.includes('tablet')) await phase('phase-tablet.mjs');
  if (phases.includes('offline')) await phase('phase-offline.mjs', 'phone');
  if (phases.includes('sync')) await phase('phase-sync.mjs');
  if (phases.includes('large')) { await phase('seed-large.mjs'); if (!flag('--no-streak-days')) await run(process.execPath, ['--import', 'tsx', 'scripts/perf/streak-days-large.mjs'], 'streak-days-large.mjs'); await phase('phase-personal.mjs', 'desktop', 'e2e-household-b-owner-uid', 'large-desktop'); await phase('phase-personal.mjs', 'phone', 'e2e-household-b-owner-uid', 'large-phone'); await phase('phase-tablet.mjs', 'e2e-household-b-owner-uid', 'large-tablet'); }
  const summaries = Object.fromEntries(readdirSync(out).filter((f) => f.endsWith('-summary.json')).map((f) => [f.replace('-summary.json', ''), JSON.parse(readFileSync(resolve(out, f), 'utf8'))]));
  writeFileSync(resolve(out, 'summary.json'), JSON.stringify(summaries, null, 1));
  const baselinePath = resolve('docs/perf/baseline-2026-12-02.json');
  if (existsSync(baselinePath)) {
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    const rows = [];
    for (const [key, path] of [['desktop cold ready p50', ['A-desktop', 'cold', 'ready', 'p50']], ['desktop warm ready p50', ['A-desktop', 'warm', 'ready', 'p50']], ['phone cold ready p50', ['A-phone', 'cold', 'ready', 'p50']], ['phone warm ready p50', ['A-phone', 'warm', 'ready', 'p50']], ['tablet relaunch home p50', ['T-tablet', 'relaunch', 'home', 'p50']]]) {
      const get = (o) => path.reduce((v, k) => v?.[k], o);
      rows.push(`${key}: baseline ${get(baseline) ?? '?'} ms, now ${get(summaries) ?? '?'} ms`);
    }
    console.log('\n' + rows.join('\n'));
  }
  console.log(`\nResults: ${out}`);
} finally {
  stopAll();
}
