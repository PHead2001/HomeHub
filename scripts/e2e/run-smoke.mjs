import { spawnSync } from 'node:child_process';
import { E2E_SPEC_DIR, SMOKE_SPECS } from './spec-sets.mjs';

// `npm run test:e2e`: the smoke list (spec-sets.mjs, the same list CI's smoke shards run) against
// emulators and a dev server that are already running and seeded. Extra arguments pass through
// to Playwright. Use test:e2e:local to have the emulators managed for you.
const specs = SMOKE_SPECS.map((name) => `${E2E_SPEC_DIR}/${name}`);
const result = spawnSync('npx', ['playwright', 'test', ...specs, ...process.argv.slice(2)], { stdio: 'inherit', shell: process.platform === 'win32' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
