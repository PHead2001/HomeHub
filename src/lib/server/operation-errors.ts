import 'server-only';

// Neutral refusals of the shared business operations (audit 3 EH-23, EH-13): an operation
// knows nothing about the surface that called it (a personal server action, a wall tablet's
// device action, later automation), so it refuses with one of these codes and each surface
// translates them for its callers (src/lib/server/device-shopping.ts and device-pantry.ts
// into the tablet's `DeviceActionError` codes, src/lib/server/personal-scanner.ts into the
// personal actions' answers). The codes are deliberately the device refusal names where one
// exists, so the device translation is one-to-one (`invalid` is the device `invalid_input`).

export type OperationErrorCode =
  /** The input is out of shape (a bad id, entry, barcode or name). */
  | 'invalid'
  /** The opId is already used by another operation, person or target. */
  | 'conflict'
  /** Undo: the record changed since the operation (by anyone), so nothing is reversed. */
  | 'changed_since'
  /** Undo: the stored operation cannot be reversed by this caller (another credential, an odd entry). */
  | 'not_undoable'
  /** Undo: the window has closed. */
  | 'undo_expired'
  /** Undo: someone other than the original person. */
  | 'forbidden'
  /** The opId was undone before it arrived (a tombstone, or an undone entry). */
  | 'already_undone'
  /** A queued replay older than the bound the ledger can still answer for. */
  | 'stale_intent';

export class OperationError extends Error {
  constructor(readonly code: OperationErrorCode) {
    super(`operation-${code}`);
    this.name = 'OperationError';
  }
}
