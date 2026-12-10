import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import {
  KID,
  OWNER_PIN,
  TABLET_VIEWPORTS,
  createDeviceCode,
  enterPin,
  householdRef,
  openTabletContext,
  pairWithCode,
  prepareHousehold,
  promptReady,
  removeEveryTablet,
  restoreHousehold,
  setOwnerPin,
} from './devices-helpers';

// The pantry on a registered wall tablet against the emulators (docs/modules/devices/README.md,
// "The pantry on the tablet"; audit 3 SH3-1, SH3-9, HP3-34; OD-9a): at 1263x818 (and 722 tall)
// Shopping's Pantry chip opens the three shelves, soonest expiry first, with the summary counts;
// Used one, Out of this and Tossed it are face actions with Undo, and Out of this asks before
// anything goes on a list (D-8); correct and delete ask for a PIN; the Use soon chips open the
// same sheet with "Open in pantry"; the dashboard's pantry link opens the view; Switch hands the
// tablet to someone else.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');
const OWNER_UID = 'e2e-owner-uid';
const LIST_ID = 'tab-pantry-e2e';
const LIST_NAME = '0 Tablet pantry E2E';

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page; deviceId: string } | null = null;
const tabletPage = () => tablet!.page;
const list = () => householdRef.collection('shopping-lists').doc(LIST_ID);
const preferences = () => householdRef.collection('shopping-settings').doc('preferences');
const stock = (id: string) => householdRef.collection('pantry-inventory').doc(id);
const itemsNamed = async (nameKey: string) => (await list().collection('items').where('nameKey', '==', nameKey).get()).docs;
let savedPreferences: Record<string, unknown> | undefined;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const STOCK: Array<[string, Record<string, unknown>]> = [
  ['e2e-pantry-milk', { name: 'E2E Pantry Milk', location: 'Fridge', unit: 'items', packages: 2, expiryDate: day(2) }],
  ['e2e-pantry-yogurt', { name: 'E2E Pantry Yogurt', location: 'Fridge', unit: 'items', packages: 1, expiryDate: day(-3) }],
  ['e2e-pantry-peas', { name: 'E2E Pantry Peas', location: 'Freezer', unit: 'items', packages: 1, expiryDate: null }],
  ['e2e-pantry-rice', { name: 'E2E Pantry Rice', location: 'Pantry', unit: 'items', packages: 3, expiryDate: null }],
];
const seedStock = async () => {
  for (const [id, fields] of STOCK) {
    await stock(id).set({ ...fields, nameKey: String(fields.name).toLowerCase(), packageSize: null, quantity: fields.packages, schemaVersion: 2, barcode: null, addedByUid: OWNER_UID });
  }
};
const packagesOf = async (id: string) => (await stock(id).get()).get('packages');

const forget = async (page: Page) => {
  const done = page.getByTestId('tablet-done');
  if (await done.isVisible().catch(() => false)) await done.click();
};
const pick = async (page: Page, uid: string) => {
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await promptReady(page, 'who-is-here');
  await page.getByTestId(`who-person-${uid}`).click();
};
/** A PIN action right after another for the same person: the unlock may still be open (2 idle minutes). */
const pinIfAsked = async (page: Page) => {
  if (await page.getByTestId('pin-pad').waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) await enterPin(page, OWNER_PIN);
};
/**
 * The Undo of one action's own toast. Toasts of earlier actions can still be on screen (each
 * Undo lasts 10 s; a shopping add and a pantry action are separate toasts), so the first Undo
 * on the page is not necessarily this action's: in CI the previous test's "Add to list" Undo
 * was still showing when Tossed it ran, and `.first()` took the add back instead.
 */
const undoFor = (page: Page, message: RegExp) => page.locator('[data-tablet-toasts] li').filter({ hasText: message }).getByTestId('tablet-undo');
const product = (page: Page, name: string) => page.getByTestId('tablet-pantry-product').filter({ hasText: name });

