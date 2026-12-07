import 'server-only';

// The transport lives in functions/src/shared/ha-transport.ts so the scheduled sensor check
// (AU3-10) uses exactly the same address checks, pinning, timeouts and size caps.
export * from '@functions/shared/ha-transport';
