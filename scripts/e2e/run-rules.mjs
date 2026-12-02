import { runEmulatorTests } from './emulator-tests.mjs';

// Firestore and Storage security rules against the emulators: every tests/rules/*.test.ts file.
process.exitCode = runEmulatorTests({ dir: 'tests/rules', only: 'firestore,storage', timeoutMs: 300_000 });
