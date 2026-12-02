import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const E2E_PROJECT_ID = "demo-homehub-e2e";
export const E2E_AUTH_HOST = "127.0.0.1:9099";
export const E2E_FIRESTORE_HOST = "127.0.0.1:8080";
export const E2E_STORAGE_HOST = "127.0.0.1:9199";

/** JAVA_HOME's bin folder when it holds a java executable (setup-java, a portable JRE). */
const javaHomeBin = () => {
  const home = process.env.JAVA_HOME;
  if (!home) return null;
  const bin = join(home, "bin");
  return existsSync(join(bin, process.platform === "win32" ? "java.exe" : "java")) ? bin : null;
};

const findWindowsJavaBin = () => {
  if (process.platform !== "win32") return null;

  for (const root of [
    "C:\\Program Files\\Java",
    "C:\\Program Files\\Eclipse Adoptium",
    "C:\\Program Files\\Microsoft",
  ]) {
    if (!existsSync(root)) continue;
    const javaExecutables = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name, "bin", "java.exe"))
      .filter(existsSync)
      .sort()
      .reverse();
    if (javaExecutables[0]) return dirname(javaExecutables[0]);
  }

  return null;
};

// An explicit JAVA_HOME wins (audit 3 TI-3: a portable JRE outside Program Files); otherwise
// Windows looks in the usual install folders, and other systems use the java on PATH.
const windowsJavaBin = javaHomeBin() ?? findWindowsJavaBin();

export const e2eEnvironment = {
  ...process.env,
  ...(windowsJavaBin ? {
    JAVA_HOME: dirname(windowsJavaBin),
    PATH: `${windowsJavaBin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH || ""}`,
  } : {}),
  NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: E2E_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_API_KEY: "fake-api-key",
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: `${E2E_PROJECT_ID}.firebaseapp.com`,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: `${E2E_PROJECT_ID}.appspot.com`,
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "000000000000",
  NEXT_PUBLIC_FIREBASE_APP_ID: "1:000000000000:web:e2e",
  NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST: E2E_AUTH_HOST,
  NEXT_PUBLIC_FIRESTORE_EMULATOR_HOST: E2E_FIRESTORE_HOST,
  NEXT_PUBLIC_FIREBASE_STORAGE_EMULATOR_HOST: E2E_STORAGE_HOST,
  FIREBASE_AUTH_EMULATOR_HOST: E2E_AUTH_HOST,
  FIRESTORE_EMULATOR_HOST: E2E_FIRESTORE_HOST,
  FIREBASE_STORAGE_EMULATOR_HOST: E2E_STORAGE_HOST,
  GCLOUD_PROJECT: E2E_PROJECT_ID,
  FIREBASE_CONFIG: JSON.stringify({ projectId: E2E_PROJECT_ID }),
  FIREBASE_CLI_DISABLE_UPDATE_CHECK: "true",
  HOMEHUB_AI_TEST_MODE: "deterministic",
  // Home Assistant token encryption (audit 3 HH-01: no key, no saved token). Test-only key.
  HOMEHUB_HA_TOKEN_KEY_CURRENT: "E2E",
  HOMEHUB_HA_TOKEN_KEY_E2E: "ZTJlLW9ubHktaGEtdG9rZW4ta2V5LW5vdC1zZWNyZXQ=",
  HOMEHUB_TEST_NOW: "2026-08-01T12:00:00.000Z",
};

export const runCommand = (command, args, options = {}) => {
  const { spawnSync } = options.spawnModule;
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env || e2eEnvironment,
    stdio: "inherit",
    shell: options.shell ?? process.platform === "win32",
    timeout: options.timeoutMs,
  });

  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
};
