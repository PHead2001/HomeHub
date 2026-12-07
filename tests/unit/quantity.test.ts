import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { formatQuantity, unitForCount } from '../../src/lib/quantity';

describe('the shared quantity formatter (SH3-16)', () => {
  test('count units are singular for exactly one', () => {
    assert.equal(formatQuantity(1, 'items'), '1 item');
    assert.equal(formatQuantity(1, 'cans'), '1 can');
    assert.equal(formatQuantity(1, 'bottles'), '1 bottle');
    assert.equal(formatQuantity(1, 'pieces'), '1 piece');
    assert.equal(formatQuantity(1, 'slices'), '1 slice');
    assert.equal(formatQuantity(1, 'packs'), '1 pack');
  });

  test('and plural otherwise, from either spelling', () => {
    assert.equal(formatQuantity(2, 'items'), '2 items');
    assert.equal(formatQuantity(0, 'cans'), '0 cans');
    assert.equal(formatQuantity(3, 'item'), '3 items');
    assert.equal(formatQuantity(1.5, 'bag'), '1.5 bags');
  });

  test('measured and unknown units are never changed', () => {
    assert.equal(formatQuantity(1, 'kg'), '1 kg');
    assert.equal(formatQuantity(1, 'fl oz'), '1 fl oz');
    assert.equal(formatQuantity(250, 'g'), '250 g');
    assert.equal(formatQuantity(1, 'lbs'), '1 lbs');
    assert.equal(unitForCount(1, 'tsp'), 'tsp');
  });

  test('a rounded amount prints as given; no unit prints the number alone', () => {
    assert.equal(formatQuantity(1, 'items', '1'), '1 item');
    assert.equal(formatQuantity(0.004, 'kg', '0.004'), '0.004 kg');
    assert.equal(formatQuantity(1, ''), '1');
  });
});
