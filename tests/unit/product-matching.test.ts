import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { itemNameKey, productName, readSize, singularWord, sizesCompatible, strictKey } from '../../src/lib/products/normalise';
import {
  autoMergeTarget, libraryCandidates, matchProducts, pantryCandidates, shoppingCandidates, type ProductCandidate,
} from '../../src/lib/products/matching';
import {
  choiceQuestion, choicesToAsk, firstSuggestion, sameDraft, forList, mergePreview, neededSuggestion, pantryLine, requestedLine, typingLine,
} from '../../src/lib/products/suggestion';
import { findMergeTarget, mergeTargetFor } from '../../src/lib/shopping/items';
import { aliasKeyOf, aliasToRemember, aliasesFromDocs, aliasesToPrune, createForgottenAliases, MAX_HOUSEHOLD_ALIASES, readStoredAlias, timeMillis } from '../../src/lib/products/aliases';
import { cardDraft, listMatch } from '../../src/lib/barcode/scan-card';
import { buildProductCard } from '../../src/lib/barcode/product-card';
import { answerWithin, createUnresolvedOps, RESEND_DELAYS_MS, sendUntilAnswered, unresolvedMergeKey, UnresolvedSendError } from '../../src/lib/shopping/resend';
import { readPantryBatch } from '../../src/lib/shopping/pantry-batches';

const needed = (id: string, name: string, extra: Partial<ProductCandidate> = {}): ProductCandidate => ({ id, name, source: 'shopping', status: 'needed', ...extra });
const kinds = (name: string, candidates: ProductCandidate[]) => matchProducts({ name }, candidates).map((match) => [match.candidate.id, match.kind, match.auto]);

describe('product names (SH3-4)', () => {
  test('the stored key is unchanged: case and whitespace only', () => {
    assert.equal(itemNameKey('  Oat  Milk '), 'oat milk');
    assert.equal(itemNameKey('Eggs'), 'eggs', 'no plural folding in the stored nameKey');
  });

  test('folds case, accents, punctuation and plurals, keeps qualifiers', () => {
    assert.equal(productName('Eggs').key, 'egg');
    assert.equal(productName('  EGG. ').key, 'egg');
    assert.equal(productName('Tomatoes').key, 'tomato');
    assert.equal(productName('Berries').key, productName('berry').key);
    assert.equal(strictKey('Cookies'), strictKey('Cookie'));
    assert.equal(strictKey('Pies'), strictKey('pie'));
    assert.equal(strictKey('Shoes'), strictKey('shoe'));
    assert.equal(strictKey('Candies'), strictKey('candy'));
    assert.equal(strictKey('Brownies'), strictKey('brownie'));
    assert.equal(strictKey('Potatoes'), strictKey('potato'));
    assert.notEqual(strictKey('Day'), strictKey('Die'), 'a vowel before y is not changed');
    assert.equal(productName('Peaches').key, 'peach');
    assert.equal(productName('Loaves').key, 'loaf');
    assert.equal(productName('Hummus').key, 'hummus', 'a final -us is not a plural');
    assert.equal(productName('Swiss cheese').key, 'swiss cheese');
    assert.equal(productName('Crème fraîche').key, 'creme fraiche');
    assert.equal(productName('Whole milk').key, 'whole milk');
    assert.equal(productName('Lactose-free milk').key, productName('lactose free milk').key);
    assert.equal(productName('Lactose-free milk').key, 'lactose-free milk');
    assert.equal(productName('Low fat yogurt').key, 'low-fat yogurt');
    assert.equal(productName('Half & half').key, 'half-and-half');
    assert.equal(productName('2% milk').key, '2% milk');
    assert.equal(productName('™Brand® cola').key, 'brand cola');
  });

  test('sizes and packaging words leave the key and become the size', () => {
    const gallon = productName('Whole milk, 1 gallon');
    assert.equal(gallon.key, 'whole milk');
    assert.equal(gallon.size?.label, '1 gallon');
    assert.equal(gallon.size?.dimension, 'volume');
    const dozen = productName('Large eggs (dozen)');
    assert.equal(dozen.key, 'large egg');
    assert.deepEqual([dozen.size?.amount, dozen.size?.unit, dozen.size?.label], [12, 'items', 'dozen']);
    assert.equal(productName('Milk 1.5L').size?.amount, 1500);
    assert.equal(productName('2 kg bag of rice').key, 'rice');
    assert.equal(productName('2 kg bag of rice').size?.amount, 2000);
    assert.equal(productName('6 x 330 ml cans of cola').key, 'cola', 'a multipack count goes with its size');
    assert.equal(productName('Trash can').key, 'trash can', 'a packaging word that is the product stays');
    assert.equal(productName('Bread box').key, 'bread box');
    assert.equal(productName('SPF 30 sunscreen').key, 'spf 30 sunscreen', 'other numbers stay');
    assert.equal(strictKey('Large eggs (dozen)'), 'large egg dozen', 'the strict key keeps sizes and numbers');
    assert.equal(strictKey('Whole-Milk.'), 'whole milk');
    assert.equal(productName('1 gallon').key, '', 'nothing but a size');
  });

  test('singular words', () => {
    assert.equal(singularWord('glasses'), 'glass');
    assert.equal(singularWord('boxes'), 'box');
    assert.equal(singularWord('gas'), 'gas');
    assert.equal(singularWord('chips'), 'chip');
  });

  test('units: compatible within a dimension and amount, never across', () => {
    const gallon = readSize(1, 'gallon');
    assert.ok(sizesCompatible(gallon, readSize(128, 'fl oz')), '1 gallon is 128 fl oz');
    assert.ok(!sizesCompatible(gallon, readSize(1, 'half gallon')));
    assert.ok(!sizesCompatible(readSize(500, 'g'), readSize(500, 'ml')), 'weight is not volume');
    assert.ok(sizesCompatible(readSize(1, 'kg'), readSize(1000, 'g')));
    assert.ok(sizesCompatible(readSize(16, 'oz'), readSize(1, 'lb')));
    assert.ok(!sizesCompatible(readSize(6, 'cans'), readSize(6, 'bottles')), 'package kinds differ');
    assert.ok(sizesCompatible(readSize(12, 'items'), readSize(1, 'dozen')));
    assert.ok(sizesCompatible(null, gallon), 'an unknown size never conflicts');
    assert.equal(readSize(0, 'g'), null);
    assert.equal(readSize(2, 'furlongs'), null);
  });
});

