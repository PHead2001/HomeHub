import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AFTER_CLOSE_MS, cardClosed, cardOpened, decideScan, NO_CARD } from '../../src/lib/barcode/scan-repeat';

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
