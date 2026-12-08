import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildProductCard } from '../../src/lib/barcode/product-card';
import {
  cardCorrection,
  cardDraft,
  cardPackage,
  cardProblem,
  expiryChips,
  expiryDay,
  highlightedAction,
  isRealDay,
  LAST_SHELF_KEY,
  listInput,
  listMatch,
  oneMore,
  packageHint,
  packageTextOf,
  putInput,
  readLastShelf,
  rememberLastShelf,
  rememberOf,
  pendingSortItems,
  withLateSort,
  withAcceptedPhoto,
  withLaterRepeats,
  withQuantity,
  withShelf,
} from '../../src/lib/barcode/scan-card';
import { shoppingCandidates } from '../../src/lib/products/matching';

const AISLES = ['Produce', 'Dairy', 'Pantry', 'Frozen', 'Drinks', 'Snacks', 'Other'];

const milk = () => buildProductCard({
  barcode: '0008500002012',
  openFoodFacts: { productName: 'Horizon Organic Whole Milk, 1 gal', brands: 'Horizon Organic', rawQuantity: '1 gal', categories: ['en:dairies', 'en:milks'], allergens: ['milk'], nutriScore: 'b' },
  householdAisles: AISLES,
});
const cola = () => buildProductCard({
  barcode: '0008500002029',
  openFoodFacts: { productName: 'Cola 6 x 330 ml', rawQuantity: '6 x 330 ml', categories: ['en:beverages', 'en:sodas'] },
  householdAisles: AISLES,
});
const saved = () => buildProductCard({
  barcode: '0008500002036',
  library: { name: 'Our oats', packageText: '500 g', category: 'Pantry', location: 'Pantry' },
  householdAisles: AISLES,
});
const nobody = () => buildProductCard({ barcode: '0008500002043' });

const memoryStorage = () => {
  const map = new Map<string, string>();
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value) };
};