describe('matching hierarchy (SH3-4)', () => {
  const list = [
    needed('wm', 'Whole milk', { quantity: 1, size: 1, unit: 'gallon' }),
    needed('le', 'Large eggs (dozen)', { quantity: 1 }),
    needed('am', 'Almond milk'),
  ];

  test('the original finding: "milk" and "eggs" point at Whole milk and Large eggs, never merged', () => {
    assert.deepEqual(kinds('milk', list), [['wm', 'similar', false]], 'almond milk is a different product');
    assert.deepEqual(kinds('Eggs', list), [['le', 'similar', false]]);
    const items = list.map((candidate) => ({ ...candidate, status: 'needed' as const }));
    assert.equal(findMergeTarget(items, 'milk'), undefined);
    assert.equal(findMergeTarget(items, 'eggs'), undefined);
  });

  test('milk variants are not interchangeable', () => {
    const variants = ['Whole milk', 'Skim milk', 'Chocolate milk', 'Almond milk', 'Lactose-free milk', '2% milk', 'Oat milk'];
    const candidates = variants.map((name, index) => needed(String(index), name));
    for (const [index, name] of variants.entries()) {
      const matches = matchProducts({ name }, candidates);
      assert.deepEqual(matches.map((match) => match.candidate.id), [String(index)], `${name} matches only itself`);
      assert.equal(matches[0].kind, 'exact');
      assert.equal(matches[0].auto, true);
    }
    assert.deepEqual(kinds('whole milk', [needed('m', 'Milk')]), [['m', 'similar', false]], 'specific typed, generic listed: offered');
    assert.deepEqual(kinds('almond milk', [needed('m', 'Milk')]), [], 'a different product is never offered');
    assert.deepEqual(kinds('chocolate milk', [needed('w', 'Whole milk')]), [], 'two variants of milk');
    assert.deepEqual(kinds('lactose free milk', [needed('w', 'Whole milk')]), []);
  });

  test('token traps: egg/eggplant, butter/peanut butter, milk/coconut milk, milk/milk chocolate, cream/ice cream', () => {
    assert.deepEqual(kinds('egg', [needed('e', 'Eggplant')]), []);
    assert.deepEqual(kinds('butter', [needed('p', 'Peanut butter')]), []);
    assert.deepEqual(kinds('milk', [needed('c', 'Coconut milk')]), []);
    assert.deepEqual(kinds('milk', [needed('c', 'Milk chocolate')]), []);
    assert.deepEqual(kinds('chocolate', [needed('c', 'Milk chocolate')]), []);
    assert.deepEqual(kinds('cream', [needed('i', 'Ice cream')]), []);
    assert.deepEqual(kinds('spinach', [needed('b', 'Baby spinach')]), [], 'a qualifier ending in y is still recognised');
    assert.deepEqual(kinds('peanut butter', [needed('p', 'Crunchy peanut butter')]), [['p', 'similar', false]]);
    assert.deepEqual(kinds('tomatoes', [needed('t', 'Cherry tomatoes')]), [['t', 'similar', false]]);
  });

  test('exact: plurals, punctuation and case are the same product and merge on their own', () => {
    assert.deepEqual(kinds('egg', [needed('e', 'Eggs')]), [['e', 'exact', true]]);
    assert.deepEqual(kinds('whole-milk', [needed('w', 'Whole milk')]), [['w', 'exact', true]]);
    assert.deepEqual(kinds('Whole Milk.', [needed('w', 'Whole milk')]), [['w', 'exact', true]]);
  });

  test('units: an exact name with a different size is kept apart until clarified', () => {
    assert.deepEqual(kinds('Whole milk half gallon', [list[0]]), [['wm', 'exact', false]]);
    assert.deepEqual(kinds('Whole milk 128 fl oz', [list[0]]), [['wm', 'exact', false]], 'the same size written another way is still asked about');
    const sameSize = matchProducts({ name: 'Whole milk 128 fl oz' }, [list[0]]);
    assert.equal(sameSize[0].sizesAgree, true);
    assert.deepEqual(kinds('Whole milk', [list[0]]), [['wm', 'exact', true]], 'no size typed: compatible');
    const scanned = matchProducts({ name: 'Pasta', size: 500, unit: 'g' }, [needed('p', 'Pasta', { size: 1, unit: 'kg' })]);
    assert.deepEqual([scanned[0].kind, scanned[0].auto, scanned[0].sizesAgree], ['exact', false, false]);
  });

  test('barcode: UPC-A and EAN-13 forms are one product, ranked first', () => {
    const candidates = [needed('n', 'Cereal'), needed('b', 'Oat crunch', { barcode: '0012345678905' })];
    const matches = matchProducts({ name: 'Cereal', barcode: '012345678905' }, candidates);
    assert.deepEqual(matches.map((match) => [match.candidate.id, match.kind, match.auto]), [['b', 'barcode', true], ['n', 'exact', true]]);
    const upcE = matchProducts({ name: 'x', barcode: '04252614' }, [needed('e', 'Soda', { barcode: '042100005264' })]);
    assert.equal(upcE[0]?.kind, 'barcode', 'UPC-E and its UPC-A');
    const sizes = matchProducts({ name: 'x', barcode: '012345678905', size: 1, unit: 'L' }, [needed('b', 'Juice', { barcode: '0012345678905', size: 2, unit: 'L' })]);
    assert.deepEqual([sizes[0].kind, sizes[0].auto], ['barcode', false], 'same barcode, different size: asks');
  });

  test('two different barcodes are two products, even with the same name', () => {
    const matches = matchProducts({ name: 'Whole milk', barcode: '012345678905' }, [needed('a', 'Whole milk', { barcode: '0036000291452' })]);
    assert.deepEqual(matches.map((match) => [match.kind, match.auto]), [['exact', false]]);
  });

  test('aliases are suggested, never merged on their own', () => {
    const aliases = [{ alias: 'OJ', name: 'Orange juice' }];
    const matches = matchProducts({ name: 'oj' }, [needed('o', 'Orange juice'), needed('m', 'Milk')], { aliases });
    assert.deepEqual(matches.map((match) => [match.candidate.id, match.kind, match.auto]), [['o', 'alias', false]]);
    assert.deepEqual(matchProducts({ name: 'oj' }, [needed('o', 'Orange juice')]), [], 'no alias, no match');
  });

  test('ranking: kind first, then needed, bought, pantry, library, then input order', () => {
    const candidates: ProductCandidate[] = [
      { id: 'lib', name: 'Whole milk', source: 'library', barcode: '0012345678905' },
      { id: 'pan', name: 'Whole milk', source: 'pantry', quantity: 2 },
      { id: 'buy', name: 'Whole milk', source: 'shopping', status: 'purchased' },
      needed('sim', 'Organic whole milk'),
      needed('need', 'Whole milk'),
    ];
    assert.deepEqual(matchProducts({ name: 'whole milk' }, candidates).map((match) => match.candidate.id), ['need', 'buy', 'pan', 'lib', 'sim']);
  });

  test('two needed variants of one generic name: the first in list order is offered (one suggestion per entry)', () => {
    const both = [needed('w', 'Whole milk'), needed('s', 'Skim milk')];
    assert.deepEqual(kinds('milk', both), [['w', 'similar', false], ['s', 'similar', false]]);
    assert.equal(neededSuggestion({ name: 'milk' }, both)?.match.candidate.id, 'w');
  });

  test('an empty name matches nothing', () => {
    assert.deepEqual(matchProducts({ name: '   ' }, [needed('a', 'Milk')]), []);
  });
});

