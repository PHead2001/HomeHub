import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// BL3-1: the tablet's scan panel keeps deliberate repeats per product (`morePending`): during a
// cardless Used up each is one more Used up, and none is handed to the next product's card.
test('the tablet scan panel sends a typed repeat during a Used up as one more Used up', () => {
  const source = readFileSync('src/components/devices/tablet-shopping.tsx', 'utf8');
  assert.doesNotMatch(source, /extra\.current/);
  assert.match(source, /for \(let more = takeMore\(scanKey\(code\)\); more > 0; more = takeMore\(scanKey\(code\)\)\)/);
  assert.match(source, /pendingMore\.current = null;\r?\n\s*repeat\.current = cardClosed/);
  assert.match(source, /else pendingMore\.current = morePending\(pendingMore\.current, key\);/);
});

test('the tablet scan panel queues a repeat typed while the card is being sent as the next card', () => {
  const source = readFileSync('src/components/devices/tablet-shopping.tsx', 'utf8');
  assert.match(source, /if \(cardShown\.current && cardSending\.current\) \{/);
  assert.match(source, /queueWaiting\(waitingCodes\.current, \{ code, key, more: carried\?\.more \?\? 0, mode: modeRef\.current, asCard: true \}, 'typed'\)/);
  assert.match(source, /if \(local && action === 'used' && !carried\?\.asCard\) \{/);
});

test('a product waiting behind a card keeps the action it was scanned in and its typed repeats (BL3-1)', () => {
  const source = readFileSync('src/components/devices/tablet-shopping.tsx', 'utf8');
  assert.match(source, /queueWaiting\(waitingCodes\.current, \{ code, key, more: carried\?\.more \?\? 0, mode: carried\?\.mode \?\? modeRef\.current, asCard: carried\?\.asCard \?\? false \}, source\)/);
  assert.match(source, /handleScanRef\.current\(next\.code, 'typed', \{ more: next\.more, mode: next\.mode, asCard: next\.asCard \}\)/);
  assert.match(source, /const action = carried\?\.mode \?\? modeRef\.current;/);
});

test('each card action keeps one opId across retries until it is applied or saved on the tablet', () => {
  const source = readFileSync('src/components/devices/tablet-shopping.tsx', 'utf8');
  assert.match(source, /capability: 'pantry\.restock', label: input\.name, opId: cardOp\('pantry\.restock'\)/);
  assert.match(source, /capability: 'shopping\.add', label: `Add \$\{input\.name\}`, opId: cardOp\('shopping\.add'\)/);
  assert.match(source, /if \(formOpAfter\(outcome\) === 'renew'\) delete cardOps\.current\['pantry\.restock'\];/);
  assert.match(source, /if \(formOpAfter\(outcome\) === 'renew'\) delete cardOps\.current\['shopping\.add'\];/);
  // A new card starts with new opIds.
  assert.match(source, /cardSending\.current = false;\r?\n\s*cardOps\.current = \{\};/);
  // An open card holds the unsaved-input mark (the idle return never drops it).
  assert.match(source, /useUnsavedInput\(card !== null\);/);
});