describe('scan card view-model (SH3-22, SH3-23, BL3-3)', () => {
  test('the scan mode highlights its button; Used up highlights none', () => {
    assert.equal(highlightedAction('restock'), 'pantry');
    assert.equal(highlightedAction('list'), 'list');
    assert.equal(highlightedAction('used'), null);
  });

  test('an Open Food Facts find is prefilled, remembered by default, without an expiry', () => {
    const draft = cardDraft(milk());
    assert.equal(draft.source, 'openfoodfacts');
    assert.equal(draft.name, 'Whole Milk');
    assert.equal(draft.shelf, 'Fridge');
    assert.equal(draft.aisle, 'Dairy');
    assert.equal(draft.packageText, '1 gal');
    assert.equal(draft.quantity, 1);
    assert.equal(draft.remember, true);
    assert.deepEqual(draft.expiry, { kind: 'none' });
  });

  test('a library product is not remembered again; a product nobody knows has an empty name and the last shelf', () => {
    assert.equal(cardDraft(saved()).remember, false);
    const unknown = cardDraft(nobody(), { lastShelf: 'Freezer' });
    assert.equal(unknown.source, 'unknown');
    assert.equal(unknown.name, '');
    assert.equal(unknown.shelf, 'Freezer');
    assert.equal(unknown.remember, true);
    assert.equal(unknown.aisle, null);
    assert.equal(unknown.packageText, '');
    assert.equal(cardDraft(nobody()).shelf, 'Pantry');
    assert.equal(cardDraft(nobody(), { lastShelf: 'Garage' as never }).shelf, 'Pantry');
    assert.equal(cardProblem(unknown), 'Give it a name first.');
    assert.equal(cardProblem({ ...unknown, name: '  Tortillas ' }), null);
  });

  test('a value the server would refuse is caught before the tap closes the card', () => {
    const tin = { ...cardDraft(nobody()), name: 'Tortillas' };
    // A picked use-by day that is not a real day: only Put in pantry keeps an expiry, and only off the Pantry.
    const fridge = { ...tin, shelf: 'Fridge' as const, expiry: { kind: 'date' as const, date: '2026-02-30' } };
    assert.match(cardProblem(fridge, 'pantry') ?? '', /real use-by date/);
    assert.equal(cardProblem(fridge, 'list'), null);
    assert.equal(cardProblem({ ...fridge, expiry: { kind: 'date', date: '2026-02-28' } }, 'pantry'), null);
    // More packages than one batch takes (containers per purchase × How many).
    const crates = { ...tin, packageText: '1000 x 330 ml', quantity: 11 };
    assert.match(cardProblem(crates, 'pantry') ?? '', /more than 10,000 packages/);
    assert.equal(cardProblem(crates, 'list'), null);
    assert.equal(cardProblem({ ...crates, quantity: 10 }, 'pantry'), null);
    // One container bigger than a row or batch keeps.
    assert.match(cardProblem({ ...tin, packageText: '200000 g' }, 'list') ?? '', /too big/);
    assert.equal(cardProblem({ ...tin, packageText: '100000 g' }, 'pantry'), null);
    // The name comes first.
    assert.equal(cardProblem({ ...crates, name: ' ' }, 'pantry'), 'Give it a name first.');
  });

  test('expiry chips only for the Fridge and Freezer; moving to the Pantry drops a chosen expiry', () => {
    assert.deepEqual(expiryChips('Pantry'), []);
    assert.deepEqual(expiryChips('Fridge').map((chip) => chip.label), ['+3 days', '+1 week', '+1 month', 'Choose date', 'No date']);
    assert.equal(expiryChips('Freezer').length, 5);
    const fridge = { ...cardDraft(milk()), expiry: { kind: 'days', days: 7 } as const };
    assert.deepEqual(withShelf(fridge, 'Freezer').expiry, { kind: 'days', days: 7 });
    assert.deepEqual(withShelf(fridge, 'Pantry').expiry, { kind: 'none' });
  });

  test('expiry days are counted from the household day; +1 month keeps to the month end', () => {
    assert.equal(expiryDay({ kind: 'days', days: 3 }, '2026-12-30'), '2027-01-02');
    assert.equal(expiryDay({ kind: 'days', days: 7 }, '2026-02-25'), '2026-03-04');
    assert.equal(expiryDay({ kind: 'month' }, '2026-01-31'), '2026-02-28');
    assert.equal(expiryDay({ kind: 'month' }, '2026-12-15'), '2027-01-15');
    assert.equal(expiryDay({ kind: 'date', date: '2026-12-24' }, '2026-12-07'), '2026-12-24');
    assert.equal(expiryDay({ kind: 'date', date: '2026-02-30' }, '2026-12-07'), null);
    assert.equal(expiryDay({ kind: 'none' }, '2026-12-07'), null);
    assert.equal(isRealDay('2028-02-29'), true);
    assert.equal(isRealDay('2027-02-29'), false);
  });

  test('Put in pantry: one gallon is one package of 128 fl oz; two six-packs are 12 cans of 330 ml', () => {
    const gallon = putInput({ ...cardDraft(milk()), expiry: { kind: 'days', days: 7 } }, '2026-12-07');
    assert.deepEqual(gallon, {
      barcode: '0008500002012',
      name: 'Whole Milk',
      location: 'Fridge',
      packages: 1,
      expiryDate: '2026-12-14',
      packageSize: { amount: 128, unit: 'fl oz' },
      remember: { location: 'Fridge', allergens: ['milk'], nutriScore: 'b', brand: 'Horizon Organic', packageText: '1 gal', category: 'Dairy' },
    });
    const twoPacks = putInput(withQuantity(cardDraft(cola()), 2), '2026-12-07');
    assert.equal(twoPacks.packages, 12);
    assert.deepEqual(twoPacks.packageSize, { amount: 330, unit: 'ml' });
    assert.equal(twoPacks.expiryDate, undefined);
  });

  test('Put in pantry: no expiry on the Pantry shelf even if one was chosen; no package is counted items', () => {
    const draft = { ...cardDraft(nobody()), name: 'Tortillas', expiry: { kind: 'days', days: 3 } as const };
    const input = putInput(withQuantity(draft, 3), '2026-12-07');
    assert.equal(input.location, 'Pantry');
    assert.equal(input.expiryDate, undefined);
    assert.equal(input.packages, 3);
    assert.equal(input.packageSize, undefined);
    assert.equal(input.unit, undefined);
    assert.deepEqual(input.remember, { location: 'Pantry' });
  });

  test('Remember off sends no library product; a library product never sends one', () => {
    assert.equal(rememberOf({ ...cardDraft(milk()), remember: false }), null);
    assert.equal(putInput({ ...cardDraft(milk()), remember: false }, '2026-12-07').remember, undefined);
    assert.equal(putInput(cardDraft(saved()), '2026-12-07').remember, undefined);
    assert.deepEqual(rememberOf(cardDraft(nobody()), { imageUrl: 'https://x/y.jpg', imagePath: 'households/h/barcode-library/p.jpg' }), {
      location: 'Pantry', imageUrl: 'https://x/y.jpg', imagePath: 'households/h/barcode-library/p.jpg',
    });
  });

  test('a deliberate second scan raises the quantity; the quantity stays 1..99', () => {
    const draft = cardDraft(milk());
    assert.equal(oneMore(draft).quantity, 2);
    assert.equal(withQuantity(draft, 0).quantity, 1);
    assert.equal(withQuantity(draft, 500).quantity, 99);
    assert.equal(withQuantity(draft, Number.NaN).quantity, 1);
  });

  test('the package hint says what one purchase holds', () => {
    assert.equal(packageHint(cardDraft(milk())), 'One container of 128 fl oz');
    assert.equal(packageHint(cardDraft(cola())), '6 containers of 330 ml');
    assert.equal(packageHint({ ...cardDraft(nobody()), packageText: '6 cans' }), '6 cans');
    assert.equal(packageHint({ ...cardDraft(nobody()), packageText: '1 bushel' }), 'Kept as written (not understood): the pantry counts items.');
    assert.equal(packageHint(cardDraft(nobody())), null);
  });

  test('Add to list: quantity is purchases, the package as the card has it (a multipack keeps its containers), with the barcode and aisle', () => {
    const none = { kind: 'none' } as const;
    assert.deepEqual(listInput(withQuantity(cardDraft(milk()), 2), 'list-1', none), {
      listId: 'list-1', name: 'Whole Milk', quantity: 2, barcode: '0008500002012', size: 128, sizeUnit: 'fl oz', aisle: 'Dairy',
      remember: { location: 'Fridge', allergens: ['milk'], nutriScore: 'b', brand: 'Horizon Organic', packageText: '1 gal', category: 'Dairy' },
    });
    const pack = listInput(cardDraft(cola()), 'list-1', none);
    assert.equal(pack.quantity, 1);
    assert.deepEqual([pack.size, pack.sizeUnit, pack.packCount], [330, 'ml', 6]);
  });

  test('the matcher: the same barcode is one more of it; a similar name is asked, never merged blindly', () => {
    const items = shoppingCandidates([
      { id: 'a', name: 'Milk', status: 'needed', quantity: 1 },
      { id: 'b', name: 'Cola', status: 'needed', quantity: 1, barcode: '0008500002029' },
      { id: 'c', name: 'Whole milk', status: 'purchased', quantity: 1 },
    ], 'list-1');
    const sameCode = listMatch(cardDraft(cola()), items);
    assert.equal(sameCode.kind, 'same');
    assert.equal(sameCode.kind === 'same' && sameCode.line, 'Cola is already on the list · +1');
    assert.equal(listInput(cardDraft(cola()), 'list-1', sameCode).mergeInto, 'b');
    assert.equal(listInput(cardDraft(cola()), 'list-1', sameCode, 'new').forceNew, true);

    const similar = listMatch(cardDraft(milk()), items);
    assert.equal(similar.kind, 'ask');
    assert.equal(similar.kind === 'ask' && similar.line, 'Milk is already on the list · +1');
    // Unanswered, a similar match is a new item; "+1" merges into it.
    assert.equal(listInput(cardDraft(milk()), 'list-1', similar).forceNew, true);
    assert.equal(listInput(cardDraft(milk()), 'list-1', similar).mergeInto, undefined);
    assert.equal(listInput(cardDraft(milk()), 'list-1', similar, 'merge').mergeInto, 'a');
    assert.equal(listMatch({ ...cardDraft(nobody()), name: 'Tortillas' }, items).kind, 'none');
  });

  test('a library product edited on the card is a correction; unchanged is none', () => {
    const draft = cardDraft(saved());
    assert.equal(cardCorrection(draft), null);
    assert.deepEqual(cardCorrection({ ...withShelf(draft, 'Fridge'), name: 'Rolled oats', aisle: null, packageText: '1 kg' }), {
      barcode: '0008500002036', name: 'Rolled oats', location: 'Fridge', category: null, packageText: '1 kg',
    });
    assert.equal(cardCorrection(cardDraft(milk())), null);
    assert.equal(cardCorrection({ ...draft, name: '   ' }), null);
    // A product saved before the card had a shelf: the shelf shown (the last one used) is not an edit.
    const older = cardDraft(buildProductCard({ barcode: '0008500002043', library: { name: 'Beans' } }), { lastShelf: 'Freezer' });
    assert.equal(older.shelf, 'Freezer');
    assert.equal(cardCorrection(older), null);
    assert.deepEqual(cardCorrection(withShelf(older, 'Pantry')), { barcode: '0008500002043', location: 'Pantry' });
  });

  test('the last shelf is remembered on this device; blocked storage never throws', () => {
    const storage = memoryStorage();
    assert.equal(readLastShelf(storage), null);
    rememberLastShelf(storage, 'Freezer');
    assert.equal(storage.getItem(LAST_SHELF_KEY), 'Freezer');
    assert.equal(readLastShelf(storage), 'Freezer');
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    assert.equal(readLastShelf(blocked), null);
    assert.doesNotThrow(() => rememberLastShelf(blocked, 'Pantry'));
    assert.equal(readLastShelf(null), null);
  });
});