describe('the shopping merge uses the service (SH3-4)', () => {
  const items = [
    { id: 'a', name: 'Milk', status: 'purchased' as const },
    { id: 'b', name: 'milk', status: 'needed' as const },
    { id: 'c', name: 'Whole milk', status: 'needed' as const },
    { id: 'd', name: 'Eggs', status: 'needed' as const },
  ];

  test('exact stored-key matches behave as before', () => {
    assert.equal(findMergeTarget(items, 'MILK')?.id, 'b');
    assert.equal(findMergeTarget(items, ' milk ')?.id, 'b');
    assert.equal(findMergeTarget([items[0]], 'milk'), undefined, 'purchased items belong to the trip');
    assert.equal(findMergeTarget(items, ''), undefined);
    assert.equal(autoMergeTarget(items, 'milk')?.id, 'b');
  });

  test('a plural or punctuated spelling of the same product merges too; a similar name never does', () => {
    assert.equal(findMergeTarget(items, 'egg')?.id, 'd');
    assert.equal(findMergeTarget(items, 'Eggs.')?.id, 'd');
    assert.equal(findMergeTarget([items[2]], 'milk'), undefined);
    assert.equal(findMergeTarget([{ id: 'x', name: 'Milk 1 gallon', status: 'needed' }], 'Milk 2 gallons'), undefined, 'sizes differ');
    assert.equal(findMergeTarget([{ id: 'x', name: 'Milk 1 gallon', status: 'needed' }], 'Milk'), undefined, 'a size in one name only: asked, never merged on its own');
  });

  test('names that differ in a number, a size or a packaging word are never merged on their own', () => {
    const one = (name: string) => [{ id: 'x', name, status: 'needed' as const }];
    assert.equal(findMergeTarget(one('Size 4 diapers'), 'Size 5 diapers'), undefined);
    assert.equal(findMergeTarget(one('Trash bags'), 'Trash can'), undefined);
    assert.equal(findMergeTarget(one('Bread'), 'Bread box'), undefined);
    assert.equal(findMergeTarget(one('SPF 50 sunscreen'), 'SPF 30 sunscreen'), undefined);
    assert.equal(findMergeTarget(one('Rice'), 'Bag of rice'), undefined, 'the same product, but only asked about');
    assert.deepEqual(kinds('Bag of rice', [needed('r', 'Rice')]), [['r', 'exact', false]]);
    assert.deepEqual(kinds('Size 5 diapers', [needed('d', 'Size 4 diapers')]), []);
    assert.deepEqual(kinds('Trash can', [needed('t', 'Trash bags')]), []);
  });

  test('an explicit answer wins: a chosen item, or null for a new item', () => {
    assert.equal(mergeTargetFor(items, { name: 'milk', mergeTargetId: 'c' })?.id, 'c');
    assert.equal(mergeTargetFor(items, { name: 'milk', mergeTargetId: null }), undefined);
    assert.equal(mergeTargetFor(items, { name: 'milk', mergeTargetId: 'a' }), undefined, 'a bought item is never raised');
    assert.equal(mergeTargetFor(items, { name: 'milk', mergeTargetId: 'gone' }), undefined, 'a deleted item: a new one is added');
    assert.equal(mergeTargetFor(items, { name: 'milk' })?.id, 'b');
  });

  test('the save path reads the answer; the server merge keeps the same helper', () => {
    const root = join(__dirname, '..', '..');
    const add = readFileSync(join(root, 'src', 'lib', 'shopping', 'add-items.ts'), 'utf8');
    assert.match(add, /mergeTargetFor\(knownItems, entry\)/);
    const items = readFileSync(join(root, 'src', 'lib', 'shopping', 'items.ts'), 'utf8');
    assert.match(items, /return autoMergeTarget\(items, name\)/);
    for (const file of ['normalise.ts', 'matching.ts', 'suggestion.ts']) {
      const source = readFileSync(join(root, 'src', 'lib', 'products', file), 'utf8');
      assert.doesNotMatch(source, /from ['"](?:firebase|@\/lib\/firebase|@\/ai|@\/lib\/shopping)/, `${file} stays pure`);
    }
  });
});

describe('a question belongs to the draft it was asked about (SH3-4)', () => {
  test('any edit to the name, quantity or category makes the answer stale', () => {
    const asked = { name: 'Milk', quantity: 1, category: '' };
    assert.equal(sameDraft(asked, { name: ' milk ', quantity: '1', category: '' }), true, 'spacing, case and a string quantity are the same draft');
    assert.equal(sameDraft(asked, { name: 'Milk', quantity: 3, category: '' }), false, 'quantity 1 -> 3');
    assert.equal(sameDraft(asked, { name: 'Milk', quantity: 1, category: 'Dairy' }), false, 'category chosen');
    assert.equal(sameDraft(asked, { name: 'Oat milk', quantity: 1, category: '' }), false, 'renamed');
    assert.equal(sameDraft({ name: 'Milk', quantity: 1 }, { name: 'Milk', quantity: 1, category: undefined }), true);
  });

  test('Add Item answers only the current, unchanged draft; never the values captured when asking', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'src', 'components', 'shopping-list-client.tsx'), 'utf8');
    assert.match(source, /onIncrease=\{\(\) => answerDialogChoice\(/);
    assert.match(source, /onAddNew=\{\(\) => answerDialogChoice\(null\)\}/);
    assert.match(source, /if \(!sameDraft\(asked\.values, current\)\) \{\s*setDialogChoice\(null\);\s*return;/);
    assert.match(source, /dialogChoice && sameDraft\(dialogChoice\.values, \{ name: typedName, quantity: currentQuantity, category: typedCategory \}\)/);
    assert.doesNotMatch(source, /onAddItemSubmit\(dialogChoice\.values/);
  });

  test('quick add answers only the text it asked about; a late failure put back in the field retires the question', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'src', 'components', 'shopping', 'quick-add-bar.tsx'), 'utf8');
    // The question shown, and the one answered, is the round for the field's current text.
    assert.match(source, /const asking = round && round\.text === value \? round : null;/);
    assert.match(source, /\{asking && \(/);
    assert.doesNotMatch(source, /\{round && \(/, 'a round for other text is never rendered');
    assert.match(source, /const answer = \([^)]*\) => \{\s*if \(!asking\) \{\s*setRound\(null\);\s*return;/);
    assert.match(source, /void save\(asking\.entries\.map\(/);
    assert.doesNotMatch(source, /save\(round\.entries/, 'never the entries captured for text that has since changed');
    // A late failure retires the question before its entries go back into the field.
    assert.match(source, /if \(lateFailed\.length > 0\) \{[^}]*setRound\(null\);[^}]*setValue\(\(current\) => mergeRetryText\(lateFailed, current\)\)/);
  });
});

describe('suggestion copy (SH3-4)', () => {
  const shopping = shoppingCandidates([
    { id: 'wm', name: 'Whole milk', status: 'needed', quantity: 1, size: 1, sizeUnit: 'gallon' },
    { id: 'le', name: 'Large eggs (dozen)', status: 'needed', quantity: 2 },
    { id: 'old', name: 'Bread', status: 'purchased', quantity: 1 },
  ], 'list-1');
  const pantry = pantryCandidates([
    { id: 'p1', name: 'Whole milk', packages: 2, packageSize: 1, unit: 'gallon' },
    { id: 'p2', name: 'Eggs', quantity: 6, unit: 'items' },
  ]);

  test('pantry stock is read as Pantry v2 batches: a legacy measured amount is one package of that size', () => {
    const legacy = pantryCandidates([readPantryBatch('rice', { name: 'Jasmine rice', quantity: 4, unit: 'lbs', location: 'Pantry' })]);
    const match = matchProducts({ name: 'jasmine rice' }, legacy);
    assert.equal(pantryLine(match), 'In the pantry: Jasmine rice (1 item of 4 lbs)');
  });

  test('candidates carry what the copy needs', () => {
    assert.deepEqual(shopping[0], { id: 'wm', name: 'Whole milk', source: 'shopping', status: 'needed', quantity: 1, size: 1, unit: 'gallon', listId: 'list-1' });
    assert.equal(shopping[2].status, 'purchased');
    assert.deepEqual(pantry[1], { id: 'p2', name: 'Eggs', source: 'pantry', quantity: 6 });
    assert.deepEqual(libraryCandidates([{ id: '0012345678905', name: 'Oats' }])[0], { id: '0012345678905', name: 'Oats', source: 'library', barcode: '0012345678905' });
  });

  test('the typing line, the existing item, the preview and the pantry', () => {
    const suggestion = neededSuggestion({ name: 'milk' }, [...shopping, ...pantry]);
    assert.ok(suggestion);
    assert.equal(suggestion.match.candidate.id, 'wm');
    assert.equal(typingLine(suggestion.match, 1), 'Whole milk is already on the list · +1');
    assert.equal(requestedLine(suggestion.match.candidate), 'Whole milk, 1 gallon requested');
    assert.equal(mergePreview(suggestion.match.candidate, 2), 'Whole milk: 1 → 3');
    assert.deepEqual(suggestion.pantry, [], 'a similar pantry batch is not the same stock');
    const exact = neededSuggestion({ name: 'whole milk' }, [...shopping, ...pantry]);
    assert.equal(pantryLine(exact!.pantry), 'In the pantry: Whole milk (2 items of 1 gallon)');
    assert.equal(requestedLine(shopping[1]), 'Large eggs (dozen), 2 requested');
    assert.equal(neededSuggestion({ name: 'bread' }, shopping), null, 'a bought item is not "on the list"');
    assert.equal(pantryLine([]), null);
  });

  test('the first suggestion while typing, per list (palette and quick add)', () => {
    const other = shoppingCandidates([{ id: 'x', name: 'Whole milk', status: 'needed' }], 'list-2');
    const all = [...shopping, ...other, ...pantry];
    assert.deepEqual(forList(all, 'list-2').map((candidate) => candidate.id), ['x', 'p1', 'p2'], "another list's items are left out, the pantry stays");
    const first = firstSuggestion([{ name: 'Bananas', quantity: 1 }, { name: 'Eggs', quantity: 3 }], forList(all, 'list-1'));
    assert.equal(first?.index, 1);
    assert.equal(typingLine(first!.suggestion.match, first!.entry.quantity), 'Large eggs (dozen) is already on the list · +3');
    assert.equal(firstSuggestion([{ name: 'Bananas', quantity: 1 }], all), null);
    assert.equal(firstSuggestion([{ name: 'milk', quantity: 1 }], []), null);
  });

  test('ask once: only entries whose best needed match is not automatic, and only without an answer', () => {
    const entries = [
      { name: 'Milk', quantity: 1 },
      { name: 'Eggs', quantity: 1 },
      { name: 'Large egg', quantity: 1 },
      { name: 'Bananas', quantity: 1 },
      { name: 'milk', quantity: 1, mergeTargetId: null },
      { name: 'milk', quantity: 1, mergeTargetId: 'wm' },
    ];
    const ask = choicesToAsk(entries, shopping);
    assert.deepEqual(ask.map((choice) => [choice.index, choice.suggestion.match.candidate.id, choice.suggestion.match.kind]), [[0, 'wm', 'similar'], [1, 'le', 'similar'], [2, 'le', 'exact']]);
    assert.equal(choiceQuestion('Large egg', ask[2].suggestion.match), 'Large egg: Large eggs (dozen) is already on the list.', 'the same product without its size: not "another size"');
    assert.equal(choiceQuestion('Milk', ask[0].suggestion.match), 'Milk: Whole milk is already on the list.');
    const sized = choicesToAsk([{ name: 'Whole milk', quantity: 1, size: 0.5, sizeUnit: 'gallon' }], shopping);
    assert.equal(sized[0].suggestion.match.kind, 'exact');
    assert.equal(choiceQuestion('Whole milk', sized[0].suggestion.match), 'Whole milk is already on the list in another size.');
  });
});

describe('household aliases (SH3-4: learned from a confirmed merge, stored by the server)', () => {
  test('one alias per typed product name, stored under a key that is a document id', () => {
    assert.equal(aliasKeyOf('Milk'), 'milk');
    assert.equal(aliasKeyOf('  MILK. '), aliasKeyOf('milk'));
    assert.equal(aliasKeyOf('Eggs'), 'egg');
    assert.equal(aliasKeyOf(''), null);
    assert.equal(aliasKeyOf('1 gallon'), null, 'a size alone has no product key');
    assert.equal(aliasKeyOf('x'.repeat(250)), null, 'longer than a key may be');
    assert.ok(!aliasKeyOf('a/b')?.includes('/'), 'never a path');
  });

  test('only a name that is not already the product name is worth remembering', () => {
    assert.equal(aliasToRemember('milk', 'Whole milk'), 'milk');
    assert.equal(aliasToRemember('Whole milk 128 fl oz', 'Whole milk, 1 gallon'), null, 'the same product name in another size');
    assert.equal(aliasToRemember('Eggs', 'egg'), null);
    assert.equal(aliasToRemember('', 'Whole milk'), null);
    assert.equal(aliasToRemember('milk', ''), null);
  });

  test('stored documents are read only when they are in shape and filed under their own key', () => {
    assert.deepEqual(readStoredAlias('milk', { alias: 'Milk', name: 'Whole milk', confirmedByUid: 'u' }), { key: 'milk', alias: 'Milk', name: 'Whole milk' });
    assert.equal(readStoredAlias('milk', { alias: 'Bread', name: 'Whole milk' }), null, 'filed under another key');
    assert.equal(readStoredAlias('milk', { alias: 'Milk' }), null);
    assert.equal(readStoredAlias('milk', { alias: 'Milk', name: 7 }), null);
    assert.equal(readStoredAlias('milk', undefined), null);
    const docs = [
      { id: 'milk', data: () => ({ alias: 'milk', name: 'Whole milk' }) },
      { id: 'bad', data: () => ({ alias: 'x' }) },
    ];
    assert.deepEqual(aliasesFromDocs(docs), [{ key: 'milk', alias: 'milk', name: 'Whole milk' }]);
    const many = Array.from({ length: MAX_HOUSEHOLD_ALIASES + 5 }, (_, at) => ({ id: `item ${at}`, data: () => ({ alias: `item ${at}`, name: 'Thing' }) }));
    assert.equal(aliasesFromDocs(many).length, MAX_HOUSEHOLD_ALIASES, 'never more than the cap');
  });

  test('the cap prunes the oldest confirmed aliases, never one being confirmed', () => {
    const existing = [
      { key: 'c', confirmedMs: 300 },
      { key: 'a', confirmedMs: 100 },
      { key: 'b', confirmedMs: 200 },
    ];
    assert.deepEqual(aliasesToPrune(existing, ['d'], 4), [], 'room for one more');
    assert.deepEqual(aliasesToPrune(existing, ['d'], 3), ['a'], 'the oldest goes');
    assert.deepEqual(aliasesToPrune(existing, ['d', 'e'], 3), ['a', 'b']);
    assert.deepEqual(aliasesToPrune(existing, ['a'], 3), [], 'confirming an alias again takes no room');
    assert.deepEqual(aliasesToPrune(existing, ['a', 'd'], 3), ['b'], 'the one confirmed again is kept');
    assert.deepEqual(aliasesToPrune([{ key: 'y', confirmedMs: null }, { key: 'x', confirmedMs: null }, { key: 'z', confirmedMs: 5 }], ['n'], 2), ['x', 'y'], 'unknown times first, then by key');
    assert.equal(MAX_HOUSEHOLD_ALIASES, 200);
  });

  test('a stored alias points the typed name at its product, above a merely similar one, and is still asked', () => {
    const items = [needed('skim', 'Skim milk'), needed('whole', 'Whole milk')];
    assert.equal(neededSuggestion({ name: 'milk' }, items)?.match.candidate.id, 'skim', 'without the alias: the first similar item in list order');
    const aliases = [{ alias: 'milk', name: 'Whole milk' }];
    const suggestion = neededSuggestion({ name: 'Milk' }, items, { aliases });
    assert.equal(suggestion?.match.candidate.id, 'whole');
    assert.equal(suggestion?.match.kind, 'alias');
    assert.equal(suggestion?.match.auto, false, 'suggested, never merged without the tap');
    const asked = choicesToAsk([{ name: 'milk', quantity: 1 }], items, { aliases });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].suggestion.match.candidate.id, 'whole');
    assert.equal(choiceQuestion('Milk', asked[0].suggestion.match), 'Milk: you chose Whole milk before. It is already on the list.');
    assert.equal(firstSuggestion([{ name: 'milk', quantity: 2 }], items, { aliases })?.suggestion.match.candidate.id, 'whole');
    assert.equal(findMergeTarget([{ id: 'whole', name: 'Whole milk', status: 'needed' as const }], 'milk'), undefined, 'the automatic merge never uses aliases');
  });

  test('an alias follows the product name to a new item, and never crosses into another product', () => {
    const aliases = [{ alias: 'milk', name: 'Whole milk' }];
    assert.equal(neededSuggestion({ name: 'milk' }, [needed('new', 'whole milk')], { aliases })?.match.kind, 'alias');
    assert.equal(neededSuggestion({ name: 'milk' }, [needed('c', 'Coconut milk')], { aliases }), null);
  });

  test('the scan card asks for an alias match too', () => {
    const draft = { ...cardDraft(buildProductCard({ barcode: '0008500002043' })), name: 'Milk' };
    const items = [needed('skim', 'Skim milk'), needed('whole', 'Whole milk')];
    const match = listMatch(draft, items, [{ alias: 'milk', name: 'Whole milk' }]);
    assert.equal(match.kind, 'ask');
    assert.equal(match.kind === 'ask' && match.itemId, 'whole');
  });

  test('a confirmed merge with no answer is resent with the same opId until the server answers', async () => {
    const seen: string[] = [];
    const waits: number[] = [];
    const wait = async (ms: number) => { waits.push(ms); };
    let calls = 0;
    const answer = await sendUntilAnswered(async (opId) => {
      seen.push(opId);
      calls += 1;
      if (calls < 4) throw new Error('dropped');
      return { status: 'merged' };
    }, 'op-1', { wait });
    assert.deepEqual(answer, { status: 'merged' });
    assert.deepEqual(seen, ['op-1', 'op-1', 'op-1', 'op-1'], 'every resend reuses the opId, so the server answers from its ledger');
    assert.deepEqual(waits, [RESEND_DELAYS_MS[0], RESEND_DELAYS_MS[1], RESEND_DELAYS_MS[2]]);
    // An answer before any send was lost, even a refusal, is definite and never resent.
    const once: string[] = [];
    assert.deepEqual(await sendUntilAnswered(async (opId) => { once.push(opId); return { status: 'failed', code: 'forbidden' }; }, 'op-2', { wait, isDefinite: () => false }), { status: 'failed', code: 'forbidden' });
    assert.deepEqual(once, ['op-2']);
    // The last delay repeats: it keeps sending while the caller holds the opId.
    waits.length = 0;
    let tries = 0;
    let holding = true;
    const stopped = sendUntilAnswered(async () => { tries += 1; if (tries === 12) holding = false; throw new Error('dropped'); }, 'op-3', { wait, keepGoing: () => holding });
    await assert.rejects(stopped, (error: unknown) => error instanceof UnresolvedSendError && error.opId === 'op-3' && /may have been saved/.test(error.message));
    assert.equal(tries, 12, 'never a fixed number of sends: it stops only when the caller lets go');
    assert.equal(waits.at(-1), RESEND_DELAYS_MS.at(-1));
    // After a lost send a refusal of the resend says nothing about the lost one: unknown, not failed.
    let second = 0;
    await assert.rejects(sendUntilAnswered(async () => {
      second += 1;
      if (second === 1) throw new Error('dropped');
      return { status: 'failed', code: 'forbidden' };
    }, 'op-4', { wait, isDefinite: (late) => late.status !== 'failed' }), UnresolvedSendError);
    // ...while the ledger's kind of answer settles it.
    let third = 0;
    assert.deepEqual(await sendUntilAnswered(async () => {
      third += 1;
      if (third === 1) throw new Error('dropped');
      return { status: 'target_changed' };
    }, 'op-5', { wait, isDefinite: (late) => late.status !== 'failed' }), { status: 'target_changed' });
    // A slow answer is "not yet" (null); the call goes on.
    let finish: (value: string) => void = () => undefined;
    const slow = new Promise<string>((resolve) => { finish = resolve; });
    assert.equal(await answerWithin(slow, 5), null);
    finish('late');
    assert.equal(await slow, 'late');
    assert.equal(await answerWithin(Promise.resolve('now'), 1000), 'now');
  });

  test('an unknown outcome keeps its opId: adding the same entry again reuses it until a definite answer', () => {
    const ops = createUnresolvedOps();
    let next = 0;
    const fresh = () => `op-${(next += 1)}`;
    const key = unresolvedMergeKey('home', 'groceries', 'whole', { name: 'Milk', quantity: 1 });
    const first = ops.opIdFor(key, fresh);
    assert.equal(ops.opIdFor(key, fresh), first, 'a retry while unknown is the same operation');
    assert.equal(ops.opIdFor(unresolvedMergeKey('home', 'groceries', 'whole', { name: ' milk ', quantity: 1 }), fresh), first, 'the same product name');
    assert.notEqual(ops.opIdFor(unresolvedMergeKey('home', 'groceries', 'whole', { name: 'Milk', quantity: 2 }), fresh), first, 'another quantity is another add');
    assert.notEqual(ops.opIdFor(unresolvedMergeKey('home', 'groceries', 'skim', { name: 'Milk', quantity: 1 }), fresh), first, 'another item is another add');
    assert.equal(ops.holds(key, first), true);
    ops.settle(key, 'op-other');
    assert.equal(ops.holds(key, first), true, 'only its own answer releases it');
    ops.settle(key, first);
    assert.notEqual(ops.opIdFor(key, fresh), first, 'after a definite answer the next add is new');
    ops.forget('home');
    assert.equal(ops.size, 0, 'a household this device stops showing leaves nothing held');
    const other = unresolvedMergeKey('away|x', 'l', 't', { name: 'Milk', quantity: 1 });
    ops.opIdFor(other, fresh);
    ops.forget('away');
    assert.equal(ops.size, 1, 'another household with a similar id is kept (the parts are encoded)');
  });

  test('a confirmed merge whose outcome is unknown is "Checking…", never a failure that invites a new add', () => {
    const addItems = readFileSync(join(process.cwd(), 'src/lib/shopping/add-items.ts'), 'utf8');
    const merge = addItems.slice(addItems.indexOf('const mergeConfirmed = async'), addItems.indexOf('// Each entry is its own write'));
    // The opId comes from the held ones and is released only by a definite answer.
    assert.match(merge, /const opId = unresolvedMerges\.opIdFor\(key, \(\) => crypto\.randomUUID\(\)\);/);
    assert.match(merge, /sendUntilAnswered\(\(id\) => mergeConfirmedOnServer\(\{ opId: id,[\s\S]*keepGoing: \(\) => unresolvedMerges\.holds\(key, opId\),[\s\S]*\.then\(\(answer\) => \{\s*unresolvedMerges\.settle\(key, opId\);/);
    // No answer, in the 8 s or after it, is "uncertain" with the same call going on.
    assert.match(merge, /answerWithin\(call, CONFIRMED_MERGE_WAIT_MS\)\.catch\(\(\) => null\);\s*if \(answer === null\) \{/);
    assert.match(merge, /state: 'uncertain', category: target\.category, settled, saveTarget \}/);
    // Only a server answer is a failed entry; no "No answer" failure is made up.
    assert.equal((merge.match(/state: 'failed'/g) ?? []).length, 1);
    assert.match(merge, /error: failedWith\(answer\), settled: Promise\.resolve\('failed'\) \}/);
    assert.doesNotMatch(merge, /code: 'unknown'/);
    assert.match(addItems, /unresolvedMerges\.forget\(/);
  });

  test('every caller passes the household aliases; the phone confirms through the server', () => {
    const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
    const addItems = read('src/lib/shopping/add-items.ts');
    assert.match(addItems, /if \(entry\.mergeTargetId && findMergeTarget\(knownItems, entry\.name\)\?\.id !== target\.id\) return mergeConfirmed\(entry, target\);/);
    assert.match(read('src/lib/shopping/confirmed-merge.ts'), /mergeInto: input\.targetId,\s*rememberAlias: true,/);
    assert.match(read('src/lib/shopping/confirmed-merge.ts'), /opId: input\.opId,/);
    assert.match(read('src/components/shopping/quick-add-bar.tsx'), /choicesToAsk\(entries, products, \{ aliases \}\)/);
    assert.match(read('src/components/shopping-list-client.tsx'), /const aliases = useProductAliases\(householdId\);/);
    assert.match(read('src/components/command/command-palette.tsx'), /choicesToAsk\(shoppingItems, products, \{ aliases \}\)/);
    assert.match(read('src/components/barcode/kitchen-scan-station.tsx'), /listMatch\(card\.draft, candidates, aliases\)/);
    const tablet = read('src/components/devices/tablet-shopping.tsx');
    assert.match(tablet, /choicesToAsk\(entries, candidates, \{ aliases \}\)/);
    assert.match(tablet, /\{ \.\.\.entry, mergeInto: answers\[at\] as string, rememberAlias: true as const \}/);
    assert.match(tablet, /\{ \.\.\.entry, forceNew: true as const \}/);
    // Matching stays pure: the alias helpers import no Firebase.
    assert.doesNotMatch(read('src/lib/products/aliases.ts'), /firebase|@\/lib\/shopping/);
  });
});

describe('forgotten aliases override the alias data until it catches up (SH3-4)', () => {
  const milk = { key: 'milk', alias: 'Milk', name: 'Whole milk' };
  const eggs = { key: 'egg', alias: 'eggs', name: 'Large eggs (dozen)' };
  const wholeMilk = [needed('whole-milk', 'Whole milk')];

  test('a forgotten alias is hidden at once, while the listener still holds it', () => {
    const forgotten = createForgottenAliases();
    const stale = [milk, eggs];
    assert.equal(forgotten.hide('h1', stale), stale, 'nothing forgotten: the same array');
    forgotten.forget('h1', 'milk');
    const shown = forgotten.hide('h1', stale);
    assert.deepEqual(shown, [eggs]);
    // The very next submit is asked as a similar name, never as "you chose Whole milk before".
    assert.equal(matchProducts({ name: 'Milk' }, wholeMilk, { aliases: shown })[0]?.kind, 'similar');
    assert.equal(matchProducts({ name: 'Milk' }, wholeMilk, { aliases: stale })[0]?.kind, 'alias');
    assert.equal(forgotten.hide('h2', stale), stale, 'scoped by household');
    assert.equal(forgotten.hide(null, stale), stale);
  });

  test('stays hidden while data still holds it; settles once data without it arrives', () => {
    const forgotten = createForgottenAliases();
    forgotten.forget('h1', 'milk');
    forgotten.settle('h1', [milk, eggs]);
    assert.deepEqual(forgotten.hide('h1', [milk, eggs]), [eggs], 'the delete has not arrived yet');
    forgotten.settle('h1', [eggs]);
    // Taught again later (a new confirmed merge): offered again.
    const relearned = [eggs, milk];
    assert.equal(forgotten.hide('h1', relearned), relearned);
  });

  test('restore (a failed Forget, or the same alias taught again) offers it again', () => {
    const forgotten = createForgottenAliases();
    forgotten.forget('h1', 'milk');
    forgotten.restore('h1', 'milk');
    const data = [milk];
    assert.equal(forgotten.hide('h1', data), data);
  });

  test('a newer confirmation of the forgotten key is shown, and the forgotten one stays hidden in a stale read', () => {
    const forgotten = createForgottenAliases();
    const old = { ...milk, confirmedAt: 1_000 };
    // The palette loaded its index while the Forget was pending, and keeps it as read.
    const paletteRead = [old, eggs];
    forgotten.forget('h1', 'milk', old.confirmedAt);
    assert.deepEqual(forgotten.hide('h1', paletteRead), [eggs], 'the alias forgotten stays hidden');
    forgotten.settle('h1', [old, eggs]);
    assert.deepEqual(forgotten.hide('h1', [old]), [], 'still the same confirmation: still forgotten');
    // Another member (or the tablet) taught "milk" again, this time as Skim milk; the listener
    // reconnects and its first confirmed snapshot already holds the new alias.
    const again = { key: 'milk', alias: 'milk', name: 'Skim milk', confirmedAt: 5_000 };
    const data = [eggs, again];
    assert.equal(forgotten.hide('h1', data), data, 'the newer confirmation is shown, with no empty snapshot in between');
    let heard = 0;
    forgotten.subscribe(() => { heard += 1; });
    forgotten.settle('h1', data);
    forgotten.settle('h1', [eggs]);
    assert.equal(heard, 0, 'nothing a later snapshot holds ends a known confirmation');
    // The open palette's stale read never offers Whole milk again.
    assert.deepEqual(forgotten.hide('h1', paletteRead), [eggs]);
    assert.equal(forgotten.hide('h1', data), data);
  });

  test('without a known confirmation time, the key stays hidden until it is absent', () => {
    const forgotten = createForgottenAliases();
    forgotten.forget('h1', 'milk');
    const again = { ...milk, confirmedAt: 9_000 };
    assert.deepEqual(forgotten.hide('h1', [again]), []);
    forgotten.forget('h1', 'egg', 2_000);
    assert.deepEqual(forgotten.hide('h1', [eggs]), [], 'an alias with no readable time is the one forgotten');
  });

  test('confirmedAt is read from the stored Timestamp', () => {
    assert.equal(timeMillis({ toMillis: () => 1234 }), 1234);
    assert.equal(timeMillis({ seconds: 2, nanoseconds: 5_000_000 }), 2005);
    assert.equal(timeMillis('2026-01-01'), null);
    assert.equal(timeMillis(undefined), null);
    assert.deepEqual(readStoredAlias('milk', { alias: 'Milk', name: 'Whole milk', confirmedAt: { toMillis: () => 42 } }), { key: 'milk', alias: 'Milk', name: 'Whole milk', confirmedAt: 42 });
  });

  test('a read taken before the delete keeps it hidden after the override settles; a failed Forget brings it back', () => {
    const forgotten = createForgottenAliases();
    const old = { ...milk, confirmedAt: 1_000 };
    // The palette loaded its index while the Forget was pending, and keeps it as read.
    const paletteRead = [old, eggs];
    forgotten.forget('h1', 'milk', old.confirmedAt);
    assert.deepEqual(forgotten.hide('h1', paletteRead), [eggs]);
    // The Shopping page's listener sees the delete: that confirmation stays hidden in the stale read.
    forgotten.settle('h1', [eggs]);
    assert.deepEqual(forgotten.hide('h1', paletteRead), [eggs]);
    // A Forget that fails restores it: the open palette's own data shows it again.
    const other = createForgottenAliases();
    other.forget('h1', 'milk', old.confirmedAt);
    assert.deepEqual(other.hide('h1', paletteRead), [eggs]);
    other.restore('h1', 'milk');
    assert.equal(other.hide('h1', paletteRead), paletteRead);
  });

  test('the palette index keeps the aliases as read and hides the forgotten ones only when it returns them', () => {
    const source = readFileSync(join(process.cwd(), 'src/components/command/use-command-index.ts'), 'utf8');
    assert.match(source, /aliases: aliasDocs \? aliasesFromDocs\(aliasDocs\.docs\) : \[\]/);
    assert.match(source, /forgottenAliases\.hide\(householdId, index\.aliases\)/);
    assert.doesNotMatch(source, /forgottenAliases\.hide\(householdId, aliasesFromDocs/);
  });

  test('taught again on this device: a known forgotten confirmation stays hidden, an unknown one ends', () => {
    const forgotten = createForgottenAliases();
    const old = { ...milk, confirmedAt: 1_000 };
    forgotten.forget('h1', 'milk', old.confirmedAt);
    forgotten.forget('h1', 'egg');
    forgotten.taughtAgain('h1', 'milk');
    forgotten.taughtAgain('h1', 'egg');
    assert.deepEqual(forgotten.hide('h1', [old, eggs]), [eggs], 'Whole milk stays hidden in a stale read; eggs is back');
    const again = { ...milk, confirmedAt: 7_000 };
    assert.deepEqual(forgotten.hide('h1', [again]), [again]);
  });

  test('subscribers hear each change, and only changes', () => {
    const forgotten = createForgottenAliases();
    let heard = 0;
    const stop = forgotten.subscribe(() => { heard += 1; });
    const start = forgotten.version();
    forgotten.forget('h1', 'milk');
    forgotten.forget('h1', 'milk');
    forgotten.settle('h1', [milk]);
    forgotten.restore('h1', 'egg');
    assert.equal(heard, 1);
    forgotten.settle('h1', []);
    assert.equal(heard, 2);
    assert.equal(forgotten.version(), start + 2);
    stop();
    forgotten.forget('h1', 'egg');
    assert.equal(heard, 2, 'unsubscribed');
  });
});
