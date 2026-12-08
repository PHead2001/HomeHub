// EH-2: typed drafts that an automatic reload must not discard (src/components/shell/skew-recovery.ts).
// A field counts once someone typed into it, and keeps counting (focused or not) until it is
// emptied, removed from the page, its contents are no longer what was typed (the page cleared
// or replaced them), or the form that owns it reports its input saved (`useUnsavedInput` with
// a scope: dirty, then clean again). A keypress or a submit attempt alone never releases it:
// Enter in a field without Enter-to-save, or a submit refused by validation, saves nothing.
// A prefilled field nobody typed into never counts.

/** A field someone typed into (the DOM element; a plain object in tests). */
export type DraftField = { tagName: string; isConnected: boolean; isContentEditable: boolean; textContent: string | null; value?: unknown; type?: unknown };

const NOT_TYPING_INPUTS = new Set(['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset', 'image', 'hidden']);

/** Fields typed into on this page, with what was typed last. */
const typedFields = new Map<DraftField, string>();
const trackedDocs = new WeakSet<Document>();

export const isTypingField = (field: Pick<DraftField, 'tagName' | 'isContentEditable' | 'type'>): boolean => {
  if (field.isContentEditable || field.tagName === 'TEXTAREA') return true;
  return field.tagName === 'INPUT' && !NOT_TYPING_INPUTS.has(String(field.type || 'text').toLowerCase());
};

const contentsOf = (field: DraftField): string | null => {
  const text = field.isContentEditable ? field.textContent : field.value;
  return typeof text === 'string' ? text : null;
};

/** Notes what was typed into a field (the input listener of `trackDrafts`). */
export function noteTyped(field: DraftField, typed: Map<DraftField, string> = typedFields): void {
  if (!isTypingField(field)) return;
  const text = contentsOf(field);
  if (text !== null) typed.set(field, text);
}

/** Forgets the typed fields inside `scope` (its form reported them saved). */
export function releaseTyped(scope: { contains: (node: never) => boolean }, typed: Map<DraftField, string> = typedFields): void {
  for (const field of [...typed.keys()]) {
    if (scope.contains(field as never)) typed.delete(field);
  }
}

/** The field is on the page and still holds exactly what was typed, and that is not blank. */
const holdsDraft = (field: DraftField, typedText: string): boolean => {
  if (!field.isConnected || !isTypingField(field)) return false;
  const text = contentsOf(field);
  return text !== null && text === typedText && text.trim() !== '';
};

/** True while any typed field still holds unsaved text; forgets the fields that no longer do. */
export function hasUnsavedDraft(typed: Map<DraftField, string> = typedFields): boolean {
  for (const [field, typedText] of [...typed]) {
    if (holdsDraft(field, typedText)) return true;
    typed.delete(field);
  }
  return false;
}

/** Notes every field typed into on `doc` (once per document). */
export function trackDrafts(doc: Document = document): void {
  if (trackedDocs.has(doc)) return;
  trackedDocs.add(doc);
  doc.addEventListener('input', (event) => {
    const target = event.target as DraftField | null;
    if (target && typeof target.tagName === 'string') noteTyped(target);
  }, true);
}

/**
 * The release `useUnsavedInput` runs on each render: once its form has been dirty and is clean
 * again (saved, or reset by the page), the typed fields inside `scope` are released. Without
 * a scope nothing is released.
 */
export function createSavedRelease(release: (scope: { contains: (node: never) => boolean }) => void = releaseTyped) {
  let wasDirty = false;
  return (dirty: boolean, scope: { contains: (node: never) => boolean } | null | undefined) => {
    if (dirty) {
      wasDirty = true;
      return;
    }
    if (wasDirty && scope) release(scope);
    wasDirty = false;
  };
}
