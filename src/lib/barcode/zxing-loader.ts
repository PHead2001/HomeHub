/**
 * The barcode library (`@zxing/library`), loaded on demand (audit 3 EH-7): one shared
 * import, started when a scanner opens or a control that opens one is about to be used
 * (pointer over it, pressed or focused: `preloadScannerProps`), so no page downloads
 * it at startup. A failed load is forgotten, so the next open tries again.
 */

type Zxing = typeof import('@zxing/library');

let pending: Promise<Zxing> | null = null;

/** The barcode library; one download however many scanners ask. */
export function loadZxing(): Promise<Zxing> {
  pending ??= import('@zxing/library').catch((error: unknown) => {
    pending = null;
    throw error;
  });
  return pending;
}

/** Starts the download early; a failure here is retried when the scanner opens. */
export function preloadBarcodeScanner(): void {
  void loadZxing().catch(() => undefined);
}

/**
 * Starts the download once the browser is idle (`requestIdleCallback`, else after 2 s), for
 * a view whose main job is scanning (the wall tablet's Shopping and Pantry). Returns a cleanup.
 */
export function preloadBarcodeScannerWhenIdle(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(preloadBarcodeScanner, { timeout: 5_000 });
    return () => window.cancelIdleCallback(id);
  }
  const timer = window.setTimeout(preloadBarcodeScanner, 2_000);
  return () => window.clearTimeout(timer);
}

/** Spread on a control that opens a scanner: intent starts the download before the tap lands. */
export const preloadScannerProps = {
  onPointerEnter: preloadBarcodeScanner,
  onPointerDown: preloadBarcodeScanner,
  onFocus: preloadBarcodeScanner,
} as const;
