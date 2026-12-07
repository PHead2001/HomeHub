/**
 * Plain words for a refused scanner write (audit 3 EH-23): the answers of the personal
 * scanner actions, as the screens say them. Pure; unit tested.
 */
import type { PersonalScanRefusal } from './refusals';

export function scannerRefusalCopy(code: PersonalScanRefusal): string {
  switch (code) {
    case 'unauthenticated':
      return 'Your sign-in could not be verified. Please sign in again.';
    case 'forbidden':
      return 'You need shopping access in this household to change stock and lists.';
    case 'wrong_account':
      return 'That change was made under another account, so it was not saved.';
    case 'unavailable':
    case 'failed':
      return 'HomeHub could not answer just now. Try again in a moment.';
    case 'stale_intent':
      return 'It waited too long to sync.';
    case 'changed_since':
    case 'not_undoable':
      return 'It changed since, so it was not undone.';
    case 'undo_expired':
      return 'It was too late to undo.';
    case 'already_undone':
      return 'It was already undone.';
    case 'conflict':
    case 'invalid':
    default:
      return 'HomeHub refused that change.';
  }
}

/** The toast after an Undo of a scanner write, or null when it needs none (it was undone). */
export function scannerUndoCopy(answer: { state: 'removed' } | { state: 'saved'; data: { status: string } } | { state: 'refused'; code: PersonalScanRefusal } | { state: 'queued' }): { title: string; description?: string } | null {
  if (answer.state === 'removed') return null;
  if (answer.state === 'saved') return null;
  if (answer.state === 'queued') return { title: 'Undo saved on this device', description: 'It is undone when the connection is back, if nothing changed meanwhile.' };
  if (answer.code === 'already_undone') return null;
  return { title: 'Not undone', description: scannerRefusalCopy(answer.code) };
}