const openPantry = async (page: Page) => {
  await page.getByTestId('tablet-rail-shopping').click();
  await expect(page.getByTestId('tablet-view-shopping')).toBeVisible();
  // The rail opens the list view (also from the Pantry view); wait for it before the chip, which toggles.
  await expect(page.getByTestId('tablet-shopping-add-input')).toBeVisible({ timeout: 20_000 });
  const chip = page.getByTestId('tablet-shopping-pantry');
  await expect(chip).not.toHaveAttribute('aria-current', 'true');
  await chip.click();
  await expect(page.getByTestId('tablet-pantry')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Pantry', level: 1 })).toBeVisible();
};

test.beforeAll(async () => {
  await prepareHousehold();
  await householdRef.firestore.recursiveDelete(list());
  await list().set({ name: LIST_NAME, type: 'Grocery', description: '', icon: 'ShoppingCart' });
  savedPreferences = (await preferences().get()).data();
  await preferences().set({ defaultGroceryListId: LIST_ID }, { merge: true });
  await seedStock();
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await householdRef.firestore.recursiveDelete(list()).catch(() => undefined);
  for (const [id] of STOCK) await stock(id).delete().catch(() => undefined);
  if (savedPreferences) await preferences().set(savedPreferences).catch(() => undefined);
  else await preferences().delete().catch(() => undefined);
  await restoreHousehold();
});

test('setup: the owner sets a tablet PIN and pairs a Kitchen tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Pantry tablet', 'Kitchen');
  const opened = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  const deviceId = await pairWithCode(opened.page, code);
  tablet = { ...opened, deviceId };
});

test('the Pantry chip opens three shelves, soonest expiry first, with the summary counts, search and a compact list (SH3-1)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openPantry(page);
  for (const shelf of ['fridge', 'freezer', 'pantry']) await expect(page.getByTestId(`tablet-pantry-shelf-${shelf}`)).toBeVisible();
  const fridge = page.getByTestId('tablet-pantry-shelf-fridge');
  await expect(product(page, 'E2E Pantry Yogurt')).toContainText('Expired');
  // Yogurt (expired) is above Milk (in two days) on the fridge shelf.
  const names = await fridge.getByTestId('tablet-pantry-product').allTextContents();
  expect(names.findIndex((text) => text.includes('E2E Pantry Yogurt'))).toBeLessThan(names.findIndex((text) => text.includes('E2E Pantry Milk')));
  await expect(page.getByTestId('tablet-pantry-shelf-freezer')).toContainText('E2E Pantry Peas');
  await expect(page.getByTestId('tablet-pantry-shelf-pantry')).toContainText('E2E Pantry Rice');
  for (const chip of ['all', 'soon', 'low']) await expect(page.getByTestId(`tablet-pantry-summary-${chip}`)).toBeVisible();
  // Use soon filters to what needs using.
  await page.getByTestId('tablet-pantry-summary-soon').click();
  await expect(product(page, 'E2E Pantry Yogurt')).toBeVisible();
  await expect(product(page, 'E2E Pantry Rice')).toHaveCount(0);
  await page.getByTestId('tablet-pantry-summary-soon').click();
  // Search.
  await page.getByTestId('tablet-pantry-search').fill('pantry peas');
  await expect(product(page, 'E2E Pantry Peas')).toBeVisible();
  await expect(product(page, 'E2E Pantry Milk')).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear the search' }).click();
  // The compact list, kept on this tablet.
  await page.getByTestId('tablet-pantry-layout-list').click();
  await expect(page.getByTestId('tablet-pantry-layout-list')).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => localStorage.getItem('homehub.tablet.pantryLayout'))).toBe('list');
  await page.getByTestId('tablet-pantry-layout-cards').click();
  // No sideways scroll at the wall size.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});


