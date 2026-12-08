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
  // Counted on this card's own counter (a card opened later, even after the scanner closed and
  // opened again, has its own): a later product never changes an earlier card's quantity.
  assert.equal((source.match(/withLaterRepeats\(draft, repeats\.count - repeatsAtTap\)/g) ?? []).length, 2);
  assert.equal((source.match(/const repeats = cardRepeats\.current;/g) ?? []).length, 2);
  assert.equal((source.match(/cardRepeats\.current = \{ count: 0 \};/g) ?? []).length, 2);
  // A product typed twice while another card is open keeps both scans.
  assert.match(source, /waitingCodes\.current = queueWaiting\(waitingCodes\.current, \{ code: barcode, key, more: carried \}, source\);/);
  assert.match(source, /handleScanRef\.current\(next\.code, 'typed', next\.more\)/);
  // Items still loading: Add to list reads the list and asks about a similar item before sending.
  assert.match(source, /itemsReady === false\r?\n\s*\? listMatch\(draft, shoppingCandidates\(await readListItems\(householdId, list\.id\), list\.id\), aliases\)/);
  assert.match(source, /if \(currentMatch\.kind === 'ask' && !choice\) \{/);
  // A scan is tied to the scanner it was made on when it is queued: one still queued (or about to
  // be drained) when that scanner closed is dropped before any host callback or lookup.
  assert.match(source, /const started = generation\.current;\r?\n\s*queue\.current = queue\.current\.then\(\(\) => handleOne\(barcode, started\)\);/);
  assert.match(source, /async \(barcode: string, started: number\) => \{\r?\n\s*if \(started !== generation\.current\) return;/);
  assert.match(source, /if \(session === generation\.current\) handleScanRef\.current\(/);
  // Closing the scanner mid-action never lets the old action close a card opened after it.
  assert.equal((source.match(/if \(started === generation\.current\) closeCard\(\);/g) ?? []).length, 2);
});

// Every host whose items come from a live listener says when they are not loaded yet (or the
// listener failed), so Add to list reads the list before it sends (never a name-only merge).
test('the list and pantry hosts pass their items\' readiness to the scan card', () => {
  const tick = readFileSync('src/components/shopping/scan-to-tick.tsx', 'utf8');
  assert.match(tick, /itemsReady = true,/);
  assert.match(tick, /items,\r?\n\s*itemsReady,\r?\n\s*aisles,/);
  const list = readFileSync('src/components/shopping-list-client.tsx', 'utf8');
  assert.equal((list.match(/itemsReady(?:=\{|: )itemsState\.status === 'ready'/g) ?? []).length, 2, 'Add Item and Scan to tick');
  const pantry = readFileSync('src/components/pantry-inventory-client.tsx', 'utf8');
  assert.match(pantry, /itemsReady: scanListItems\.status === 'ready'/);
});
