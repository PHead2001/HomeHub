import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { memoryStore, withNamedLock } from '../../src/lib/devices/device-store';
import {
  SCANNER_UNDO_OF,
  createScannerIntent,
  enqueueIntent,
  isShoppingAddKind,
  scannerDropNotice,
  syncScannerQueue,
  undoKey,
  waitsForOwnWrites,
  type QueuedScannerIntent,
  type ScannerSender,
} from '../../src/lib/scanner/personal-queue';
import { cardListIntent, cardPantryIntent, libraryCorrectionIntent } from '../../src/lib/scanner/card-intents';
import { lateAddsToCategorize, lateAnswerNotice } from '../../src/lib/scanner/late-notices';
import { waitingScanNames } from '../../src/lib/scanner/waiting';
import {
  capturedProduct,
  cardProductFields,
  parseCardProductFields,
  restoredProductData,
} from '../../src/lib/barcode/library-writes';

// The scan card's intents in the personal offline queue (SH3-22, SH3-23): one immutable intent
// per card tap (Put in pantry, Add to list, a library correction), resent with the same opId,
// and the card fields a library product keeps across the Library page's delete and Undo.

const SAM = { uid: 'sam', householdId: 'h1' };
const T0 = new Date('2026-12-07T10:00:00.000Z');
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const lock = <R,>(work: () => Promise<R>) => withNamedLock('test-card-intents', work, null);
const EAN = '4006381333931';

const remember = { brand: 'Horizon Organic', packageText: '1 gal', category: 'Dairy', location: 'Fridge' as const, imageUrl: '' };

describe('card intents: the payload of one tap', () => {
  test('Put in pantry keeps the shelf, expiry, count and ONE package size apart, and "Remember" inside the same intent', () => {
    const intent = cardPantryIntent({
      barcode: EAN, name: 'Whole Milk', location: 'Fridge', expiryDate: '2026-12-14', packages: 1,
      packageSize: { amount: 128, unit: 'fl oz' }, remember,
    });
    assert.deepEqual(intent, {
      barcode: EAN, name: 'Whole Milk', location: 'Fridge', expiryDate: '2026-12-14', packages: 1,
      packageSize: { amount: 128, unit: 'fl oz' }, remember,
    });
    // Remember off: no library field at all; nothing invented (no expiry, size or shelf).
    assert.deepEqual(cardPantryIntent({ barcode: EAN, name: 'Beans', remember: null }), { barcode: EAN, name: 'Beans' });
    // Two six-packs of cans: 12 packages of 330 ml (the count), never a size of 3960 ml.
    assert.deepEqual(cardPantryIntent({ barcode: EAN, name: 'Cola', packages: 12, packageSize: { amount: 330, unit: 'ml' } }),
      { barcode: EAN, name: 'Cola', packages: 12, packageSize: { amount: 330, unit: 'ml' } });
  });

  test('the intent is a copy: editing the card afterwards never changes what was queued', () => {
    const card = { barcode: EAN, name: 'Cola', packageSize: { amount: 330, unit: 'ml' }, remember: { allergens: ['milk'] } };
    const intent = cardPantryIntent(card);
    card.packageSize.amount = 500;
    card.remember.allergens.push('soy');
    assert.deepEqual(intent.packageSize, { amount: 330, unit: 'ml' });
    assert.deepEqual((intent.remember as { allergens: string[] }).allergens, ['milk']);
  });

  test('Add to list is one entry with its quantity and package size, the aisle as the chosen category, the barcode and "Remember"', () => {
    assert.deepEqual(cardListIntent({
      listId: 'groceries', name: 'Cola', quantity: 2, size: 330, sizeUnit: 'ml', barcode: EAN, aisle: 'Drinks', remember: { category: 'Drinks' },
    }), {
      listId: 'groceries', entries: [{ name: 'Cola', quantity: 2, size: 330, sizeUnit: 'ml' }], barcode: EAN, selectedCategory: 'Drinks', remember: { category: 'Drinks' },
    });
    assert.deepEqual(cardListIntent({ listId: 'groceries', name: 'Milk', quantity: 1, mergeInto: 'milk-1' }),
      { listId: 'groceries', entries: [{ name: 'Milk', quantity: 1, mergeInto: 'milk-1' }] });
  });

  test('a library correction keeps null (clear a field) and drops what was not given', () => {
    assert.deepEqual(libraryCorrectionIntent({ barcode: EAN, name: 'Milk', brand: null, location: 'Fridge' }), { barcode: EAN, name: 'Milk', brand: null, location: 'Fridge' });
  });
});

