import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// SH3-22: while a card's action is being prepared and sent, the card is read-only. The host has
// taken the card as it was at the tap, so an edit then would be shown and never sent.
test('the scan card takes no edit while busy', () => {
  const source = readFileSync('src/components/barcode/scan-card.tsx', 'utf8');
  // Every edit goes through one guard that ignores it while busy.
  assert.match(source, /const edit = \(next: ScanCardDraft\) => \{\r?\n\s*if \(busy\) return;/);
  assert.equal((source.match(/onChange\(/g) ?? []).length, 1, 'only the guard calls onChange');
  // And the controls say so: shelf, expiry, How many, package, aisle, Remember and the photo.
  for (const control of [
    'disabled={busy}\n            onClick={() => { setPickingDate(false); edit(withShelf(draft, shelf)); }}',
    'disabled={busy || draft.quantity <= 1}',
    'disabled={busy} onClick={() => edit(withQuantity(draft, draft.quantity + 1))}',
    "onChange={(event) => edit({ ...draft, packageText: event.target.value })}\n            disabled={busy}",
    "onChange={(event) => edit({ ...draft, aisle: event.target.value || null })}\n              disabled={busy}",
    'disabled={busy} onCheckedChange',
    '<PhotoPicker photo={photo} disabled={busy} />',
    'readOnly={busy}',
  ]) assert.ok(source.replace(/\r\n/g, '\n').includes(control), control);
});
