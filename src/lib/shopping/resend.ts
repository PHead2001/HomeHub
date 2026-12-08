/**
 * One server call that must never apply twice (SH3-4: a phone's confirmed merge through the
 * server's add): the same `opId` for the first send and, when that send never answered (a
 * dropped connection, a call that threw), for one resend. The server's op ledger answers a resent
 * opId from its record, so an add that was applied before its answer was lost is never applied
 * again. An answer, even a refusal, is never resent. Pure; unit tested in
 * tests/unit/product-matching.test.ts.
 */
export function sendWithResend<T>(send: (opId: string) => Promise<T>, opId: string): Promise<T> {
  return send(opId).catch(() => send(opId));
}

/** The answer if it comes within `ms`, else `null` (the call goes on; its promise still settles). */
export function answerWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
