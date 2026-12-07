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
  assert.match(source, /repeatCards\.current\.add\(key\)/);
  assert.match(source, /if \(local && action === 'used' && !asCard\) \{/);
});