test('Cook something by the Use soon chips and the Pantry view\'s What can I cook? make a recipe as the face chosen, from stock that has not expired (SH3-24, OD-5)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  const day = new Date().toISOString().slice(0, 10);
  const usage = householdRef.firestore.collection('aiUsage');
  const count = async (id: string) => ((await usage.doc(id).get()).get('count') as number | undefined) ?? 0;
  const before = await count(`user_${OWNER_UID}_${day}`);
  await page.getByTestId('tablet-rail-shopping').click();
  await expect(page.getByTestId('tablet-shopping-add-input')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('tablet-shopping-cook').click();
  await pick(page, OWNER_UID);
  const card = page.getByTestId('tablet-recipe-card');
  await expect(card).toBeVisible({ timeout: 20_000 });
  // The server reads the pantry, soonest expiry first (the milk, in two days, leads); the expired yogurt is left out.
  await expect(page.getByTestId('tablet-recipe')).toContainText('E2E Pantry Milk');
  await expect(page.getByTestId('tablet-recipe')).not.toContainText('Yogurt');
  expect(await count(`user_${OWNER_UID}_${day}`)).toBeGreaterThan(before);
  expect(await count(`tablet_${householdRef.id}_${day}`)).toBeGreaterThanOrEqual(1);
  // A missing ingredient goes onto the list by the ordinary add, credited to the same face; a
  // double tap adds it once (Codex #376: one pending add per ingredient).
  await page.getByTestId('tablet-recipe-needed').filter({ hasText: 'salt' }).getByTestId('tablet-recipe-add').dblclick();
  await expect.poll(async () => (await itemsNamed('salt')).map((doc) => doc.get('addedByUid')), { timeout: 15_000 }).toEqual([OWNER_UID]);
  await expect(page.getByTestId('tablet-recipe-needed').filter({ hasText: 'salt' })).toContainText('On the list');
  expect((await itemsNamed('salt')).map((doc) => doc.get('quantity'))).toEqual([1]);
  // Undone, the ingredient is off the list and its Add button comes back (Codex #376). The click
  // is dispatched on the toast's Undo so the recipe stays open, as it does when a queued add is
  // dropped at sync (a real tap outside the dialog also closes it).
  await undoFor(page, /salt/i).dispatchEvent('click');
  await expect.poll(async () => (await itemsNamed('salt')).length, { timeout: 15_000 }).toBe(0);
  await expect(page.getByTestId('tablet-recipe-needed').filter({ hasText: 'salt' }).getByTestId('tablet-recipe-add')).toBeEnabled();
  await expect(page.getByTestId('tablet-recipe-needed').filter({ hasText: 'salt' })).not.toContainText('On the list');
  // Back closes the recipe and stays on the page (Codex #376).
  const path = new URL(page.url()).pathname;
  await page.goBack();
  await expect(page.getByTestId('tablet-recipe')).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe(path);
  for (const doc of await itemsNamed('salt')) await doc.ref.delete();
  // The Pantry view's "What can I cook?": the face is still remembered.
  await openPantry(page);
  await page.getByTestId('tablet-pantry-cook').click();
  await expect(page.getByTestId('tablet-recipe-card')).toBeVisible({ timeout: 20_000 });
  expect(await count(`user_${OWNER_UID}_${day}`)).toBeGreaterThan(before + 1);
  await page.keyboard.press('Escape');
  await forget(page);
});
test('Used one takes a package for the face chosen (no PIN); Undo puts it back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openPantry(page);
  await product(page, 'E2E Pantry Milk').getByRole('button', { name: 'Used one E2E Pantry Milk' }).click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(() => packagesOf('e2e-pantry-milk'), { timeout: 15_000 }).toBe(1);
  expect((await stock('e2e-pantry-milk').get()).get('updatedByUid')).toBe(OWNER_UID);
  await undoFor(page, /Used one E2E Pantry Milk/).click();
  await expect.poll(() => packagesOf('e2e-pantry-milk'), { timeout: 15_000 }).toBe(2);
  // +1 for the face remembered.
  await product(page, 'E2E Pantry Milk').getByRole('button', { name: 'One more E2E Pantry Milk' }).click();
  await expect.poll(() => packagesOf('e2e-pantry-milk'), { timeout: 15_000 }).toBe(3);
  await undoFor(page, /One more E2E Pantry Milk/).click();
  await expect.poll(() => packagesOf('e2e-pantry-milk'), { timeout: 15_000 }).toBe(2);
});

test('Out of this empties the product with Undo, then asks before adding to the list (D-8)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openPantry(page);
  const outOf = async (asked: boolean) => {
    await product(page, 'E2E Pantry Peas').getByRole('button', { name: 'More for E2E Pantry Peas' }).click();
    await expect(page.getByTestId('tablet-pantry-sheet')).toBeVisible();
    await page.getByTestId('tablet-pantry-sheet-out').click();
    if (asked) await pick(page, OWNER_UID);
    await expect.poll(() => packagesOf('e2e-pantry-peas'), { timeout: 15_000 }).toBe(0);
  };
  await outOf(true);
  // The document is kept (deleting is PIN level), and nothing went on a list without the tap.
  expect((await stock('e2e-pantry-peas').get()).exists).toBe(true);
  await expect(page.getByTestId('tablet-pantry-ask')).toContainText(`Add to ${LIST_NAME}?`);
  expect((await itemsNamed('e2e pantry peas')).length).toBe(0);
  // Undo brings the package back and withdraws the question.
  await undoFor(page, /Out of E2E Pantry Peas/).click();
  await expect.poll(() => packagesOf('e2e-pantry-peas'), { timeout: 15_000 }).toBe(1);
  await expect(page.getByTestId('tablet-pantry-ask')).toHaveCount(0);
  await expect(product(page, 'E2E Pantry Peas')).toBeVisible();
  // The face is remembered now.
  await outOf(false);
  await page.getByTestId('tablet-pantry-ask-add').click();
  await expect.poll(async () => (await itemsNamed('e2e pantry peas')).length, { timeout: 15_000 }).toBe(1);
  expect((await itemsNamed('e2e pantry peas'))[0].get('addedByUid')).toBe(OWNER_UID);
});

