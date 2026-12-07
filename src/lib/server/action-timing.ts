/**
 * PF-7: one structured log line per server action call, so production latency can be read per
 * action rather than per route (App Hosting's request log shows only the page route). The line is
 * `{"event":"server_action_timing","action":"<module>.<name>","ms":<duration>,"outcome":"ok"|"<code>"}`
 * and nothing else: never the caller, household, inputs, item names or tokens. Cloud Logging
 * parses a JSON line written to stdout into a structured entry. Used only from 'use server'
 * modules; it holds nothing secret, so it skips the `server-only` marker and stays unit-testable.
 */

export type ActionTimingLine = {
  event: 'server_action_timing';
  action: string;
  ms: number;
  outcome: string;
};

export type ActionTimingDeps = {
  now: () => number;
  log: (line: string) => void;
};

const defaultDeps: ActionTimingDeps = {
  now: () => performance.now(),
  log: line => console.log(line),
};

/** Failure codes are short identifiers; anything else is logged as `failed`, never as free text. */
const CODE = /^[a-z][a-z0-9_-]{0,39}$/;

/**
 * The outcome of a returned result: `ok` unless it is `{ ok: false }`, when it is the result's
 * `code` (or `failed` when it has none or the code is not a plain identifier).
 */
export const actionOutcome = (result: unknown): string => {
  if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== false) return 'ok';
  const code = (result as { code?: unknown }).code;
  return typeof code === 'string' && CODE.test(code) ? code : 'failed';
};

/**
 * Runs one server action and logs its name, duration and outcome. The result is returned
 * unchanged and a thrown error is rethrown unchanged (logged as `threw`); a failure to log never
 * affects the action.
 */
export const timeServerAction = async <T>(action: string, run: () => Promise<T>, deps: ActionTimingDeps = defaultDeps): Promise<T> => {
  const started = deps.now();
  let outcome = 'threw';
  try {
    const result = await run();
    outcome = actionOutcome(result);
    return result;
  } finally {
    try {
      const line: ActionTimingLine = { event: 'server_action_timing', action, ms: Math.round(deps.now() - started), outcome };
      deps.log(JSON.stringify(line));
    } catch {
      // Logging is best effort.
    }
  }
};
