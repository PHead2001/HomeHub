/**
 * Camera scanner errors (`BarcodeScanner`): what kind each is and how it reads.
 * A camera that cannot be used is not an app error (BL3-2): the scanner shows one
 * plain message over the camera area (also read out by its status line), with the
 * barcode number field as the way on and Retry where a second try can help. No
 * toast, and the problem is logged as a warning, never a console error. A scanner
 * can report the same failure over and over while it stays open (the decoder
 * retrying a camera it cannot start), so each kind is logged once per open
 * session; a newly opened scanner is a new session. Pure, no DOM.
 */

export type ScannerErrorKind = 'permission' | 'no-camera' | 'camera-busy' | 'not-supported' | 'start-failed';

/** The kind of a scanner error, from its DOMException-style `name`. */
export function scannerErrorKind(error: unknown): ScannerErrorKind {
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name: unknown }).name) : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'permission';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'no-camera';
    case 'NotReadableError':
      return 'camera-busy';
    case 'NotSupportedError':
      return 'not-supported';
    // AbortError and anything unnamed: the camera did not start this time.
    default:
      return 'start-failed';
  }
}

export type ScannerErrorCopy = { title: string; description: string; retry: boolean };

/**
 * What the scanner says for each kind. `desktop` (a fine pointer and no touch: a
 * computer, where most people have no camera) points to a phone or the kitchen
 * tablet for the kinds no retry can fix.
 */
export function scannerErrorCopy(kind: ScannerErrorKind, { desktop = false }: { desktop?: boolean } = {}): ScannerErrorCopy {
  const elsewhere = desktop
    ? 'Use a phone or the kitchen tablet to scan, or type the barcode number instead.'
    : 'Type the barcode number instead.';
  switch (kind) {
    case 'permission':
      return { title: 'Camera access is off', description: 'Allow the camera for this site in your browser settings, then Retry. Or type the barcode number instead.', retry: true };
    case 'no-camera':
      return { title: 'No camera found', description: `This device has no camera the scanner can use. ${elsewhere}`, retry: false };
    case 'not-supported':
      return { title: 'Camera scanning not available', description: `This browser cannot use a camera for scanning. ${elsewhere}`, retry: false };
    case 'camera-busy':
      return { title: 'Camera in use', description: 'Another app or tab is using the camera. Close it there and Retry, or type the barcode number instead.', retry: true };
    case 'start-failed':
      return { title: 'Camera did not start', description: 'It often works on a second try. Retry, or type the barcode number instead.', retry: true };
  }
}

/** One open scanner's record of the error kinds it has already logged. */
export type ScannerErrorSession = { readonly logged: ReadonlySet<ScannerErrorKind> };

export const newScannerErrorSession = (): ScannerErrorSession => ({ logged: new Set() });

/**
 * Whether an error of `kind` is the first of its kind in `session` (then it is
 * logged, as a warning), and the session after it.
 */
export function reportScannerError(session: ScannerErrorSession, kind: ScannerErrorKind): { first: boolean; session: ScannerErrorSession } {
  if (session.logged.has(kind)) return { first: false, session };
  return { first: true, session: { logged: new Set([...session.logged, kind]) } };
}