describe('card intents in the personal queue', () => {
  test('each card kind is its own queued intent, frozen, with its server operation\'s Undo', () => {
    const put = createScannerIntent({ opId: uuid(1), kind: 'action', capability: 'card.pantry', ...SAM, intent: cardPantryIntent({ barcode: EAN, name: 'Milk', remember }) }, T0);
    assert.equal(Object.isFrozen(put.intent), true);
    assert.equal(Object.isFrozen(put.intent.remember), true);
    assert.throws(() => { (put.intent.remember as Record<string, unknown>).brand = 'Other'; });
    assert.equal(SCANNER_UNDO_OF['card.pantry'], 'pantry.restock.undo');
    assert.equal(SCANNER_UNDO_OF['card.list'], 'shopping.add.undo');
    assert.equal(SCANNER_UNDO_OF['library.update'], undefined);
    const undo = createScannerIntent({ opId: uuid(1), kind: 'undo', capability: 'pantry.restock.undo', ...SAM }, T0);
    assert.equal(undo.opId, undoKey(uuid(1)));
    assert.equal(undo.serverOpId, put.serverOpId);
    for (const capability of ['card.pantry', 'card.list', 'library.update'] as const) {
      assert.equal(waitsForOwnWrites(capability), true, capability);
      assert.throws(() => createScannerIntent({ opId: uuid(2), kind: 'undo', capability, ...SAM }, T0), capability);
    }
    assert.equal(isShoppingAddKind('card.list'), true);
    assert.equal(isShoppingAddKind('card.pantry'), false);
  });

  test('one tap is one intent: a resend reuses its opId, so the action and the library save apply once', async () => {
    const store = memoryStore<QueuedScannerIntent>();
    const applied = new Map<string, number>();
    const sent: string[] = [];
    let drop = true;
    const send: ScannerSender = async (entry) => {
      sent.push(`${entry.capability}:${entry.serverOpId}`);
      const key = entry.serverOpId;
      if (!applied.has(key)) applied.set(key, (applied.get(key) ?? 0) + 1);
      if (drop) {
        drop = false;
        throw new Error('the answer never came');
      }
      return { ok: true, data: { status: 'restocked', created: true, library: { status: 'saved', productId: EAN } } };
    };
    await enqueueIntent(store, createScannerIntent({ opId: uuid(3), kind: 'action', capability: 'card.pantry', ...SAM, intent: cardPantryIntent({ barcode: EAN, name: 'Milk', remember }) }, T0), lock);
    // The same tap stored twice is refused (one intent per tap).
    await assert.rejects(enqueueIntent(store, createScannerIntent({ opId: uuid(3), kind: 'action', capability: 'card.pantry', ...SAM, intent: cardPantryIntent({ barcode: EAN, name: 'Milk' }) }, T0), lock));
    await syncScannerQueue({ store, send, session: SAM, now: () => T0.getTime() + 1000, lock });
    assert.equal((await store.all()).length, 1, 'kept for a resend');
    await syncScannerQueue({ store, send, session: SAM, now: () => T0.getTime() + 60_000, lock });
    assert.deepEqual(sent, [`card.pantry:${uuid(3)}`, `card.pantry:${uuid(3)}`]);
    assert.equal(applied.get(uuid(3)), 1);
    assert.equal((await store.all()).length, 0);
  });

  test('words: refusals, late answers, waiting additions and late categorisation know the card kinds', () => {
    const put = { capability: 'card.pantry' as const, intent: { barcode: EAN, name: 'Milk' } };
    assert.equal(lateAnswerNotice(put, { status: 'restocked', name: 'Milk' }), null);
    assert.equal(lateAnswerNotice(put, { status: 'needs_phone', name: 'Milk' }), 'Your Put in pantry of Milk was not applied: change that batch on the Pantry page.');
    const list = { capability: 'card.list' as const, intent: cardListIntent({ listId: 'groceries', name: 'Cola', quantity: 2 }) };
    assert.equal(lateAnswerNotice(list, { status: 'gone' }), 'Cola was not added: that list was removed before it synced.');
    assert.equal(lateAnswerNotice({ capability: 'library.update', intent: { barcode: EAN, name: 'Milk' } }, { status: 'gone' }),
      'Your correction was not saved: Milk was removed from the library before it synced.');
    const entry = createScannerIntent({ opId: uuid(4), kind: 'action', capability: 'card.list', ...SAM, intent: list.intent }, T0);
    assert.deepEqual(waitingScanNames([entry], 'groceries'), ['Cola ×2']);
    const late = lateAddsToCategorize(new Map([[entry.opId, {
      entry, outcome: 'delete', result: { ok: true, data: { status: 'added', listId: 'groceries', items: [{ itemId: 'cola-1', name: 'Cola', created: true, pendingCategory: true }] } },
    }]]), new Set());
    assert.deepEqual(late, [{ uid: 'sam', householdId: 'h1', listId: 'groceries', items: [{ itemId: 'cola-1', name: 'Cola' }] }]);
    assert.equal(scannerDropNotice([{ entry: createScannerIntent({ opId: uuid(5), kind: 'action', capability: 'card.pantry', ...SAM, intent: put.intent }, T0), code: 'forbidden' }]),
      "A Put in pantry from this device couldn't be saved: you no longer have shopping access in this household.");
  });
});

