import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { AFTER_CLOSE_MS, cardClosed, cardOpened, decideScan, morePending, NO_CARD, pendingFor } from '../../src/lib/barcode/scan-repeat';

const MILK = '0008500002012';
const BREAD = '0008500002029';

describe('scan card repeat policy (BL3-1, SH3-22)', () => {
  test('no card open: any read opens one', () => {
    assert.equal(decideScan(NO_CARD, { code: MILK, source: 'camera', now: 0 }), 'open');
    assert.equal(decideScan(NO_CARD, { code: MILK, source: 'typed', now: 0 }), 'open');
  });

  test('the same barcode held in view while its card is open is one card', () => {
    const open = cardOpened(NO_CARD, MILK);
    for (const now of [100, 3_100, 60_000]) assert.equal(decideScan(open, { code: MILK, source: 'camera', now }), 'ignore');
  });

  test('a deliberate second scan of the same product while its card is open is one more', () => {
    assert.equal(decideScan(cardOpened(NO_CARD, MILK), { code: MILK, source: 'typed', now: 10 }), 'more');
  });

  test('another product while a card is open waits for it', () => {
    const open = cardOpened(NO_CARD, MILK);
    assert.equal(decideScan(open, { code: BREAD, source: 'camera', now: 10 }), 'wait');
    assert.equal(decideScan(open, { code: BREAD, source: 'typed', now: 10 }), 'wait');
  });

  test('shortly after the card closes the camera still sees that package; later, or typed, it is a new card', () => {
    const closed = cardClosed(cardOpened(NO_CARD, MILK), 1_000);
    assert.deepEqual(closed, { open: null, closed: { code: MILK, at: 1_000 } });
    assert.equal(decideScan(closed, { code: MILK, source: 'camera', now: 1_000 + AFTER_CLOSE_MS - 1 }), 'ignore');
    assert.equal(decideScan(closed, { code: MILK, source: 'camera', now: 1_000 + AFTER_CLOSE_MS }), 'open');
    assert.equal(decideScan(closed, { code: MILK, source: 'typed', now: 1_001 }), 'open');
    assert.equal(decideScan(closed, { code: BREAD, source: 'camera', now: 1_001 }), 'open');
  });

  test('closing without an open card changes nothing', () => {
    assert.equal(cardClosed(NO_CARD, 5), NO_CARD);
  });
});

describe('deliberate repeats before the card is up, kept per product (BL3-1)', () => {
  test('counted for their product only; another product starts again', () => {
    let pending = morePending(null, 'A');
    pending = morePending(pending, 'A');
    assert.equal(pendingFor(pending, 'A'), 2);
    assert.equal(pendingFor(pending, 'B'), 0, 'never handed to the next product');
    pending = morePending(pending, 'B');
    assert.deepEqual(pending, { code: 'B', count: 1 });
    assert.equal(pendingFor(null, 'A'), 0);
  });

  test('the scan station sends a typed repeat during a cardless Used up as one more Used up, and keeps none for the next card', () => {
    const source = readFileSync('src/components/barcode/kitchen-scan-station.tsx', 'utf8');
    assert.doesNotMatch(source, /extra\.current/);
    assert.match(source, /for \(let more = takeMore\(key\); more > 0; more = takeMore\(key\)\)/);
    assert.match(source, /const more = takeMore\(code\);/);
    assert.match(source, /pendingMore\.current = null;\r?\n\s*repeat\.current = cardClosed/);
    // The photo goes with its own card only.
    assert.doesNotMatch(source, /const picked = photoFile/);
    assert.match(source, /await cardPhoto\.forCard\(photoCard\)/);
    // A repeat typed while the action gets ready goes with it (never lost when the card closes).
    assert.equal((source.match(/withLaterRepeats\(draft, repeats\.count - repeatsAtTap\)/g) ?? []).length, 2);
    assert.equal((source.match(/const repeats = cardRepeats\.current;/g) ?? []).length, 2);
    // A waiting product keeps the action it was scanned in and its typed repeats.
    assert.match(source, /queueWaiting\(waitingCodes\.current, \{ code: barcode, key, more: carried\?\.more \?\? 0, mode: carried\?\.mode \?\? mode \}, source\)/);
    assert.match(source, /handleOne\(barcode, action\)/);
    // A scan that ends without a card (a Used up, a failure) hands over to the product that waited.
    assert.match(source, /if \(!opened\) \{\r?\n(?:\s*\/\/[^\n]*\r?\n)?\s*pendingMore\.current = null;\r?\n\s*repeat\.current = cardClosed\(repeat\.current, Date\.now\(\)\);\r?\n\s*drainWaiting\(\);/);
    // Add to list matches against the list it goes to (read at the tap when it is not the loaded
    // destination), and a similar item is asked about before anything is sent.
    assert.match(source, /target\.list\.id === destinationList\?\.id && listItems\.status === 'ready'/);
    assert.match(source, /readListItems\(context\.householdId, target\.list\.id\)/);
    assert.match(source, /if \(currentMatch\.kind === 'ask' && !choice\) \{\r?\n\s*setAskedMatch\(currentMatch\);/);
  });
});
