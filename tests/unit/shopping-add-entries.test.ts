import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseAddEntries } from '../../src/lib/shopping/add-entries';

// The entries of one shopping add as the server checks them (audit 3 EH-23; formerly the
// tablet's `deviceAddEntries`): shared by a tablet's quick add and a personal scan.

describe('the entries of an add (parseAddEntries, checked again by the server)', () => {
  it('folds repeats of one name only within one package size (QA3-4 review)', () => {
    const parsed = parseAddEntries([
      { name: 'Chicken', quantity: 1, size: 2, sizeUnit: 'lb' }, { name: 'chicken', quantity: 1, size: 3, sizeUnit: 'lb' },
      { name: 'Chicken', quantity: 2, size: 2, sizeUnit: 'lb' }, { name: 'Chicken', quantity: 1 },
    ]);
    assert.deepEqual(parsed?.map((entry) => [entry.quantity, entry.size ?? null]), [[3, 2], [1, 3], [1, null]]);
  });

  it('keeps a confirmed merge\'s rememberAlias (SH3-4), only with mergeInto', () => {
    assert.deepEqual(parseAddEntries([{ name: 'milk', quantity: 1, mergeInto: 'item-1', rememberAlias: true }]), [
      { name: 'Milk', quantity: 1, mergeInto: 'item-1', rememberAlias: true },
    ]);
    assert.equal(parseAddEntries([{ name: 'milk', quantity: 1, rememberAlias: true }]), null, 'no item chosen');
    assert.equal(parseAddEntries([{ name: 'milk', quantity: 1, forceNew: true, rememberAlias: true }]), null, 'a new item teaches nothing');
    assert.equal(parseAddEntries([{ name: 'milk', quantity: 1, mergeInto: 'item-1', rememberAlias: 'yes' }]), null);
    assert.deepEqual(parseAddEntries([{ name: 'milk', quantity: 1, mergeInto: 'item-1', rememberAlias: false }]), null, 'only true');
  });

  it('normalizes names as quick add does and adds up repeats', () => {
    assert.deepEqual(parseAddEntries([{ name: '  milk ', quantity: 1 }, { name: 'Bread', quantity: 2 }, { name: 'MILK', quantity: 3 }]), [
      { name: 'Milk', quantity: 4 }, { name: 'Bread', quantity: 2 },
    ]);
    assert.deepEqual(parseAddEntries([{ name: 'Tea', quantity: 999 }, { name: 'tea', quantity: 5 }]), [{ name: 'Tea', quantity: 999 }]);
  });

  it('refuses nothing, more than 20, an empty name, a quantity outside 1-999 or not whole', () => {
    assert.equal(parseAddEntries([]), null);
    assert.equal(parseAddEntries('milk'), null);
    assert.equal(parseAddEntries(Array.from({ length: 21 }, (_, index) => ({ name: `n${index}`, quantity: 1 }))), null);
    assert.equal(parseAddEntries([{ name: ' ', quantity: 1 }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 0 }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1000 }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1.5 }]), null);
    assert.equal(parseAddEntries([{ name: 'x'.repeat(501), quantity: 1 }]), null);
  });

  it('keeps a package size (both or neither, within the rules) apart from the count', () => {
    assert.deepEqual(parseAddEntries([{ name: 'Oat milk', quantity: 1, size: 1.75, sizeUnit: ' L ' }]), [{ name: 'Oat milk', quantity: 1, size: 1.75, sizeUnit: 'L' }]);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, size: 2 }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, sizeUnit: 'g' }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, size: 0, sizeUnit: 'g' }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, size: 100_001, sizeUnit: 'g' }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, size: 5, sizeUnit: 'x'.repeat(17) }]), null);
    // A multipack's containers (SH3-22): 2 to 1,000, with a size only (a bulk pack of 100 or 1,000 keeps its count).
    assert.deepEqual(parseAddEntries([{ name: 'Yogurt', quantity: 1, size: 150, sizeUnit: 'g', packCount: 3 }]), [{ name: 'Yogurt', quantity: 1, size: 150, sizeUnit: 'g', packCount: 3 }]);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, packCount: 3 }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, size: 150, sizeUnit: 'g', packCount: 1 }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, size: 150, sizeUnit: 'g', packCount: 2.5 }]), null);
    assert.deepEqual(parseAddEntries([{ name: 'Cups', quantity: 1, size: 8, sizeUnit: 'fl oz', packCount: 100 }]), [{ name: 'Cups', quantity: 1, size: 8, sizeUnit: 'fl oz', packCount: 100 }]);
    assert.deepEqual(parseAddEntries([{ name: 'Cups', quantity: 1, size: 8, sizeUnit: 'fl oz', packCount: 1000 }])?.[0].packCount, 1000);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, size: 150, sizeUnit: 'g', packCount: 1001 }]), null);
  });

  it('keeps a package no size can hold as written, marked unresolved, never as the quantity (SH3-22)', () => {
    assert.deepEqual(parseAddEntries([{ name: 'Cups', quantity: 2, packageText: '  100   cups ', packageUnresolved: true }]), [
      { name: 'Cups', quantity: 2, packageText: '100 cups', packageUnresolved: true },
    ]);
    assert.deepEqual(parseAddEntries([{ name: 'Napkins', quantity: 1, packageText: 'Pack of 5000', packageUnresolved: true }])?.[0].packageText, 'Pack of 5000');
    // Both or neither; the marker only true; never beside a size; 1 to 80 characters.
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, packageText: '100 cups' }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, packageUnresolved: true }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, packageText: '100 cups', packageUnresolved: false }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, packageText: ' ', packageUnresolved: true }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, packageText: 'x'.repeat(81), packageUnresolved: true }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, packageText: 7, packageUnresolved: true }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, size: 8, sizeUnit: 'oz', packageText: '100 cups', packageUnresolved: true }]), null);
  });

  it('keeps an explicit merge choice per entry and never folds it into another', () => {
    assert.deepEqual(parseAddEntries([
      { name: 'Milk', quantity: 1 },
      { name: 'milk', quantity: 1, mergeInto: 'milk-ab12' },
      { name: 'MILK', quantity: 2, forceNew: true },
      { name: 'Milk', quantity: 1 },
    ]), [
      { name: 'Milk', quantity: 2 },
      { name: 'Milk', quantity: 1, mergeInto: 'milk-ab12' },
      { name: 'MILK', quantity: 2, forceNew: true },
    ]);
  });

  it('refuses a malformed choice, or both choices at once', () => {
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, mergeInto: '' }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, mergeInto: 'a/b' }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, mergeInto: '__x__' }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, mergeInto: 7 }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, forceNew: false }]), null);
    assert.equal(parseAddEntries([{ name: 'x', quantity: 1, mergeInto: 'a', forceNew: true }]), null);
  });
});
