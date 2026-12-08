import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { Timestamp } from 'firebase-admin/firestore';
import {
  TABLET_VIEWPORTS,
  createDeviceCode,
  householdRef,
  openTabletContext,
  pairWithCode,
  prepareHousehold,
  promptReady,
  removeEveryTablet,
  restoreHousehold,
  setOwnerPin,
} from './devices-helpers';

// The cart, put-away and item edits on a registered wall tablet against the emulators
// (docs/modules/devices/README.md, "Shopping on the tablet"; audit 3 SH3-7, SH3-8; OD-9): at
// 1263x818 (and 722 tall) "3 in the cart" opens the cart, each purchase has Not bought (face,
// Undo), Put away & clear opens the phone's put-away dialog (Household non-food unticked, so it
// is cleared without inventory) and applies as one face action with Undo; a row's "⋯" opens the
// item sheet: a quantity stepper, the name and the aisle (only what changed is sent), and Remove,
// each face with Undo.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');
const OWNER_UID = 'e2e-owner-uid';
const LIST_ID = 'tab-cart-e2e';
const LIST_NAME = '0 Tablet cart E2E';

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page; deviceId: string } | null = null;
const tabletPage = () => tablet!.page;
const list = () => householdRef.collection('shopping-lists').doc(LIST_ID);
const item = (id: string) => list().collection('items').doc(id);
const preferences = () => householdRef.collection('shopping-settings').doc('preferences');
const pantryNamed = async (name: string) => (await householdRef.collection('pantry-inventory').where('name', '==', name).get()).docs;
let savedPreferences: Record<string, unknown> | undefined;

const ITEMS: Array<[string, Record<string, unknown>]> = [
  ['bread', { name: 'E2E Cart Bread', quantity: 1, category: 'Bakery', status: 'needed' }],
  ['milk', { name: 'E2E Cart Milk', quantity: 2, category: 'Dairy', status: 'purchased', purchaseOpId: 'e2e-cart-p-milk' }],
  ['eggs', { name: 'E2E Cart Eggs', quantity: 1, category: 'Dairy', status: 'purchased', purchaseOpId: 'e2e-cart-p-eggs' }],
  ['towels', { name: 'E2E Cart Towels', quantity: 1, category: 'Household', status: 'purchased', purchaseOpId: 'e2e-cart-p-towels' }],
];
const seedItems = async () => {
  await householdRef.firestore.recursiveDelete(list().collection('items'));
  for (const [id, fields] of ITEMS) {
    await item(id).set({
      ...fields, nameKey: String(fields.name).toLowerCase(), addedByUid: OWNER_UID, createdAt: Timestamp.now(),
      ...(fields.status === 'purchased' ? { purchasedByUid: OWNER_UID, purchasedAt: Timestamp.now() } : {}),
    });
  }
};
const cleanPantry = async () => {
  for (const name of ['E2E Cart Milk', 'E2E Cart Eggs', 'E2E Cart Towels']) for (const doc of await pantryNamed(name)) await doc.ref.delete();
};
const statusOf = async (id: string) => (await item(id).get()).get('status');

const forget = async (page: Page) => {
  const done = page.getByTestId('tablet-done');
  if (await done.isVisible().catch(() => false)) await done.click();
};
const pick = async (page: Page, uid: string) => {
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await promptReady(page, 'who-is-here');
  await page.getByTestId(`who-person-${uid}`).click();
};
const openList = async (page: Page) => {
  await page.getByTestId('tablet-rail-shopping').click();
  await expect(page.getByTestId('tablet-view-shopping')).toBeVisible();
  await expect(page.getByRole('heading', { name: LIST_NAME })).toBeVisible({ timeout: 20_000 });
};

test.beforeAll(async () => {
  await prepareHousehold();
  await householdRef.firestore.recursiveDelete(list());
  await list().set({ name: LIST_NAME, type: 'Grocery', description: '', icon: 'ShoppingCart' });
  savedPreferences = (await preferences().get()).data();
  await preferences().set({ defaultGroceryListId: LIST_ID }, { merge: true });
  await cleanPantry();
  await seedItems();
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await householdRef.firestore.recursiveDelete(list()).catch(() => undefined);
  await cleanPantry().catch(() => undefined);
  if (savedPreferences) await preferences().set(savedPreferences).catch(() => undefined);
  else await preferences().delete().catch(() => undefined);
  await restoreHousehold();
});

test('setup: the owner sets a tablet PIN and pairs a Kitchen tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Cart tablet', 'Kitchen');
  const opened = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  const deviceId = await pairWithCode(opened.page, code);
  tablet = { ...opened, deviceId };
});

test('"3 in the cart" opens the cart: each purchase with its state, and Not bought (face) with Undo (SH3-7)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openList(page);
  const inCart = page.getByTestId('tablet-shopping-in-cart');
  await expect(inCart).toHaveText(/3 in the cart/);
  await inCart.click();
  const cart = page.getByTestId('tablet-cart');
  await expect(cart).toBeVisible();
  for (const id of ['milk', 'eggs', 'towels']) await expect(cart.getByTestId(`tablet-cart-state-${id}`)).toHaveText('Not put away yet');
  await expect(cart.getByTestId('tablet-cart-item-bread')).toHaveCount(0);
  await cart.getByTestId('tablet-cart-untick-eggs').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(() => statusOf('eggs'), { timeout: 15_000 }).toBe('needed');
  await expect(cart.getByTestId('tablet-cart-item-eggs')).toHaveCount(0);
  await expect(page.getByTestId('tablet-shopping-item-eggs')).toBeAttached();
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(() => statusOf('eggs'), { timeout: 15_000 }).toBe('purchased');
  expect((await item('eggs').get()).get('purchaseOpId')).toBe('e2e-cart-p-eggs');
  await page.keyboard.press('Escape');
});

