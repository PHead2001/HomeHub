import { runEmulatorTests } from './emulator-tests.mjs';

// Server-side operations against the Firestore, Auth and Storage emulators through the Admin SDK:
// every tests/server/*.test.ts file. `react-server` makes the `server-only` guard importable under Node.
// The suite passes six minutes with the tablet proofs; the emulators must outlive it.
process.exitCode = runEmulatorTests({ dir: 'tests/server', only: 'firestore,auth,storage', nodeArgs: ['--conditions=react-server'], timeoutMs: 900_000 });