describe('a parsed package without its words, and a legacy saved name (SH3-22)', () => {
  test('Open Food Facts\' quantity and unit with no text keep the package, as text that reads back the same', () => {
    const rice = buildProductCard({ barcode: '0008500002050', openFoodFacts: { productName: 'Rice', quantity: 2, unit: 'lbs' } });
    assert.equal(rice.packageText, null);
    const draft = cardDraft(rice);
    assert.equal(draft.packageText, '2 lbs');
    assert.deepEqual(putInput(draft, '2026-12-07'), { barcode: '0008500002050', name: 'Rice', location: 'Pantry', packages: 1, packageSize: { amount: 2, unit: 'lbs' }, remember: { location: 'Pantry', packageText: '2 lbs' } });
    assert.equal(listInput(draft, 'list-1', { kind: 'none' }).size, 2);
    assert.equal(listInput(draft, 'list-1', { kind: 'none' }).sizeUnit, 'lbs');
    for (const unit of ['g', 'kg', 'oz', 'lbs', 'ml', 'L', 'fl oz'] as const) {
      const prefill = buildProductCard({ barcode: '1', openFoodFacts: { productName: 'X', quantity: 1.5, unit } });
      assert.deepEqual(cardPackage({ ...cardDraft(prefill) }), prefill.package, unit);
    }
    assert.equal(packageTextOf({ package: null, packageText: null }), '');
    assert.equal(packageTextOf({ package: null, packageText: '6 x 330 ml' }), '6 x 330 ml');
  });

  test('a saved name longer than the card sends is not "corrected" by a tap that left it alone', () => {
    const long = 'Long '.repeat(30).trim();
    assert.ok(long.length > 120);
    const draft = cardDraft(buildProductCard({ barcode: '0008500002067', library: { name: long, location: 'Pantry' } }));
    assert.equal(cardCorrection(draft), null);
    assert.equal(cardCorrection({ ...draft, name: `  ${long}  ` }), null);
    assert.deepEqual(cardCorrection({ ...draft, name: 'Short' }), { barcode: '0008500002067', name: 'Short' });
    // A doubled space is not an edit either.
    const spaced = cardDraft(buildProductCard({ barcode: '0008500002074', library: { name: 'Our oats', location: 'Pantry' } }));
    assert.equal(cardCorrection({ ...spaced, name: 'Our  oats' }), null);
  });
});

