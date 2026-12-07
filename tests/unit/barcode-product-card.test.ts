import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildProductCard,
  defaultAisleForTags,
  displayName,
  pantryAmount,
  parsePackageText,
  primaryBrand,
  shelfForTags,
} from '../../src/lib/barcode/product-card';

// SH3-22 / BL3-3: the scan card that fills itself in (src/lib/barcode/product-card.ts).

const size = (amount: number, unit: string) => ({ amount, unit });

describe('package text: what one purchase holds', () => {
  test('a single measure is one container of that size; US gallons, quarts and pints become fl oz', () => {
    assert.deepEqual(parsePackageText('1 gal'), { count: 1, size: size(128, 'fl oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('1 gallon'), { count: 1, size: size(128, 'fl oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('0.5 gal'), { count: 1, size: size(64, 'fl oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('1 qt'), { count: 1, size: size(32, 'fl oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('1 pint'), { count: 1, size: size(16, 'fl oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('128 fl oz'), { count: 1, size: size(128, 'fl oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('16.9 fl. oz'), { count: 1, size: size(16.9, 'fl oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('12 FL OZ'), { count: 1, size: size(12, 'fl oz'), containerUnit: null });
  });

  test('metric volumes and weights, decimal commas, cl and dl', () => {
    assert.deepEqual(parsePackageText('1,5 L'), { count: 1, size: size(1.5, 'L'), containerUnit: null });
    assert.deepEqual(parsePackageText('1.5l'), { count: 1, size: size(1.5, 'L'), containerUnit: null });
    assert.deepEqual(parsePackageText('33cl'), { count: 1, size: size(330, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('5 dl'), { count: 1, size: size(500, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('500 g'), { count: 1, size: size(500, 'g'), containerUnit: null });
    assert.deepEqual(parsePackageText('5 kg'), { count: 1, size: size(5, 'kg'), containerUnit: null });
    assert.deepEqual(parsePackageText('16 oz'), { count: 1, size: size(16, 'oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('2 lbs'), { count: 1, size: size(2, 'lbs'), containerUnit: null });
    assert.deepEqual(parsePackageText('500 g ℮'), { count: 1, size: size(500, 'g'), containerUnit: null });
    assert.deepEqual(parsePackageText('500g e'), { count: 1, size: size(500, 'g'), containerUnit: null });
    assert.deepEqual(parsePackageText('Net wt. 12 oz'), { count: 1, size: size(12, 'oz'), containerUnit: null });
  });

  test('a bag of rice is one bag with its weight', () => {
    assert.deepEqual(parsePackageText('2 lb bag'), { count: 1, size: size(2, 'lbs'), containerUnit: null });
    assert.deepEqual(parsePackageText('1 kg box'), { count: 1, size: size(1, 'kg'), containerUnit: null });
  });

  test('multipacks: containers per purchase and one container\'s size, never the total', () => {
    assert.deepEqual(parsePackageText('6 x 330 ml'), { count: 6, size: size(330, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('6 × 330 ml'), { count: 6, size: size(330, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('6*33cl'), { count: 6, size: size(330, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('3 x 150 g'), { count: 3, size: size(150, 'g'), containerUnit: null });
    assert.deepEqual(parsePackageText('330 ml x 6'), { count: 6, size: size(330, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('2 × 6 × 330ml'), { count: 12, size: size(330, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('2 x 6 x 330 ml'), { count: 12, size: size(330, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('4 x 125 g (500 g)'), { count: 4, size: size(125, 'g'), containerUnit: null });
    assert.deepEqual(parsePackageText('12 bottles of 500 ml'), { count: 12, size: size(500, 'ml'), containerUnit: 'bottles' });
    assert.deepEqual(parsePackageText('6 cans x 330 ml'), { count: 6, size: size(330, 'ml'), containerUnit: 'cans' });
    assert.deepEqual(parsePackageText('12 fl oz cans, 6 pack'), { count: 6, size: size(12, 'fl oz'), containerUnit: 'cans' });
    assert.deepEqual(parsePackageText('6-pack 330 ml'), { count: 6, size: size(330, 'ml'), containerUnit: null });
    assert.deepEqual(parsePackageText('pack of 4 x 125 g'), { count: 4, size: size(125, 'g'), containerUnit: null });
  });

  test('counted packages without a size', () => {
    assert.deepEqual(parsePackageText('12 eggs'), { count: 12, size: null, containerUnit: 'items' });
    assert.deepEqual(parsePackageText('6 cans'), { count: 6, size: null, containerUnit: 'cans' });
    assert.deepEqual(parsePackageText('6 pack'), { count: 6, size: null, containerUnit: null });
    assert.deepEqual(parsePackageText('330 ml can'), { count: 1, size: size(330, 'ml'), containerUnit: 'cans' });
  });

  test('a bracketed alternative: the main text first, else the brackets', () => {
    assert.deepEqual(parsePackageText('1 gal (3.78 L)'), { count: 1, size: size(128, 'fl oz'), containerUnit: null });
    assert.deepEqual(parsePackageText('1 bag (2 lb)'), { count: 1, size: size(2, 'lbs'), containerUnit: null });
  });

  test('a bracketed total is never taken as one container of a multipack (Codex review)', () => {
    // The individual size, wherever it is written, wins over the total.
    assert.deepEqual(parsePackageText('450 g (3 x 150 g)'), { count: 3, size: size(150, 'g'), containerUnit: null });
    assert.deepEqual(parsePackageText('4 x 125 g (500 g)'), { count: 4, size: size(125, 'g'), containerUnit: null });
    assert.deepEqual(parsePackageText('1.98 l (6 x 330 ml)'), { count: 6, size: size(330, 'ml'), containerUnit: null });
    // A multipack named but no individual size readable: unknown, never the total.
    for (const value of ['3 pots of 150 grams each (450 g)', '3 pots (450 g)', 'multipack (450 g)', '6 cups per pack (600 g)', '2 x 3 pots (900 g)', '12 bars (480 g)']) {
      assert.equal(parsePackageText(value), null, value);
    }
    // No multipack in sight: the bracketed measure is the one container.
    assert.deepEqual(parsePackageText('1 bag (2 lb)'), { count: 1, size: size(2, 'lbs'), containerUnit: null });
    assert.deepEqual(parsePackageText('family size (500 g)'), { count: 1, size: size(500, 'g'), containerUnit: null });
  });

  test('missing and odd text is unknown (null), never guessed', () => {
    for (const value of [undefined, null, '', '   ', 42, '1 bushel', 'abc', 'family size', '6 x', 'x 330 ml', '0 g', '-5 g', '0 x 330 ml',
      '6 x 330', '99999 x 330 ml', '1 gal 2 gal', 'about', '1/2 gal',
      // A separator before exactly three digits: a thousand (US "1,000 g", EU "1.000 ml") or not? Never read as 1.
      '1,000 g', '1.000 ml', '2 x 1,000 ml', '1,000.5 g']) {
      assert.equal(parsePackageText(value), null, String(value));
    }
  });
});

describe('purchased quantity is never the package size', () => {
  test('one gallon of milk is one container of 1 gallon', () => {
    assert.deepEqual(pantryAmount(parsePackageText('1 gal')!, 1), { packages: 1, packageSize: 128, unit: 'fl oz' });
  });
  test('a six-pack is one purchase of 6 cans; two six-packs are 12 cans', () => {
    const sixPack = parsePackageText('6 x 330 ml')!;
    assert.deepEqual(pantryAmount(sixPack, 1), { packages: 6, packageSize: 330, unit: 'ml' });
    assert.deepEqual(pantryAmount(sixPack, 2), { packages: 12, packageSize: 330, unit: 'ml' });
    assert.deepEqual(pantryAmount(parsePackageText('6 cans')!, 2), { packages: 12, packageSize: null, unit: 'cans' });
  });
  test('a bag of rice is one bag with its weight', () => {
    assert.deepEqual(pantryAmount(parsePackageText('5 lb bag')!), { packages: 1, packageSize: 5, unit: 'lbs' });
  });
  test('a count without a container type counts items; a bad purchase count is refused', () => {
    assert.deepEqual(pantryAmount(parsePackageText('6 pack')!, 1), { packages: 6, packageSize: null, unit: 'items' });
    assert.equal(pantryAmount(parsePackageText('500 g')!, 0), null);
    assert.equal(pantryAmount(parsePackageText('500 g')!, 1.5), null);
  });
});

describe('display name', () => {
  test('brand and size stripped; variants kept', () => {
    assert.equal(displayName('Horizon Organic Whole Milk, 1 gal', 'Horizon Organic, Danone', '1 gal'), 'Whole Milk');
    assert.equal(displayName('Fairlife 2% Reduced Fat Milk 52 fl oz', 'Fairlife', '52 fl oz'), '2% Reduced Fat Milk');
    assert.equal(displayName('Barilla Spaghetti n.5 (500g)', 'Barilla', '500 g'), 'Spaghetti n.5');
    assert.equal(displayName('Whole Milk by Horizon', 'Horizon', ''), 'Whole Milk');
    assert.equal(displayName('Lacroix Sparkling Water 12-pack', 'LaCroix', ''), 'Sparkling Water');
    assert.equal(displayName("Annie's Mac & Cheese", "Annie's", ''), 'Mac & Cheese');
  });
  test('the brand stays when what is left would not say what the product is (only variant or claim words)', () => {
    const colaTags = ['en:beverages', 'en:sodas', 'en:colas'];
    assert.equal(displayName('Coca-Cola Zero Sugar 6 x 330 ml', 'Coca-Cola', '6 x 330 ml'), 'Coca-Cola Zero Sugar');
    assert.equal(displayName('Coca-Cola Zero Sugar', 'Coca-Cola', '', { categories: colaTags, genericName: 'Cola' }), 'Coca-Cola Zero Sugar');
    assert.equal(displayName('Coca-Cola Original', 'COCA-COLA SERVICES SA/NV, Coca-Cola', '330 ml', { categories: colaTags }), 'Coca-Cola Original');
    assert.equal(displayName('Pepsi Max', 'Pepsi', '', { categories: colaTags }), 'Pepsi Max');
    assert.equal(displayName('Oreo Original', 'Oreo', ''), 'Oreo Original');
    assert.equal(displayName('Ben & Jerry\'s Cherry Garcia', 'Ben & Jerry\'s', ''), 'Ben & Jerry\'s Cherry Garcia');
    assert.equal(displayName('Activia Light Strawberry', 'Activia', ''), 'Activia Light Strawberry');
  });

  test('the brand goes when what is left names the product (a category word, the generic name, or a common product noun)', () => {
    assert.equal(displayName('Coca-Cola Zero Sugar Cola', 'Coca-Cola', '', { categories: ['en:colas'] }), 'Zero Sugar Cola');
    assert.equal(displayName('Heinz Tomato Ketchup', 'Heinz', ''), 'Tomato Ketchup');
    // A word only Open Food Facts' categories know.
    assert.equal(displayName('Kikkoman Tamari', 'Kikkoman', '', { categories: ['en:condiments', 'en:tamari-sauces'] }), 'Tamari');
    assert.equal(displayName('Kikkoman Tamari', 'Kikkoman', ''), 'Kikkoman Tamari');
    // Or its generic name.
    assert.equal(displayName('Yakult Original Light', 'Yakult', '', { genericName: 'Fermented milk drink' }), 'Yakult Original Light');
    assert.equal(displayName('Yakult Probiotic Drink', 'Yakult', '', { genericName: 'Fermented milk drink' }), 'Probiotic Drink');
    // Broad tags ("plant-based foods") never count.
    assert.equal(displayName('Alpro Original', 'Alpro', '', { categories: ['en:plant-based-foods-and-beverages', 'en:plant-based-foods'] }), 'Alpro Original');
    // Non-English tags are ignored.
    assert.equal(displayName('Lu Petit Écolier', 'Lu', '', { categories: ['fr:petit-ecolier'] }), 'Lu Petit Écolier');
  });

  test('a name that is only its brand (or only a size) is kept', () => {
    assert.equal(displayName('Nutella', 'Nutella, Ferrero', '750 g'), 'Nutella');
    assert.equal(displayName('Nutella 750 g', 'Nutella', '750 g'), 'Nutella');
    assert.equal(displayName('500 g', '', '500 g'), '500 g');
  });
  test('a brand inside a word is not stripped; no brand leaves the name', () => {
    assert.equal(displayName('Oatly Oat Drink', 'Oat', ''), 'Oatly Oat Drink');
    assert.equal(displayName('Greek Yogurt', undefined, undefined), 'Greek Yogurt');
    assert.equal(displayName('', 'Brand', ''), '');
    assert.equal(displayName(null), '');
  });
  test('the first listed brand', () => {
    assert.equal(primaryBrand('Horizon Organic, Danone'), 'Horizon Organic');
    assert.equal(primaryBrand(' , Kirkland'), 'Kirkland');
    assert.equal(primaryBrand(''), null);
    assert.equal(primaryBrand(7), null);
  });
});

describe('aisle and shelf from Open Food Facts categories', () => {
  test('the default aisles', () => {
    assert.equal(defaultAisleForTags(['en:dairies', 'en:milks']), 'Dairy');
    assert.equal(defaultAisleForTags(['en:plant-based-foods-and-beverages', 'en:beverages', 'en:dairies', 'en:milks']), 'Dairy');
    assert.equal(defaultAisleForTags(['en:frozen-foods', 'en:pizzas', 'en:cheeses']), 'Frozen');
    assert.equal(defaultAisleForTags(['en:ice-creams', 'en:dairies']), 'Frozen');
    assert.equal(defaultAisleForTags(['en:canned-foods', 'en:fishes', 'en:canned-fishes']), 'Pantry');
    assert.equal(defaultAisleForTags(['en:meats', 'en:poultries']), 'Meat');
    assert.equal(defaultAisleForTags(['en:breads']), 'Bakery');
    assert.equal(defaultAisleForTags(['en:fresh-fruits', 'en:fruits']), 'Produce');
    assert.equal(defaultAisleForTags(['en:beverages', 'en:sodas']), 'Drinks');
    assert.equal(defaultAisleForTags(['en:snacks', 'en:salty-snacks', 'en:cereals-and-potatoes']), 'Snacks');
    assert.equal(defaultAisleForTags(['en:pastas', 'en:cereals-and-potatoes']), 'Pantry');
    assert.equal(defaultAisleForTags(['EN:DAIRIES']), 'Dairy');
  });
  test('real Open Food Facts answers (tags as the public API returned them, December 2026)', () => {
    const cola = ['en:beverages-and-beverages-preparations', 'en:beverages', 'en:non-alcoholic-beverages', 'en:soft-drinks', 'en:carbonated-drinks', 'en:flavoured-soft-drinks', 'en:sodas', 'en:colas', 'en:caffeinated-colas', 'pt:bebidas cafeína'];
    const nutella = ['en:breakfasts', 'en:desserts', 'en:spreads', 'en:sweet-spreads', 'fr:pates-a-tartiner', 'en:chocolate-spreads', 'en:hazelnut-spreads', 'en:cocoa-and-hazelnuts-spreads', 'en:confectionary-based-spreads'];
    const soup = ['en:canned-foods', 'en:meals', 'en:soups', 'en:canned-meals', 'en:canned-soups'];
    const pizza = ['en:frozen-foods', 'en:meals', 'en:pizzas-pies-and-quiches', 'en:pizzas', 'en:frozen-pizzas-and-pies', 'en:vegetarian-pizzas', 'en:cheese-pizzas', 'en:frozen-pizzas'];
    const peaches = ['en:plant-based-foods-and-beverages', 'en:plant-based-foods', 'en:fruit-based-foods-and-beverages', 'en:fruits-and-vegetables-based-foods', 'en:canned-foods', 'en:fruit-based-foods', 'en:canned-plant-based-foods', 'en:canned-fruits'];
    assert.deepEqual([cola, nutella, soup, pizza, peaches].map(defaultAisleForTags), ['Drinks', 'Pantry', 'Pantry', 'Frozen', 'Pantry']);
    assert.deepEqual([cola, nutella, soup, pizza, peaches].map((tags) => shelfForTags(tags)), ['Pantry', 'Pantry', 'Pantry', 'Freezer', 'Pantry']);
    assert.deepEqual(parsePackageText('400 g e'), { count: 1, size: size(400, 'g'), containerUnit: null });
    assert.deepEqual(parsePackageText('18.5 oz.'), { count: 1, size: size(18.5, 'oz'), containerUnit: null });
    assert.equal(displayName('Nutella', 'Ferrero, Nutella', '400 g e'), 'Nutella');
    assert.equal(displayName('Ristorante Pizza Mozzarella', 'Dr. Oetker', '335 g'), 'Ristorante Pizza Mozzarella');
    assert.equal(displayName('Coca-Cola Original', 'COCA-COLA SERVICES SA/NV', '330 ml', { categories: cola }), 'Coca-Cola Original');
  });

  test('no or unknown categories: no aisle', () => {
    assert.equal(defaultAisleForTags([]), null);
    assert.equal(defaultAisleForTags(undefined), null);
    assert.equal(defaultAisleForTags('en:dairies'), null);
    assert.equal(defaultAisleForTags(['en:plant-based-foods-and-beverages']), null);
    assert.equal(defaultAisleForTags(['fr:laits']), null);
  });
  test('shelf: dairy, meat and fresh -> Fridge; frozen -> Freezer; else Pantry; no categories -> unknown', () => {
    assert.equal(shelfForTags(['en:dairies']), 'Fridge');
    assert.equal(shelfForTags(['en:meats']), 'Fridge');
    assert.equal(shelfForTags(['en:fresh-foods', 'en:meals']), 'Fridge');
    assert.equal(shelfForTags(['en:frozen-foods', 'en:meats']), 'Freezer');
    assert.equal(shelfForTags(['en:canned-foods', 'en:fishes']), 'Pantry');
    assert.equal(shelfForTags(['en:beverages']), 'Pantry');
    assert.equal(shelfForTags(['en:something-else']), 'Pantry');
    assert.equal(shelfForTags(['en:fresh-vegetables'], 'Yellow onions'), 'Pantry');
    assert.equal(shelfForTags([]), null);
    assert.equal(shelfForTags(undefined), null);
  });
});

describe('the card', () => {
  const aisles = ['Produce', 'dairy', 'Meat', 'Frozen', 'Pantry', 'Drinks'];
  const milk = {
    productName: 'Horizon Organic Whole Milk, 1 gal', brands: 'Horizon Organic, Danone', rawQuantity: '1 gal',
    quantity: 128, unit: 'fl oz', categories: ['en:dairies', 'en:milks'], imageUrl: 'https://images.openfoodfacts.org/milk.jpg',
    allergens: ['milk'], nutriScore: 'b',
  };

  test('from Open Food Facts: every field pre-set, the aisle in the household\'s spelling', () => {
    assert.deepEqual(buildProductCard({ barcode: '0742365006040', openFoodFacts: milk, householdAisles: aisles }), {
      barcode: '0742365006040', source: 'openfoodfacts', name: 'Whole Milk', fullName: 'Horizon Organic Whole Milk, 1 gal',
      brand: 'Horizon Organic', variant: null, package: { count: 1, size: size(128, 'fl oz'), containerUnit: null }, packageText: '1 gal',
      aisle: 'dairy', shelf: 'Fridge', photo: 'https://images.openfoodfacts.org/milk.jpg', allergens: ['milk'], nutriScore: 'b', unknown: ['variant'],
    });
  });

  test('a library product the household edited wins over the lookup, field by field', () => {
    const card = buildProductCard({
      barcode: '0742365006040',
      library: { name: 'Our milk', variant: 'Whole', imageUrl: '', nutriScore: 'a', category: 'Drinks', location: 'Pantry' },
      openFoodFacts: milk,
      householdAisles: aisles,
    });
    assert.equal(card.source, 'library');
    assert.equal(card.name, 'Our milk');
    assert.equal(card.fullName, 'Our milk');
    assert.equal(card.nutriScore, 'a');
    assert.equal(card.variant, 'Whole');
    assert.equal(card.aisle, 'Drinks');
    assert.equal(card.shelf, 'Pantry');
    // What the household never set still comes from the lookup.
    assert.equal(card.brand, 'Horizon Organic');
    assert.equal(card.photo, 'https://images.openfoodfacts.org/milk.jpg');
    assert.deepEqual(card.allergens, ['milk']);
    assert.deepEqual(card.package, { count: 1, size: size(128, 'fl oz'), containerUnit: null });
  });

  test('the card keeps a cola recognisable: brand kept in the name and as its own field', () => {
    const card = buildProductCard({
      barcode: '5449000214911',
      openFoodFacts: { productName: 'Coca-Cola Zero Sugar', brands: 'Coca-Cola', genericName: 'Cola', rawQuantity: '6 x 330 ml', categories: ['en:beverages', 'en:sodas', 'en:colas'] },
      householdAisles: aisles,
    });
    assert.equal(card.name, 'Coca-Cola Zero Sugar');
    assert.equal(card.brand, 'Coca-Cola');
    assert.equal(card.aisle, 'Drinks');
    assert.deepEqual(card.package, { count: 6, size: size(330, 'ml'), containerUnit: null });
  });

  test('a library product alone: its name as saved; the rest unknown, nothing invented', () => {
    const card = buildProductCard({ barcode: '4006381333931', library: { name: 'Stabilo pens 6 pack', imageUrl: 'https://x/p.jpg' }, householdAisles: aisles });
    assert.deepEqual(card, {
      barcode: '4006381333931', source: 'library', name: 'Stabilo pens 6 pack', fullName: 'Stabilo pens 6 pack', brand: null, variant: null,
      package: null, packageText: null, aisle: null, shelf: null, photo: 'https://x/p.jpg', allergens: null, nutriScore: null,
      unknown: ['brand', 'variant', 'package', 'aisle', 'shelf', 'allergens', 'nutriScore'],
    });
  });

  test('nothing known: an empty, editable card (no name, no expiry, no guesses)', () => {
    const card = buildProductCard({ barcode: '0000000000017', householdAisles: aisles });
    assert.deepEqual(card, {
      barcode: '0000000000017', source: 'unknown', name: '', fullName: null, brand: null, variant: null, package: null, packageText: null,
      aisle: null, shelf: null, photo: null, allergens: null, nutriScore: null,
      unknown: ['name', 'brand', 'variant', 'package', 'aisle', 'shelf', 'photo', 'allergens', 'nutriScore'],
    });
    assert.ok(!('expiryDate' in card));
    // An Open Food Facts answer without a name is no product.
    assert.equal(buildProductCard({ barcode: '1', openFoodFacts: { productName: '  ', categories: ['en:dairies'] } }).source, 'unknown');
    // A library entry without a name does not hide the lookup.
    assert.equal(buildProductCard({ barcode: '1', library: { name: '' }, openFoodFacts: milk }).source, 'openfoodfacts');
  });

  test('an aisle the household does not have stays empty; the shelf still follows the category', () => {
    const card = buildProductCard({ barcode: '1', openFoodFacts: milk, householdAisles: ['Produce'] });
    assert.equal(card.aisle, null);
    assert.equal(card.shelf, 'Fridge');
    assert.ok(card.unknown.includes('aisle'));
    assert.equal(buildProductCard({ barcode: '1', library: { name: 'X', category: 'Garden' }, householdAisles: aisles }).aisle, null);
  });

  test('a multipack whose text is not understood keeps its text and no size (never the total)', () => {
    const card = buildProductCard({
      barcode: '1',
      openFoodFacts: { productName: 'Yogurt multipack', rawQuantity: '3 pots of 150 grams each, 450 g', quantity: 450, unit: 'g' },
    });
    assert.equal(card.package, null);
    assert.equal(card.packageText, '3 pots of 150 grams each, 450 g');
    assert.ok(card.unknown.includes('package'));
  });

  test('the lookup\'s parsed size is used only when there is no package text at all', () => {
    assert.deepEqual(buildProductCard({ barcode: '1', openFoodFacts: { productName: 'Rice', quantity: 2, unit: 'lbs' } }).package,
      { count: 1, size: size(2, 'lbs'), containerUnit: null });
    assert.equal(buildProductCard({ barcode: '1', openFoodFacts: { productName: 'Rice', quantity: 'x', unit: 'lbs' } }).package, null);
  });

  test('photo URLs are kept whole (a Storage download URL is longer than any name; Codex review)', () => {
    const storageUrl = `https://firebasestorage.googleapis.com/v0/b/homehub-j91jb.firebasestorage.app/o/households%2F${'h'.repeat(28)}%2Fbarcode-library%2F${'0123abcd-'.repeat(4)}photo.jpg?alt=media&token=${'a1b2c3d4-'.repeat(4)}e5f6`;
    assert.ok(storageUrl.length > 160);
    assert.equal(buildProductCard({ barcode: '1', library: { name: 'Ours', imageUrl: storageUrl } }).photo, storageUrl);
    assert.equal(buildProductCard({ barcode: '1', library: { name: 'Ours', imageUrl: '  ' }, openFoodFacts: { productName: 'X', imageUrl: storageUrl } }).photo, storageUrl);
    assert.equal(buildProductCard({ barcode: '1', library: { name: 'Ours', imageUrl: `https://x/${'p'.repeat(3000)}` } }).photo, null);
  });

  test('a library location that is not a shelf is ignored; bad nutrition values are dropped', () => {
    const card = buildProductCard({ barcode: '1', library: { name: 'X', location: 'Garage', allergens: [7, ''], nutriScore: 'z' } });
    assert.equal(card.shelf, null);
    assert.equal(card.allergens, null);
    assert.equal(card.nutriScore, null);
  });
});