describe('the card fields on a library product', () => {
  test('parsed strictly: trimmed, bounded, a shelf of Pantry, Fridge or Freezer; empty is not given', () => {
    assert.deepEqual(parseCardProductFields({ brand: '  Horizon   Organic ', variant: '', packageText: '1 gal', category: 'Dairy', location: 'Fridge' }),
      { brand: 'Horizon Organic', packageText: '1 gal', category: 'Dairy', location: 'Fridge' });
    assert.deepEqual(parseCardProductFields({}), {});
    assert.equal(parseCardProductFields({ brand: 'x'.repeat(81) }), null);
    assert.equal(parseCardProductFields({ category: 'x'.repeat(101) }), null);
    assert.equal(parseCardProductFields({ location: 'Garage' }), null);
    assert.equal(parseCardProductFields({ variant: 7 }), null);
  });

  test('kept by the Library page\'s delete and Undo (captured, then restored as a create)', () => {
    const stored = { name: 'Whole Milk', imageUrl: '', createdAt: '2026-12-01T00:00:00.000Z', createdByUid: 'sam', brand: 'Horizon Organic', variant: '2%', packageText: '1 gal', category: 'Dairy', location: 'Fridge', other: 'x' };
    const captured = capturedProduct(EAN, stored)!;
    assert.deepEqual(cardProductFields(captured), { brand: 'Horizon Organic', variant: '2%', packageText: '1 gal', category: 'Dairy', location: 'Fridge' });
    const { data } = restoredProductData(captured, { householdId: 'h1', uid: 'alex', now: T0 });
    assert.deepEqual([data.brand, data.variant, data.packageText, data.category, data.location], ['Horizon Organic', '2%', '1 gal', 'Dairy', 'Fridge']);
    assert.equal('other' in data, false);
    // A stored value out of the rules' bounds is not carried into the create (it would be refused).
    assert.deepEqual(cardProductFields({ brand: 'x'.repeat(81), location: 'Garage' }), {});
  });
});