describe('withAcceptedPhoto (EH-23)', () => {
  test('drops a photo the server would refuse and keeps an Open Food Facts one', () => {
    const base = { listId: 'l1', name: 'Tin', quantity: 1, barcode: '0008500002036' };
    assert.deepEqual(withAcceptedPhoto({ ...base, imageUrl: 'https://example.com/old.jpg' }, 'h1'), base);
    const off = { ...base, imageUrl: 'https://images.openfoodfacts.org/images/products/1.jpg' };
    assert.deepEqual(withAcceptedPhoto(off, 'h1'), off);
    assert.deepEqual(withAcceptedPhoto(base, 'h1'), base);
  });
});

describe('a multipack and the late AI sort on the list (SH3-22)', () => {
  test('the matcher compares what one purchase holds in total; the item keeps the containers', () => {
    const draft = { ...cardDraft(cola()), barcode: '' };
    const same = shoppingCandidates([{ id: 'c', name: draft.name, status: 'needed', quantity: 1, size: 330, sizeUnit: 'ml', packCount: 6 }], 'list-1');
    assert.equal(listMatch(draft, same).kind, 'same');
    const other = shoppingCandidates([{ id: 'c', name: draft.name, status: 'needed', quantity: 1, size: 330, sizeUnit: 'ml' }], 'list-1');
    assert.notEqual(listMatch(draft, other).kind, 'same');
  });

  test('no aisle online asks for the AI sort; an aisle, or offline, keeps it deterministic', () => {
    const base = { listId: 'l1', name: 'Tin', quantity: 1 };
    assert.equal(withLateSort(base, true).categorize, 'later');
    assert.equal(withLateSort(base, false).categorize, undefined);
    assert.equal(withLateSort({ ...base, aisle: 'Pantry' }, true).categorize, undefined);
  });

  test('only new items the server left pending are sorted', () => {
    assert.deepEqual(pendingSortItems({ status: 'added', items: [
      { itemId: 'a', name: 'Tin', created: true, pendingCategory: true },
      { itemId: 'b', name: 'Milk', created: true },
      { itemId: 'c', name: 'Cola', created: false, pendingCategory: true },
    ] }), [{ itemId: 'a', name: 'Tin' }]);
    assert.deepEqual(pendingSortItems(null), []);
  });
});

