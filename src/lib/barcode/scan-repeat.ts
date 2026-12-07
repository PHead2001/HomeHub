/**
 * Which camera reads become a scan card (BL3-1, SH3-22; docs/modules/barcode-library/README.md,
 * "The scan card"). Pure, so every scanner screen applies the same policy; unit tested in
 * tests/unit/barcode-scan-repeat.test.ts.
 *
 * The camera reports a package for as long as it is in view (the scanner itself already drops
 * the same code read again within 3 s, `paceScan`). On top of that:
 * - While a product's card is open, the camera reading that same barcode again is ignored: one
 *   card, however long the package stays in view or comes back into it.
 * - A deliberate second scan of that product while its card is open (the barcode typed, or the
 *   scanner's "Use barcode" pressed again) is one more: the card's quantity goes up by one.
 * - Shortly after the card closes (`AFTER_CLOSE_MS`) the camera reading the same barcode is still
 *   the package that was just handled, so it is ignored; after that, or typed at once, it opens a
 *   new card (a second identical product).
 * - Another barcode while a card is open waits its turn: its card opens when this one closes
 *   (`queueWaiting`: once per product, a deliberate repeat of it while it waits is one more).
 */
export type ScanSource = 'camera' | 'typed';

/** How long after a card closes the camera's read of the same barcode is still that package. */
export const AFTER_CLOSE_MS = 2_500;

export type RepeatState = {
  /** The barcode whose card is open, or null. */
  open: string | null;
  /** The barcode whose card closed last, and when. */
  closed: { code: string; at: number } | null;
};

export const NO_CARD: RepeatState = { open: null, closed: null };

export type ScanDecision =
  /** Open a card for it. */
  | 'open'
  /** One more on the open card (a deliberate second scan of the same product). */
  | 'more'
  /** Drop it: the camera still sees the package whose card is open or just closed. */
  | 'ignore'
  /** Another product while a card is open: its card opens after this one. */
  | 'wait';

/** What to do with a read of `code` (from the camera, or typed) at `now`. */
export function decideScan(state: RepeatState, read: { code: string; source: ScanSource; now: number }, afterCloseMs = AFTER_CLOSE_MS): ScanDecision {
  if (state.open !== null) {
    if (state.open !== read.code) return 'wait';
    return read.source === 'typed' ? 'more' : 'ignore';
  }
  if (read.source === 'camera' && state.closed && state.closed.code === read.code && read.now - state.closed.at < afterCloseMs) return 'ignore';
  return 'open';
}

/**
 * Deliberate second scans of a product that came before its card was up (the lookup still
 * running) or while its cardless Used up was being sent. Kept per product: they belong to that
 * product only, never to the next product's card.
 */
export type PendingMore = { code: string; count: number } | null;

/** One more deliberate scan of `code` (a different product's pending count is dropped). */
export const morePending = (pending: PendingMore, code: string): PendingMore =>
  (pending && pending.code === code ? { code, count: pending.count + 1 } : { code, count: 1 });

/** How many deliberate repeats of `code` are pending (0 for any other product). */
export const pendingFor = (pending: PendingMore, code: string): number => (pending && pending.code === code ? pending.count : 0);

/** A card for `code` opened. */
export const cardOpened = (state: RepeatState, code: string): RepeatState => ({ ...state, open: code });

/** The open card closed (an action, Skip or Undo) at `now`. */
export const cardClosed = (state: RepeatState, now: number): RepeatState =>
  state.open === null ? state : { open: null, closed: { code: state.open, at: now } };

/**
 * A product read while another product's card is open (`wait`), queued for its turn. `more`:
 * the deliberate repeats of it that came while it waited (its card opens with them, or, in Used
 * up, each is one more Used up).
 */
export type WaitingScan = { code: string; key: string; more: number };

/**
 * `entry` queued behind the open card: a product already waiting is not queued twice. A deliberate
 * repeat of it (typed, or the scanner's "Use barcode" pressed again) is one more on its entry,
 * with any repeats the entry carries itself; the camera reading it again is the same package and
 * changes nothing.
 */
export function queueWaiting<T extends WaitingScan>(queue: readonly T[], entry: T, source: ScanSource): T[] {
  const index = queue.findIndex((waiting) => waiting.key === entry.key);
  if (index < 0) return [...queue, entry];
  if (source !== 'typed') return [...queue];
  return queue.map((waiting, at) => (at === index ? { ...waiting, more: waiting.more + 1 + entry.more } : waiting));
}
