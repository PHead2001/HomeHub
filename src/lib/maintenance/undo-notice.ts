/**
 * What a Mark done Undo's answer says (pure; the Maintenance page and the command palette's
 * everyday preview, QA3-4, show the same words). A refusal arrives as a normal answer
 * (`expired`, `superseded`, `has_attachments`): the log and schedule stay as they are.
 */
import type { UndoResult } from '@/lib/server/maintenance-operations';

export const UNDO_HAS_ATTACHMENTS_MESSAGE = 'Remove the attached files first, or keep it done.';

export type UndoNotice = { title: string; description: string; undone: boolean };

/** `kept`: the page's words for fields kept since ("The due date was changed …"), or ''. Null: nothing to say (already undone). */
export function completionUndoNotice(result: UndoResult, name: string, kept: string): UndoNotice | null {
  switch (result.status) {
    case 'undone': return { title: 'Undone', description: kept || `${name} is no longer marked done.`, undone: true };
    case 'superseded': return { title: "Can't undo", description: 'It was marked done again since, so it stays done.', undone: false };
    case 'has_attachments': return { title: "Can't undo", description: UNDO_HAS_ATTACHMENTS_MESSAGE, undone: false };
    case 'expired': return { title: "Can't undo", description: 'The time to undo has passed.', undone: false };
    default: return null;
  }
}
