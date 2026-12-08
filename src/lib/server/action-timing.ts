/**
 * PF-7: one structured log line per server action call, so production latency can be read per
 * action rather than per route (App Hosting's request log shows only the page route). The line is
 * `{"severity":"INFO","event":"server_action_timing","action":"<module>.<name>","ms":<duration>,"outcome":"ok"|"<code>","cold":<boolean>}`
 * and nothing else: never the caller, household, inputs, item names or tokens. `cold` is true
 * while the server process is younger than `COLD_WINDOW_S` seconds, so cold and warm instances
 * can be told apart. AI actions log as `ai.<flow>` (from `executeAuthorizedAiAction`).
 *
 * The line is written straight to the process's stdout as one JSON line (`process.stdout.write`),
 * not through `console.log`: Next.js wraps the server's console methods (it dims or drops logs
 * in some render scopes and adds ANSI styling, which turns a JSON line into plain text), and Cloud
 * Logging parses a JSON line on stdout into a structured entry (`jsonPayload`, with `severity`).
 * Used only from 'use server' modules and server helpers; it holds nothing secret, so it skips the
 * `server-only` marker and stays unit-testable.
 */

export type ActionTimingLine = {
  severity: 'INFO';
  event: 'server_action_timing';
  action: string;
  ms: number;
  outcome: string;
  cold: boolean;
};

export type ActionTimingDeps = {
  now: () => number;
  log: (line: string) => void;
  /** Seconds since the server process started (null when unknown). */
  uptimeS: () => number | null;
};

/** A process younger than this (seconds) is a cold instance for the timing line. */
export const COLD_WINDOW_S = 60;

/** Writes one line to stdout without Next's console wrappers (console.log when there is no stdout). */
export const writeStdoutLine = (line: string): void => {
  const stdout = typeof process === 'undefined' ? undefined : process.stdout;
  if (stdout && typeof stdout.write === 'function') stdout.write(`${line}\n`);
  else console.log(line);
};

const processUptime = (): number | null => {
  try {
    return typeof process !== 'undefined' && typeof process.uptime === 'function' ? process.uptime() : null;
  } catch {
    return null;
  }
};

export const defaultActionTimingDeps: ActionTimingDeps = {
  now: () => performance.now(),
  log: writeStdoutLine,
  uptimeS: processUptime,
};

/** Failure codes are short identifiers; anything else is logged as `failed`, never as free text. */
const CODE = /^[a-z][a-z0-9_-]{0,39}$/;

/**
 * The outcome of a returned result: `ok` unless it is `{ ok: false }`, when it is the result's
 * `code` (an AI action's `error.code`), or `failed` when it has none or the code is not a plain
 * identifier.
 */
export const actionOutcome = (result: unknown): string => {
  if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== false) return 'ok';
  const { code, error } = result as { code?: unknown; error?: unknown };
  const found = code ?? (error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined);
  return typeof found === 'string' && CODE.test(found) ? found : 'failed';
};

/** Whether a process of this age (seconds) counts as cold; unknown counts as warm. */
export const isColdProcess = (uptimeS: number | null, windowS = COLD_WINDOW_S): boolean =>
  typeof uptimeS === 'number' && Number.isFinite(uptimeS) && uptimeS >= 0 && uptimeS < windowS;

/**
 * Runs one server action and logs its name, duration, outcome and whether the instance was cold.
 * The result is returned unchanged and a thrown error is rethrown unchanged (logged as `threw`);
 * a failure to log never affects the action.
 */
export const timeServerAction = async <T>(action: string, run: () => Promise<T>, deps: Partial<ActionTimingDeps> = {}): Promise<T> => {
  const { now, log, uptimeS } = { ...defaultActionTimingDeps, ...deps };
  const started = now();
  // Measured when the call starts: a call that started cold stays cold however long it runs.
  let cold = false;
  try {
    cold = isColdProcess(uptimeS());
  } catch {
    // Best effort.
  }
  let outcome = 'threw';
  try {
    const result = await run();
    outcome = actionOutcome(result);
    return result;
  } finally {
    try {
      const line: ActionTimingLine = { severity: 'INFO', event: 'server_action_timing', action, ms: Math.round(now() - started), outcome, cold };
      log(JSON.stringify(line));
    } catch {
      // Logging is best effort.
    }
  }
};