test('a Use soon chip opens the sheet: Tossed it with Undo, and Open in pantry brings the product into view (SH3-9)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openPantry(page);
  // Back to the list: the Pantry chip toggles.
  await page.getByTestId('tablet-shopping-pantry').click();
  await expect(page.getByRole('heading', { name: LIST_NAME })).toBeVisible({ timeout: 20_000 });
  const chip = page.getByTestId('tablet-shopping-expiring-chip').filter({ hasText: 'E2E Pantry Yogurt' });
  await chip.click();
  await expect(page.getByTestId('tablet-pantry-sheet')).toBeVisible();
  await page.getByTestId('tablet-pantry-sheet-toss').click();
  await pick(page, OWNER_UID);
  await expect.poll(() => packagesOf('e2e-pantry-yogurt'), { timeout: 15_000 }).toBe(0);
  await undoFor(page, /Logged E2E Pantry Yogurt as thrown away/).click();
  await expect.poll(() => packagesOf('e2e-pantry-yogurt'), { timeout: 15_000 }).toBe(1);
  // Only the toss was taken back: the peas added to the list in the test before are still there.
  expect((await itemsNamed('e2e pantry peas')).length).toBe(1);
  await chip.click();
  await page.getByTestId('tablet-pantry-sheet-open').click();
  await expect(page.getByTestId('tablet-pantry')).toBeVisible();
  const focused = page.locator('[data-testid="tablet-pantry-product"][data-focused="true"]');
  await expect(focused).toContainText('E2E Pantry Yogurt');
  await expect(focused).toBeInViewport();
});

test('correct and delete ask for a PIN; delete removes every batch of the product', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  const page = tabletPage();
  await forget(page);
  await openPantry(page);
  await product(page, 'E2E Pantry Milk').getByRole('button', { name: 'More for E2E Pantry Milk' }).click();
  await page.getByTestId('tablet-pantry-sheet-edit').click();
  await page.getByTestId('tablet-pantry-edit-packages').fill('5');
  await page.getByTestId('tablet-pantry-edit-save').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toBeVisible();
  await enterPin(page, OWNER_PIN);
  await expect.poll(() => packagesOf('e2e-pantry-milk'), { timeout: 15_000 }).toBe(5);
  await expect(page.getByTestId('tablet-pantry-sheet')).toHaveCount(0);
  await product(page, 'E2E Pantry Rice').getByRole('button', { name: 'More for E2E Pantry Rice' }).click();
  await page.getByTestId('tablet-pantry-sheet-delete').click();
  await page.getByTestId('tablet-pantry-delete-confirm').click();
  // The owner is still remembered; the PIN unlock may still be open.
  await expect(page.getByTestId('who-is-here')).toHaveCount(0);
  await pinIfAsked(page);
  await expect.poll(async () => (await stock('e2e-pantry-rice').get()).exists, { timeout: 15_000 }).toBe(false);
  await expect(product(page, 'E2E Pantry Rice')).toHaveCount(0);
});

test('Correct keeps another member\'s change to a field left alone, and never moves to another batch (Codex #349)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  const page = tabletPage();
  const second = stock('e2e-pantry-milk-2');
  await second.set({ name: 'E2E Pantry Milk', nameKey: 'e2e pantry milk', location: 'Fridge', unit: 'items', packages: 1, packageSize: null, quantity: 1, expiryDate: day(9), schemaVersion: 2, barcode: null, addedByUid: OWNER_UID });
  try {
    await forget(page);
    await openPantry(page);
    // The soonest batch (5, in two days) is the one Correct opens.
    await product(page, 'E2E Pantry Milk').getByRole('button', { name: 'More for E2E Pantry Milk' }).click();
    await page.getByTestId('tablet-pantry-sheet-edit').click();
    await expect(page.getByTestId('tablet-pantry-edit-packages')).toHaveValue('5');
    // Another member uses one on a phone while the form is open; only the expiry is edited here.
    await stock('e2e-pantry-milk').update({ packages: 4, quantity: 4 });
    await expect(product(page, 'E2E Pantry Milk')).toContainText('4');
    await page.getByTestId('tablet-pantry-edit-expiry').fill(day(5));
    await page.getByTestId('tablet-pantry-edit-save').click();
    await pick(page, OWNER_UID);
    await expect(page.getByTestId('pin-pad')).toBeVisible();
    await enterPin(page, OWNER_PIN);
    await expect.poll(async () => (await stock('e2e-pantry-milk').get()).get('expiryDate'), { timeout: 15_000 }).toBe(day(5));
    expect(await packagesOf('e2e-pantry-milk')).toBe(4);
    expect(await packagesOf('e2e-pantry-milk-2')).toBe(1);
    // The batch being corrected is removed meanwhile: the form says so and never switches to the other batch.
    await product(page, 'E2E Pantry Milk').getByRole('button', { name: 'More for E2E Pantry Milk' }).click();
    await page.getByTestId('tablet-pantry-sheet-edit').click();
    await expect(page.getByTestId('tablet-pantry-edit-packages')).toHaveValue('4');
    await stock('e2e-pantry-milk').update({ packages: 0, quantity: 0 });
    await expect(page.getByTestId('tablet-pantry-edit-gone')).toBeVisible();
    await expect(page.getByTestId('tablet-pantry-edit')).toHaveCount(0);
    expect((await second.get()).get('expiryDate')).toBe(day(9));
    await page.keyboard.press('Escape');
    await stock('e2e-pantry-milk').update({ packages: 4, quantity: 4 });
  } finally {
    await second.delete().catch(() => undefined);
  }
});

