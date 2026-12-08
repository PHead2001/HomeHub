'use client';

import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import { isShellBusy, markBusy, subscribeShellBusy, type BusyReason } from '@/lib/shell/busy';
import { createSavedRelease } from '@/lib/shell/drafts';

/**
 * Holds the shell busy while `dirty` is true, so nothing reloads the page on its
 * own while a form has unsaved input (see `src/lib/shell/busy.ts`). `scope`: the element
 * holding the form's fields; once `dirty` turns false again (saved, or reset by the page),
 * the drafts typed in it stop holding a deploy-skew reload (EH-2, `src/lib/shell/drafts.ts`),
 * also when the saved values stay in the fields or the save was a plain button.
 *
 *   const form = useForm(...);
 *   useUnsavedInput(form.formState.isDirty, 'unsaved-input', formRef);
 */
export function useUnsavedInput(dirty: boolean, reason: BusyReason = 'unsaved-input', scope?: RefObject<HTMLElement | null>): void {
  const [savedRelease] = useState(() => createSavedRelease());
  useEffect(() => {
    savedRelease(dirty, scope?.current);
    if (!dirty) return;
    return markBusy(reason);
  }, [dirty, reason, scope, savedRelease]);
}

/** True while anything holds the shell busy (a save, an Undo toast, unsaved input). */
export function useShellBusy(): boolean {
  return useSyncExternalStore(subscribeShellBusy, isShellBusy, () => false);
}
