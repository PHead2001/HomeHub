import 'server-only';

import type { DeviceRefusal } from '@/lib/devices/action-policy';
import { OperationError } from '@/lib/server/operation-errors';

/** A device action, PIN verification or op-ledger refusal (section 8.5 codes). */
export class DeviceActionError extends Error {
  constructor(readonly code: DeviceRefusal, readonly retryAfterSec?: number, readonly attemptsLeft?: number) {
    super(code);
    this.name = 'DeviceActionError';
  }
}

/**
 * A shared operation's neutral refusal as a device refusal, one to one (audit 3 EH-23): out of
 * shape is `invalid_input`; `conflict`, `changed_since`, `not_undoable`, `undo_expired`,
 * `forbidden`, `already_undone` and `stale_intent` keep their names. Anything else is rethrown.
 */
export const asDeviceError = (error: unknown): never => {
  if (error instanceof OperationError) throw new DeviceActionError(error.code === 'invalid' ? 'invalid_input' : error.code);
  throw error;
};