describe('repeats that come while an action gets ready (SH3-22)', () => {
  test('are part of what the action sends, within the card\'s bounds', () => {
    const draft = cardDraft(buildProductCard({ barcode: '0000000000001', library: null, openFoodFacts: null, householdAisles: [] }), {});
    assert.equal(withLaterRepeats(draft, 0), draft);
    assert.equal(withLaterRepeats(draft, 2).quantity, draft.quantity + 2);
    assert.equal(withLaterRepeats({ ...draft, quantity: 98 }, 5).quantity, 99);
  });
});

describe('a package no structured value can hold is kept as written, marked unresolved (SH3-22, owner decision)', () => {
  const none = { kind: 'none' } as const;
  const today = '2026-12-07';
  const withPackage = (packageText: string, quantity = 1) => withQuantity({ ...cardDraft(nobody()), name: 'Party cups', packageText }, quantity);

  test('a bulk pack of 100 with a size keeps its containers on the list and in the pantry', () => {
    const draft = withPackage('100 x 8 fl oz', 2);
    const list = listInput(draft, 'list-1', none);
    assert.deepEqual([list.quantity, list.size, list.sizeUnit, list.packCount, list.packageText, list.packageUnresolved], [2, 8, 'fl oz', 100, undefined, undefined]);
    const put = putInput(draft, today);
    assert.equal(put.packages, 200);
    assert.deepEqual(put.packageSize, { amount: 8, unit: 'fl oz' });
    assert.equal(put.packageText, undefined);
  });

  test('"100 cups" (not understood) goes to the list and the pantry as written; the quantity stays the purchases', () => {
    const draft = withPackage('100 cups', 2);
    const list = listInput(draft, 'list-1', none);
    assert.deepEqual([list.quantity, list.size, list.packCount, list.packageText, list.packageUnresolved], [2, undefined, undefined, '100 cups', true]);
    const put = putInput(draft, today);
    assert.deepEqual([put.packages, put.packageSize, put.unit, put.packageText, put.packageUnresolved], [2, undefined, undefined, '100 cups', true]);
    assert.equal(rememberOf(draft)?.packageText, '100 cups');
  });

  test('"Pack of 500" (a count without a size): the list keeps the text; the pantry counts 500 items per purchase', () => {
    const draft = withPackage('Pack of 500');
    const list = listInput(draft, 'list-1', none);
    assert.deepEqual([list.quantity, list.size, list.packageText, list.packageUnresolved], [1, undefined, 'Pack of 500', true]);
    const put = putInput(draft, today);
    assert.deepEqual([put.packages, put.packageText], [500, undefined]);
  });

  test('a pack beyond what the parser reads, and odd text, are kept as written; empty text sends nothing', () => {
    for (const text of ['Pack of 5000', '1 bushel', 'approx. a lot', '24 ct (2 x 12)']) {
      const draft = withPackage(text);
      const list = listInput(draft, 'list-1', none);
      assert.deepEqual([list.size, list.packCount, list.packageText, list.packageUnresolved, list.quantity], [undefined, undefined, text, true, 1], text);
    }
    const huge = putInput(withPackage('Pack of 5000'), today);
    assert.deepEqual([huge.packages, huge.packageText, huge.packageUnresolved], [1, 'Pack of 5000', true]);
    const long = listInput(withPackage('x'.repeat(100)), 'list-1', none);
    assert.equal(long.packageText?.length, 80);
    const empty = listInput(withPackage('  '), 'list-1', none);
    assert.deepEqual([empty.packageText, empty.packageUnresolved], [undefined, undefined]);
    assert.equal(putInput(withPackage(''), today).packageText, undefined);
  });

  test('the queued intents carry the text and the marker', async () => {
    const { cardListIntent, cardPantryIntent } = await import('../../src/lib/scanner/card-intents');
    const draft = withPackage('100 cups');
    assert.deepEqual((cardListIntent(listInput(draft, 'list-1', none)).entries as unknown[])[0], { name: 'Party cups', quantity: 1, packageText: '100 cups', packageUnresolved: true });
    const pantry = cardPantryIntent(putInput(draft, today));
    assert.deepEqual([pantry.packageText, pantry.packageUnresolved, pantry.packages], ['100 cups', true, 1]);
  });
});
