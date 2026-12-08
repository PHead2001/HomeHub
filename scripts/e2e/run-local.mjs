import { spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { resolve } from "node:path";
import {
  E2E_AUTH_HOST,
  E2E_FIRESTORE_HOST,
  E2E_PROJECT_ID,
  E2E_STORAGE_HOST,
  e2eEnvironment,
} from "./environment.mjs";
import { extendedShard, parseShard, shardArgs, specSets } from "./spec-sets.mjs";

const updateSnapshots = process.argv.includes("--visual-update");
const smokeOnly = process.argv.includes("--smoke-only");
const featureOnly = process.argv.includes("--feature-only");
const aiOnly = process.argv.includes("--ai-only");
const extendedOnly = process.argv.includes("--extended-only");

if ([updateSnapshots, smokeOnly, featureOnly, aiOnly, extendedOnly].filter(Boolean).length > 1) {
  throw new Error("Choose only one focused E2E run mode.");
}

// CI splits the smoke list and the extended set across parallel jobs with E2E_SHARD="i/N": the
// smoke list through Playwright's --shard=i/N, the extended set by whole spec files dealt
// round-robin (extendedShard). Unset, nothing changes. Validated here, before the emulators start.
const shard = parseShard(process.env.E2E_SHARD);
const runShardArgs = shardArgs(process.env.E2E_SHARD);
if (shard && !smokeOnly && !extendedOnly) {
  throw new Error("E2E_SHARD applies only to --smoke-only (npm run test:e2e:ci) and --extended-only (npm run test:e2e:extended:ci).");
}

// Smoke list and extended set (every other non-local, non-visual spec), see spec-sets.mjs.
// Computed before the emulators start so a stale smoke entry fails immediately.
const { smoke: smokeSpecs, extended: allExtendedSpecs } = specSets();
const extendedSpecs = extendedOnly && shard ? extendedShard(allExtendedSpecs, shard) : allExtendedSpecs;

if (extendedOnly && extendedSpecs.length === 0) {
  console.log(shard
    ? `No extended E2E specs fall in shard ${shard.current}/${shard.total}; nothing to run.`
    : "No E2E specs outside the smoke list; nothing to run in the extended suite.");
  process.exit(0);
}
if (extendedOnly && shard) {
  console.log(`Extended shard ${shard.current}/${shard.total}: ${extendedSpecs.length} of ${allExtendedSpecs.length} specs.`);
  for (const spec of extendedSpecs) console.log(`  ${spec}`);
}

const firebaseCli = resolve("node_modules/firebase-tools/lib/bin/firebase.js");
const playwrightCli = resolve("node_modules/@playwright/test/cli.js");
const seedScript = resolve("scripts/e2e/seed.mjs");
const emulatorTimeoutMs = 60_000;
// Each run mode is one Playwright invocation. It grows with every module spec, so the budget
// sits below the CI job limits (40-minute smoke shards, 45-minute extended job) and can be
// raised per run.
const suiteTimeoutMs = Number(process.env.E2E_SUITE_TIMEOUT_MS) || (process.env.CI === "true" ? 2_100_000 : 900_000);

const parseHost = (value) => {
  const separator = value.lastIndexOf(":");
  return {
    host: value.slice(0, separator),
    port: Number(value.slice(separator + 1)),
  };
};

const waitForPort = ({ host, port }, timeoutMs) => new Promise((resolvePort, reject) => {
  const deadline = Date.now() + timeoutMs;

  const attempt = () => {
    const socket = connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolvePort();
    });
    socket.once("error", () => {
      socket.destroy();
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${host}:${port}.`));
        return;
      }
      setTimeout(attempt, 250);
    });
  };

  attempt();
});

const terminateProcessTree = (child) => {
  if (!child?.pid || child.exitCode !== null) return;

  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      shell: false,
    });
    return;
  }

  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
};

const runChild = (command, args, label, timeoutMs) => new Promise((resolveChild, reject) => {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env: e2eEnvironment,
    stdio: "inherit",
    shell: false,
  });
  const timeout = setTimeout(() => {
    terminateProcessTree(child);
    reject(new Error(`${label} exceeded ${Math.round(timeoutMs / 1000)} seconds and was stopped.`));
  }, timeoutMs);

  child.once("error", (error) => {
    clearTimeout(timeout);
    reject(error);
  });
  child.once("exit", (code) => {
    clearTimeout(timeout);
    if (code === 0) {
      resolveChild();
    } else {
      reject(new Error(`${label} exited with code ${code ?? "unknown"}.`));
    }
  });
});

let emulators;
let interrupted = false;

const stopOnSignal = () => {
  interrupted = true;
  terminateProcessTree(emulators);
};

process.once("SIGINT", stopOnSignal);
process.once("SIGTERM", stopOnSignal);

try {
  emulators = spawn(
    process.execPath,
    [
      firebaseCli,
      "emulators:start",
      "--project",
      E2E_PROJECT_ID,
      "--only",
      "auth,firestore,storage",
    ],
    {
      cwd: process.cwd(),
      env: e2eEnvironment,
      stdio: "inherit",
      shell: false,
      detached: process.platform !== "win32",
    }
  );

  const emulatorSpawnError = new Promise((_, reject) => {
    emulators.once("error", reject);
  });
  await Promise.race([
    Promise.all([
      waitForPort(parseHost(E2E_AUTH_HOST), emulatorTimeoutMs),
      waitForPort(parseHost(E2E_FIRESTORE_HOST), emulatorTimeoutMs),
      waitForPort(parseHost(E2E_STORAGE_HOST), emulatorTimeoutMs),
    ]),
    emulatorSpawnError,
  ]);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 750));
  await Promise.all([
    waitForPort(parseHost(E2E_AUTH_HOST), emulatorTimeoutMs),
    waitForPort(parseHost(E2E_FIRESTORE_HOST), emulatorTimeoutMs),
    waitForPort(parseHost(E2E_STORAGE_HOST), emulatorTimeoutMs),
  ]);

  if (aiOnly) {
    await runChild(process.execPath, [seedScript], "Firebase emulator seed", 60_000);
    await runChild(
      process.execPath,
      [playwrightCli, "test", "tests/e2e/ai-openai.spec.ts", "tests/e2e/ai-hardening.spec.ts"],
      "Playwright AI migration suite",
      suiteTimeoutMs
    );
  } else if (featureOnly) {
    await runChild(process.execPath, [seedScript], "Firebase emulator seed", 60_000);
    await runChild(
      process.execPath,
      [playwrightCli, "test", "tests/e2e/temporary-chores-maintenance-ui.spec.ts"],
      "Playwright feature regression suite",
      suiteTimeoutMs
    );
  } else if (extendedOnly) {
    await runChild(process.execPath, [seedScript], "Firebase emulator seed", 60_000);
    await runChild(
      process.execPath,
      [playwrightCli, "test", ...extendedSpecs],
      shard ? `Playwright extended suite (shard ${shard.current}/${shard.total})` : "Playwright extended suite",
      suiteTimeoutMs
    );
  } else if (smokeOnly) {
    await runChild(process.execPath, [seedScript], "Firebase emulator seed", 60_000);
    await runChild(
      process.execPath,
      [playwrightCli, "test", ...smokeSpecs, ...runShardArgs],
      runShardArgs.length > 0 ? `Playwright smoke suite (${runShardArgs[0]})` : "Playwright smoke suite",
      suiteTimeoutMs
    );
  } else if (updateSnapshots) {
    await runChild(process.execPath, [seedScript], "Firebase emulator seed", 60_000);
    await runChild(
      process.execPath,
      [playwrightCli, "test", "tests/e2e/visual.spec.ts", "--update-snapshots"],
      "Playwright visual baseline update",
      suiteTimeoutMs
    );
  } else {
    await runChild(process.execPath, [seedScript], "Firebase emulator seed", 60_000);
    await runChild(
      process.execPath,
      [playwrightCli, "test", "tests/e2e/visual.spec.ts"],
      "Playwright visual suite",
      suiteTimeoutMs
    );
    await runChild(process.execPath, [seedScript], "Firebase emulator reseed", 60_000);
    await runChild(
      process.execPath,
      [playwrightCli, "test", ...smokeSpecs],
      "Playwright smoke suite",
      suiteTimeoutMs
    );
  }
} catch (error) {
  if (!interrupted) {
    console.error(error instanceof Error ? error.message : error);
  }
  process.exitCode = 1;
} finally {
  terminateProcessTree(emulators);
  process.removeListener("SIGINT", stopOnSignal);
  process.removeListener("SIGTERM", stopOnSignal);
}