test('Restock one in a Use soon sheet adds to the batch the sheet shows, even when an earlier batch arrives (Codex #349)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const earlier = stock('e2e-pantry-yogurt-0');
  try {
    await forget(page);
    await openPantry(page);
    await page.getByTestId('tablet-shopping-pantry').click();
    await expect(page.getByRole('heading', { name: LIST_NAME })).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('tablet-shopping-expiring-chip').filter({ hasText: 'E2E Pantry Yogurt' }).click();
    await expect(page.getByTestId('tablet-pantry-sheet')).toBeVisible();
    // Another member puts an earlier-expiring batch of the same product in while the sheet is open.
    await earlier.set({ name: 'E2E Pantry Yogurt', nameKey: 'e2e pantry yogurt', location: 'Fridge', unit: 'items', packages: 1, packageSize: null, quantity: 1, expiryDate: day(-6), schemaVersion: 2, barcode: null, addedByUid: OWNER_UID });
    await expect(page.getByTestId('tablet-pantry-sheet-batch')).toContainText('2 batches');
    await page.getByTestId('tablet-pantry-sheet-restock').click();
    await pick(page, OWNER_UID);
    await expect.poll(() => packagesOf('e2e-pantry-yogurt'), { timeout: 15_000 }).toBe(2);
    expect(await packagesOf('e2e-pantry-yogurt-0')).toBe(1);
    await undoFor(page, /One more E2E Pantry Yogurt/).click();
    await expect.poll(() => packagesOf('e2e-pantry-yogurt'), { timeout: 15_000 }).toBe(1);
  } finally {
    await earlier.delete().catch(() => undefined);
  }
});

test('at 1263x722 the summary, search and the first products are on screen', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.setViewportSize(TABLET_VIEWPORTS[1]);
  try {
    await openPantry(page);
    await expect(page.getByTestId('tablet-pantry-summary-soon')).toBeInViewport();
    await expect(page.getByTestId('tablet-pantry-search')).toBeInViewport();
    await expect(page.getByTestId('tablet-pantry-shelf-fridge').getByTestId('tablet-pantry-product').first()).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    await page.setViewportSize(TABLET_VIEWPORTS[0]);
  }
});

test("the dashboard's pantry link opens the Pantry view with what expires first in view (HP3-34)", async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByTestId('tablet-view-home')).toBeVisible();
  // The house's fridge links to the pantry (PANTRY_HREF).
  const link = page.getByTestId('house-fridge');
  await expect(link).toBeVisible({ timeout: 20_000 });
  await link.click();
  await expect(page.getByTestId('tablet-pantry')).toBeVisible({ timeout: 20_000 });
  await expect(product(page, 'E2E Pantry Yogurt')).toBeInViewport();
});

test('Switch hands the tablet to someone else without Done first (OD-9a)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openPantry(page);
  await product(page, 'E2E Pantry Milk').getByRole('button', { name: 'Used one E2E Pantry Milk' }).click();
  await pick(page, OWNER_UID);
  await expect.poll(() => packagesOf('e2e-pantry-milk'), { timeout: 15_000 }).toBe(3);
  await expect(page.getByTestId('tablet-switch')).toBeVisible();
  await page.getByTestId('tablet-switch').click();
  await pick(page, KID.uid);
  await expect(page.getByTestId('tablet-acting')).toContainText('Mia');
  await forget(page);
});
