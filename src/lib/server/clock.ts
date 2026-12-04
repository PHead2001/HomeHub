import 'server-only';

/**
 * Audit 3 EH-15: the one server clock that tests may pin. End-to-end tests pin the browser's
 * clock with HOMEHUB_TEST_NOW; the server follows the same instant only against the Firestore
 * emulator, so a misset variable can never pin production's clock. Anything else (unset,
 * unparsable) is the real time. Operations take the instant as `now` from their caller
 * rather than reading a clock again.
 */
export const serverNow = (env: Partial<Record<string, string | undefined>> = process.env): Date => {
  const configured = env.FIRESTORE_EMULATOR_HOST ? env.HOMEHUB_TEST_NOW : undefined;
  const parsed = configured ? new Date(configured) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
};
