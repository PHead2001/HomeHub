// AU-12, audit 3 HH-01: the Home Assistant token at rest. The code lives in
// functions/src/shared/ha-token-crypto.ts so the scheduled sensor check (AU3-10) decrypts with
// exactly the same code; this path keeps the web app's imports.
export * from '@functions/shared/ha-token-crypto';
