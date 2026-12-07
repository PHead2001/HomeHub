import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The shopping list's and the pantry form's scan card (useListScanCard) apply the scan station's
// fixes (BL3-1, SH3-23): a typed repeat before the card is up is kept for that product only and
// dropped when its scan ends without a card (a tick); the photo belongs to its card.
test('useListScanCard keeps repeats per product and scopes the photo to its card', () => {
  const source = readFileSync('src/components/barcode/use-list-scan-card.tsx', 'utf8');
  assert.doesNotMatch(source, /extra\.current/);
  assert.match(source, /pendingFor\(pendingMore\.current, scanKey\(barcode\)\)/);
  assert.match(source, /pendingMore\.current = null;\r?\n\s*repeat\.current = cardClosed/);
  assert.match(source, /else pendingMore\.current = morePending\(pendingMore\.current, key\);/);
  assert.doesNotMatch(source, /const picked = photoFile/);
  assert.equal((source.match(/await cardPhoto\.forCard\(photoCard\)/g) ?? []).length, 2);
  // A repeat typed while the action gets ready goes with it.
  assert.equal((source.match(/withLaterRepeats\(draft, cardRepeats\.current - repeatsAtTap\)/g) ?? []).length, 2);
  // Closing the scanner mid-action never lets the old action close a card opened after it.
  assert.equal((source.match(/if \(started === generation\.current\) closeCard\(\);/g) ?? []).length, 2);
});