test('Put away & clear opens the put-away dialog; non-food starts unticked; the cart is cleared, food goes on the shelves, and Undo puts it all back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  const page = tabletPage();
  await forget(page);
  await openList(page);
  await page.getByTestId('tablet-shopping-in-cart').click();
  await page.getByTestId('tablet-cart-put-away-clear').click();
  const dialog = page.getByRole('dialog', { name: 'Put away' });
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('tablet-cart')).toHaveCount(0);
  await expect(dialog.getByTestId('put-away-row-towels').getByRole('checkbox')).toHaveAttribute('aria-checked', 'false');
  await expect(dialog.getByTestId('put-away-row-milk').getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  // The action button is on screen at the wall size.
  const confirm = dialog.getByRole('button', { name: /^Put away & clear \(3 items\)$/ });
  await expect(confirm).toBeInViewport();
  await confirm.click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(async () => (await list().collection('items').where('status', '==', 'purchased').get()).size, { timeout: 15_000 }).toBe(0);
  await expect(dialog).toHaveCount(0);
  const milk = await pantryNamed('E2E Cart Milk');
  expect(milk.map((doc) => doc.get('packages'))).toEqual([2]);
  expect((await pantryNamed('E2E Cart Towels')).length).toBe(0);
  await expect(page.getByTestId('tablet-shopping-in-cart')).toHaveCount(0);
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(() => statusOf('milk'), { timeout: 15_000 }).toBe('purchased');
  await expect.poll(async () => (await pantryNamed('E2E Cart Milk')).length, { timeout: 15_000 }).toBe(0);
  expect(await statusOf('towels')).toBe('purchased');
  await expect(page.getByTestId('tablet-shopping-in-cart')).toHaveText(/3 in the cart/);
});

test('a row\'s ⋯ opens the item sheet: the stepper, name and aisle save as one face action with Undo; Remove with Undo (SH3-8)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  const page = tabletPage();
  await forget(page);
  await openList(page);
  await page.getByTestId('tablet-shopping-more-bread').click();
  const sheet = page.getByTestId('tablet-item-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('tablet-item-sheet-quantity')).toHaveText('1');
  await sheet.getByTestId('tablet-item-sheet-plus').click();
  await sheet.getByTestId('tablet-item-sheet-plus').click();
  await sheet.getByTestId('tablet-item-sheet-name').fill('e2e cart sourdough');
  await sheet.getByTestId('tablet-item-sheet-aisle-pantry').click();
  await sheet.getByTestId('tablet-item-sheet-save').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(async () => (await item('bread').get()).get('quantity'), { timeout: 15_000 }).toBe(3);
  const saved = (await item('bread').get()).data()!;
  expect([saved.name, saved.category, saved.categorySource, saved.editedByUid]).toEqual(['E2e cart sourdough', 'Pantry', 'manual', OWNER_UID]);
  await expect(sheet).toHaveCount(0);
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await item('bread').get()).get('quantity'), { timeout: 15_000 }).toBe(1);
  expect((await item('bread').get()).get('name')).toBe('E2E Cart Bread');

  // Remove (the owner has shopping.delete), with Undo.
  await page.getByTestId('tablet-shopping-more-bread').click();
  await sheet.getByTestId('tablet-item-sheet-remove').click();
  await expect.poll(async () => (await item('bread').get()).exists, { timeout: 15_000 }).toBe(false);
  await expect(page.getByTestId('tablet-shopping-item-bread')).toHaveCount(0);
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await item('bread').get()).exists, { timeout: 15_000 }).toBe(true);
  await expect(page.getByTestId('tablet-shopping-item-bread')).toBeVisible();
});

test('an item bought while its sheet is open says so instead of saving', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openList(page);
  await page.getByTestId('tablet-shopping-more-bread').click();
  await expect(page.getByTestId('tablet-item-sheet')).toBeVisible();
  await item('bread').update({ status: 'purchased', purchasedByUid: OWNER_UID, purchasedAt: Timestamp.now(), purchaseOpId: 'e2e-cart-p-bread' });
  await expect(page.getByTestId('tablet-item-sheet-gone')).toBeVisible();
  await page.keyboard.press('Escape');
  await item('bread').update({ status: 'needed', purchasedByUid: null, purchasedAt: null });
});

test('at 1263x722 the cart button, the cart and its put-away actions fit on screen', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.setViewportSize(TABLET_VIEWPORTS[1]);
  try {
    await openList(page);
    const inCart = page.getByTestId('tablet-shopping-in-cart');
    await inCart.scrollIntoViewIfNeeded();
    await inCart.click();
    await expect(page.getByTestId('tablet-cart')).toBeVisible();
    await expect(page.getByTestId('tablet-cart-put-away-clear')).toBeInViewport();
    await expect(page.getByTestId('tablet-cart-untick-milk')).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tablet-shopping-more-bread')).toBeVisible();
  } finally {
    await page.setViewportSize(TABLET_VIEWPORTS[0]);
  }
});
