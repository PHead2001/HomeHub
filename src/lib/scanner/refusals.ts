/**
 * Why a personal scanner write was refused (audit 3 EH-23): the answers of the personal
 * scanner actions (src/app/shopping/scanner-actions.ts). Pure, shared by the server actions
 * and the client.
 * - `unauthenticated`, `forbidden`, `unavailable`: the person's authorization
 *   (`authorizeMember`: sign-in, membership and `shopping.edit`, or the verifier is down);
 * - `wrong_account`: the request was made for another account than the one signed in;
 * - the operation's neutral refusals (`OperationErrorCode`): `invalid`, `conflict`,
 *   `changed_since`, `not_undoable`, `undo_expired`, `already_undone`, `stale_intent`;
 * - `failed`: anything else (no answer about what happened).
 */
export type PersonalScanRefusal =
  | 'unauthenticated'
  | 'forbidden'
  | 'unavailable'
  | 'wrong_account'
  | 'invalid'
  | 'conflict'
  | 'changed_since'
  | 'not_undoable'
  | 'undo_expired'
  | 'already_undone'
  | 'stale_intent'
  | 'failed';
