import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { queueWaiting } from '../../src/lib/barcode/scan-repeat';

const MILK = '0008500002012';
const BREAD = '0008500002029';

describe('products waiting behind an open card (BL3-1)', () => {
  const entry = (code: string, more = 0) => ({ code, key: code, more });

  test('a product is queued once; the camera reading it again changes nothing', () => {
    let queue = queueWaiting([], entry(BREAD), 'camera');
    queue = queueWaiting(queue, entry(BREAD), 'camera');
    assert.deepEqual(queue, [entry(BREAD)]);
  });

  test('a deliberate repeat of a waiting product is one more on it, never lost', () => {
    let queue = queueWaiting([], entry(BREAD), 'typed');
    queue = queueWaiting(queue, entry(BREAD), 'typed');
    queue = queueWaiting(queue, entry(MILK), 'camera');
    queue = queueWaiting(queue, entry(BREAD), 'typed');
    assert.deepEqual(queue, [entry(BREAD, 2), entry(MILK)]);
  });

  test('an entry queued again keeps the repeats it carries', () => {
    assert.deepEqual(queueWaiting([], entry(BREAD, 2), 'typed'), [entry(BREAD, 2)]);
    assert.deepEqual(queueWaiting([entry(BREAD, 1)], entry(BREAD, 2), 'typed'), [entry(BREAD, 4)]);
  });

  test('the first entry keeps its own fields (the mode it was scanned in)', () => {
    const queue = queueWaiting([{ ...entry(BREAD), mode: 'restock' }], { ...entry(BREAD), mode: 'used' }, 'typed');
    assert.deepEqual(queue, [{ ...entry(BREAD, 1), mode: 'restock' }]);
  });
});
