import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

// S8a (SH-11a–c, SH-28c, SH-10g/h): the Shopping overview shows the household's
// Grocery list inline, grouped by aisle and tickable with Undo, with a large
// quick-add field, the pantry's expiring chips and "… is shopping · n left" when
// another session ticks; laid out for the wall tablet (1263 × 818 touch).
// "is shopping" compares the server's purchasedAt with now. A tick is a server operation
// (EH-23) stamped with the server clock, which the emulator run pins to `fixedNow`
// (HOMEHUB_TEST_NOW), so the session reading it runs at that instant too.
const projectId = 'demo-homehub-e2e';
const householdId = 'the-foxy-residence-e2e';
const adminApp = getApps().find((app) => app.name === 'shopping-overview-e2e')
  || initializeApp({ projectId }, 'shopping-overview-e2e');
const firestore = getFirestore(adminApp);
const household = firestore.collection('households').doc(householdId);
const lists = household.collection('shopping-lists');
const preferences = household.collection('shopping-settings').doc('preferences');
const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser is enough for data flows');

const LIST_ID = 'e2e-overview-groceries';
const LIST_NAME = 'E2E Overview';
const listRef = lists.doc(LIST_ID);
const items = listRef.collection('items');
const PANTRY_ID = 'e2e-overview-spinach';
/** A second Grocery list some tests add (removed in their own cleanup). */
const SECOND_ID = 'e2e-overview-second';

const SEED = [
  { id: 'ov-milk', name: 'E2E ov milk', category: 'Dairy' },
  { id: 'ov-bread', name: 'E2E ov bread', category: 'Bakery' },
  { id: 'ov-apples', name: 'E2E ov apples', category: 'Produce' },
  { id: 'ov-chips', name: 'E2E ov chips', category: 'Snacks' },
  { id: 'ov-cheese', name: 'E2E ov cheese', category: 'Dairy' },
];

/** A date-only day `days` from now (UTC): tomorrow is within the three-day horizon in any household zone. */
const dayFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
/** A Pantry v2 batch as the app writes it (`pantryBatchFields`). */
const pantryBatch = (packages: number, expiryDate: string) => ({
  name: 'E2E ov spinach', nameKey: 'e2e ov spinach', location: 'Fridge', unit: 'items',
  packages, packageSize: null, expiryDate, quantity: packages, schemaVersion: 2,
});
// One product, three batches: the chip names the soonest batch with packages left.
const PANTRY_BATCHES: Array<[string, ReturnType<typeof pantryBatch>]> = [
  [PANTRY_ID, pantryBatch(1, dayFromNow(1))],
  [`${PANTRY_ID}-used-up`, pantryBatch(0, dayFromNow(-1))],
  [`${PANTRY_ID}-later`, pantryBatch(1, dayFromNow(12))],
];

async function seed() {
  await firestore.recursiveDelete(listRef);
  await listRef.set({ name: LIST_NAME, description: '', icon: 'ShoppingCart', type: 'Grocery', color: 'tint-2' });
  await listRef.collection('config').doc('categories').set({ list: ['Produce', 'Bakery', 'Dairy', 'Snacks', 'Other'] });
  for (const item of SEED) {
    await items.doc(item.id).set({ name: item.name, quantity: 1, category: item.category, status: 'needed', createdAt: fixedNow });
  }
  // The overview shows this list whatever other Grocery lists exist.
  await preferences.set({ defaultGroceryListId: LIST_ID, updatedAt: FieldValue.serverTimestamp() });
  for (const [id, data] of PANTRY_BATCHES) await household.collection('pantry-inventory').doc(id).set(data);
}

// A scanned product whose photo was replaced in the Barcode Library (data URLs: no Storage needed).
const PHOTO_BARCODE = '0000000000017';
const libraryRef = household.collection('barcode-library').doc(PHOTO_BARCODE);
const STORED_PHOTO = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
const LIBRARY_PHOTO = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

async function cleanup() {
  await firestore.recursiveDelete(listRef);
  await libraryRef.delete();
  await preferences.delete();
  for (const [id] of PANTRY_BATCHES) await household.collection('pantry-inventory').doc(id).delete();
}

async function session(browser: Browser, options: { viewport?: { width: number; height: number }; hasTouch?: boolean } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL: 'http://127.0.0.1:9002',
    colorScheme: 'dark',
    storageState: 'playwright/.auth/e2e-owner.json',
    ...(options.viewport ? { viewport: options.viewport } : {}),
    ...(options.hasTouch ? { hasTouch: true } : {}),
  });
  return { context, page: await context.newPage() };
}

async function openOverview(page: Page) {
  await page.goto('/shopping');
  await expect(page.getByRole('heading', { name: 'Shopping Center', exact: true })).toBeVisible();
  const section = page.getByTestId('grocery-overview');
  await expect(section).toHaveAttribute('data-list-id', LIST_ID);
  await expect(section.locator('#item-needed-ov-milk')).toBeAttached();
  return section;
}

/** The page has no horizontal overflow, and `locator` lies inside the viewport without scrolling. */
async function expectFitsWithoutScrolling(page: Page, locators: Parameters<Page['locator']>[0][]) {
  const widths = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, y: window.scrollY }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.client);
  expect(widths.y).toBe(0);
  const viewport = page.viewportSize()!;
  for (const selector of locators) {
    const box = await page.locator(selector).first().boundingBox();
    expect(box, selector).not.toBeNull();
    expect(box!.y, selector).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height, selector).toBeLessThanOrEqual(viewport.height);
    expect(box!.x + box!.width, selector).toBeLessThanOrEqual(viewport.width);
  }
}

test.describe('shopping overview: the Grocery list on the overview', () => {
  test.beforeEach(async ({}, testInfo) => {
    if (testInfo.project.name === 'desktop-chromium') await seed();
  });
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.project.name === 'desktop-chromium') await cleanup();
  });

  test('needed items inline by aisle; tick with Undo; quick-add adds to the Grocery list', async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    const a = await session(browser);
    try {
      const section = await openOverview(a.page);
      // Grouped by aisle in the supermarket walk (the list has no edited order).
      await expect(section.getByTestId('overview-aisle').locator('h3')).toHaveText(['Produce', 'Bakery', 'Dairy', 'Snacks']);
      await expect(section.getByTestId('overview-aisle').filter({ hasText: 'Dairy' }).getByRole('checkbox')).toHaveCount(2);
      // Every list is still a card (nothing left the overview).
      await expect(a.page.getByRole('button', { name: `Open List: ${LIST_NAME}` })).toBeVisible();
      await expect(a.page.getByRole('button', { name: 'Open List: Weekly Groceries' })).toBeVisible();
      await expect(a.page.getByRole('button', { name: 'Create New List' })).toBeVisible();
      // The field never takes focus by itself (no keyboard on a touch screen until tapped).
      await expect(a.page.getByLabel(`Items to add to ${LIST_NAME}`)).not.toBeFocused();

      // Tick from the overview: the whole row, the same write and Undo as in the list.
      await section.getByText('E2E ov bread').click();
      await expect(section.locator('#item-needed-ov-bread')).toHaveCount(0);
      await expect.poll(async () => (await items.doc('ov-bread').get()).data()?.status).toBe('purchased');
      const ticked = (await items.doc('ov-bread').get()).data()!;
      expect(typeof ticked.purchaseOpId).toBe('string');
      await expect(a.page.getByTestId('undo-snackbar')).toContainText('E2E ov bread is in the cart');
      await a.page.getByRole('button', { name: 'Undo ticking E2E ov bread' }).click();
      await expect(section.locator('#item-needed-ov-bread')).toBeVisible();
      await expect.poll(async () => (await items.doc('ov-bread').get()).data()?.status).toBe('needed');
      // This device's own ticks never read as "someone is shopping".
      await expect(a.page.getByTestId('shopping-activity')).toHaveCount(0);

      // Quick add: the S2 save path into this Grocery list.
      const field = a.page.getByLabel(`Items to add to ${LIST_NAME}`);
      await field.fill('E2E ov jam, 2 E2E ov limes');
      await field.press('Enter');
      await expect(section.getByRole('checkbox', { name: /E2E ov jam/ })).toBeVisible();
      await expect(section.getByRole('checkbox', { name: /E2E ov limes/ })).toBeVisible();
      await expect(field).toHaveValue('');
      await expect.poll(async () => (await items.where('name', '==', 'E2E ov limes').get()).docs.map((doc) => doc.data().quantity)).toEqual([2]);

      // Opening the list from the overview shows the same list.
      await section.getByRole('button', { name: `Open ${LIST_NAME}` }).click();
      await expect(a.page).toHaveURL(new RegExp(`[?&]list=${LIST_ID}`));
      await expect(a.page.getByTestId('open-list').getByRole('heading', { name: LIST_NAME, exact: true })).toBeVisible();
    } finally {
      await a.context.close();
    }
  });

  test('another session ticking shows "… is shopping · n left" live', async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    const a = await session(browser);
    const b = await session(browser);
    try {
      await a.page.clock.setFixedTime(fixedNow);
      await openOverview(a.page);
      await b.page.goto(`/shopping?list=${LIST_ID}`);
      await expect(b.page.locator('#item-needed-ov-milk')).toBeVisible();
      await b.page.locator('#item-needed-ov-milk').click();
      await expect(b.page.locator('#item-needed-ov-milk')).toHaveCount(0);
      await b.page.locator('#item-needed-ov-apples').click();
      // Same member, another device: "You", with what is left (5 seeded, 2 ticked).
      const activity = a.page.getByTestId('shopping-activity');
      await expect(activity).toHaveText('You are shopping on another device · 3 left', { timeout: 15_000 });
      // Ticked elsewhere: gone from A's overview without a reload.
      await expect(a.page.locator('#item-needed-ov-milk')).toHaveCount(0);

      // Another member's ticks name them (written as that member's tick would be: own uid, the
      // server clock, a minute after this member's on the pinned clock).
      for (const id of ['ov-chips', 'ov-cheese']) {
        await items.doc(id).update({ status: 'purchased', purchasedByUid: 'e2e-admin-uid', purchasedAt: Timestamp.fromMillis(fixedNow.getTime() + 60_000), purchaseOpId: `admin-${id}` });
      }
      // Most recent shopper first (Morgan Admin's display name, first name only).
      await expect(activity).toHaveText('Morgan and You are shopping · 1 left', { timeout: 15_000 });
    } finally {
      await a.context.close();
      await b.context.close();
    }
  });

  test("rows show the Barcode Library's current photo, as in the open list", async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    await items.doc('ov-scanned').set({ name: 'E2E ov scanned', quantity: 1, category: 'Snacks', status: 'needed', createdAt: fixedNow, barcode: PHOTO_BARCODE, imageUrl: STORED_PHOTO });
    await libraryRef.set({ name: 'E2E ov scanned', imageUrl: LIBRARY_PHOTO });
    const a = await session(browser);
    try {
      const section = await openOverview(a.page);
      const photo = section.locator('[data-row-id="ov-scanned"] img');
      await expect(photo).toHaveAttribute('src', LIBRARY_PHOTO);
      // Replaced in the library: the overview row follows live, like the open list's row.
      await libraryRef.update({ imageUrl: STORED_PHOTO });
      await expect(photo).toHaveAttribute('src', STORED_PHOTO);
      await libraryRef.update({ imageUrl: LIBRARY_PHOTO });
      await expect(photo).toHaveAttribute('src', LIBRARY_PHOTO);
      await section.getByRole('button', { name: `Open ${LIST_NAME}` }).click();
      await expect(a.page.getByTestId('open-list').locator('[data-row-id="ov-scanned"] img')).toHaveAttribute('src', LIBRARY_PHOTO);
    } finally {
      await a.context.close();
    }
  });

  test("this device's own ticks are still its own after a reload (never \"another device\")", async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    const a = await session(browser);
    try {
      const section = await openOverview(a.page);
      await section.locator('#item-needed-ov-milk').click();
      await expect.poll(async () => (await items.doc('ov-milk').get()).data()?.purchasedAt).toBeTruthy();
      await section.locator('#item-needed-ov-apples').click();
      await expect.poll(async () => (await items.doc('ov-apples').get()).data()?.purchasedAt).toBeTruthy();
      await a.page.reload();
      await expect(a.page.getByTestId('grocery-overview').locator('#item-needed-ov-bread')).toBeVisible();
      await expect(a.page.getByTestId('shopping-activity')).toHaveCount(0);
    } finally {
      await a.context.close();
    }
  });

  test('an expiring chip opens the pantry on that item', async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    const a = await session(browser);
    try {
      await openOverview(a.page);
      // One chip for the product (not the used-up or later batch), not "expired".
      const chip = a.page.getByTestId('expiring-chips').getByRole('button', { name: /^E2E ov spinach, / });
      await expect(chip).toHaveCount(1);
      await expect(chip).not.toContainText('expired');
      await chip.click();
      await expect(a.page).toHaveURL(/[?&]tab=pantry/);
      // The soonest batch's edit dialog (as a tile tap opens it). While this modal is open
      // the page behind it is aria-hidden, so the tabs are checked once it is closed.
      const dialog = a.page.getByRole('dialog', { name: 'Edit Item' });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel('Item Name')).toHaveValue('E2E ov spinach');
      await a.page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(a.page.getByRole('tab', { name: 'Pantry Inventory' })).toHaveAttribute('aria-selected', 'true');
      await expect(a.page.getByRole('tabpanel', { name: 'Pantry Inventory' })).toBeVisible();
      // The chip was a step forward: Back returns to the overview, and the dialog stays closed.
      await a.page.goBack();
      await expect(a.page).not.toHaveURL(/[?&]tab=pantry/);
      await expect(a.page.getByRole('tab', { name: 'Shopping Lists' })).toHaveAttribute('aria-selected', 'true');
      await expect(a.page.getByTestId('grocery-overview')).toBeVisible();
      await expect(dialog).toHaveCount(0);
    } finally {
      await a.context.close();
    }
  });

  test('wall tablet (1263 × 818, touch): uses the width, nothing overflows, field and items visible without scrolling', async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    const a = await session(browser, { viewport: { width: 1263, height: 818 }, hasTouch: true });
    try {
      const section = await openOverview(a.page);
      await expectFitsWithoutScrolling(a.page, [
        `form[aria-label="Quick add to ${LIST_NAME}"]`,
        '[data-testid="grocery-overview"] [data-row-id]',
      ]);
      // The items flow in more than one column, and the lists sit beside them.
      const groupXs = await section.getByTestId('overview-aisle').evaluateAll((groups) => [...new Set(groups.map((group) => Math.round(group.getBoundingClientRect().left)))]);
      expect(groupXs.length).toBeGreaterThanOrEqual(2);
      const sectionBox = (await section.boundingBox())!;
      const cardBox = (await a.page.getByTestId(`list-card-${LIST_ID}`).boundingBox())!;
      expect(cardBox.x).toBeGreaterThanOrEqual(sectionBox.x + sectionBox.width - 1);
      // Rows are at least 44 px, 48 px on a coarse pointer. Whether Chromium reports
      // `(pointer: coarse)` under `hasTouch` is recorded, so a run shows which check ran.
      const coarse = await a.page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
      testInfo.annotations.push({ type: 'pointer', description: coarse ? 'coarse: 48 px row check ran' : 'fine: only the 44 px row check ran' });
      const row = (await section.locator('label[for="item-needed-ov-milk"]').boundingBox())!;
      expect(row.height).toBeGreaterThanOrEqual(coarse ? 48 : 44);
      // The other tablet sizes: Chrome with its URL bar, and the fullscreen upper bound.
      for (const size of [{ width: 1263, height: 722 }, { width: 1264, height: 843 }, { width: 1024, height: 768 }]) {
        await a.page.setViewportSize(size);
        await expectFitsWithoutScrolling(a.page, [`form[aria-label="Quick add to ${LIST_NAME}"]`, '[data-testid="grocery-overview"] [data-row-id]']);
      }
    } finally {
      await a.context.close();
    }
  });

  test('phone (390 × 844): one column, no overflow, every row reachable above the dock, the dock and Undo uncovered', async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    const a = await session(browser, { viewport: { width: 390, height: 844 }, hasTouch: true });
    try {
      // More rows than fit, so the card is taller than the screen and the dock is pinned
      // above the tab bar while rows pass under it (SH3-3: only then).
      for (let index = 0; index < 12; index += 1) {
        await items.doc(`ov-extra-${index}`).set({ name: `E2E ov extra ${index}`, quantity: 1, category: 'Snacks', status: 'needed', createdAt: fixedNow });
      }
      const section = await openOverview(a.page);
      await expect(section.locator('[data-row-id]')).toHaveCount(SEED.length + 12);
      await expect(section).toHaveAttribute('data-dock', 'sticky');
      const widths = await a.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      expect(widths.scroll).toBeLessThanOrEqual(widths.client);
      const groupXs = await section.getByTestId('overview-aisle').evaluateAll((groups) => [...new Set(groups.map((group) => Math.round(group.getBoundingClientRect().left)))]);
      expect(groupXs).toHaveLength(1);

      const form = a.page.getByRole('form', { name: `Quick add to ${LIST_NAME}` });
      const field = a.page.getByLabel(`Items to add to ${LIST_NAME}`);
      const viewport = a.page.viewportSize()!;
      /** Whether the centre of `selector`'s first match hit-tests to that element (nothing covers it). */
      const uncovered = (selector: string) => a.page.evaluate((target) => {
        const element = document.querySelector(target);
        if (!element) return false;
        const box = element.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return Boolean(hit && (hit === element || element.contains(hit)));
      }, selector);

      // Without scrolling, the dock is on screen, inside the viewport, and the tab bar's
      // raised button does not cover its field or its Add button.
      const dockAtStart = (await form.boundingBox())!;
      expect(dockAtStart.y + dockAtStart.height).toBeLessThanOrEqual(viewport.height);
      expect(await uncovered(`form[aria-label="Quick add to ${LIST_NAME}"] input`)).toBe(true);
      expect(await uncovered(`form[aria-label="Quick add to ${LIST_NAME}"] button[type="submit"]`)).toBe(true);

      // Every row, the last one included, can be brought fully into view above the dock.
      const ids = await section.locator('[data-row-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-row-id')!));
      for (const id of [ids[0], ids[Math.floor(ids.length / 2)], ids[ids.length - 1]]) {
        const rowSelector = `[data-testid="grocery-overview"] [data-row-id="${id}"]`;
        // As far as scrolling to the row allows (`block: 'end'` honours the rows' scroll margin).
        await a.page.locator(rowSelector).evaluate((row) => row.scrollIntoView({ block: 'end' }));
        const rowBox = (await a.page.locator(rowSelector).boundingBox())!;
        const dockBox = (await form.boundingBox())!;
        expect(rowBox.y, id).toBeGreaterThanOrEqual(0);
        expect(rowBox.y + rowBox.height, id).toBeLessThanOrEqual(dockBox.y + 1);
        expect(await uncovered(`${rowSelector} label`), id).toBe(true);
      }

      // A tick's Undo sits in the dock above the field, uncovered, and the dock stays in view.
      const last = ids[ids.length - 1];
      await section.locator(`[data-row-id="${last}"]`).evaluate((row) => row.scrollIntoView({ block: 'end' }));
      await section.locator(`[data-row-id="${last}"] label`).click();
      const undo = a.page.getByRole('button', { name: /^Undo ticking E2E ov/ });
      await expect(undo).toBeVisible();
      const undoBox = (await undo.boundingBox())!;
      const dockBox = (await form.boundingBox())!;
      expect(undoBox.y + undoBox.height).toBeLessThanOrEqual(dockBox.y + 1);
      expect(undoBox.y).toBeGreaterThanOrEqual(0);
      expect(await uncovered('[data-testid="undo-snackbar"] button[aria-label^="Undo ticking"]')).toBe(true);
      expect(dockBox.y + dockBox.height).toBeLessThanOrEqual(viewport.height);
      await undo.click();
      await expect(a.page.locator(`#item-needed-${last}`)).toBeAttached();
      await expect(field).toBeVisible();
    } finally {
      await a.context.close();
    }
  });

  test('phone (390 × 844), short card (SH3-2, SH3-3): with two Grocery lists the name stays on one line, and the field follows the rows instead of covering them', async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    // A second Grocery list brings the picker into the header (the case that squeezed the name).
    const other = lists.doc(SECOND_ID);
    await other.set({ name: 'E2E Costco Run', description: '', icon: 'ShoppingCart', type: 'Grocery' });
    const a = await session(browser, { viewport: { width: 390, height: 844 }, hasTouch: true });
    try {
      // Only three rows: the card is shorter than the screen.
      for (const id of ['ov-chips', 'ov-cheese']) await items.doc(id).delete();
      const section = await openOverview(a.page);
      await expect(section.locator('[data-row-id]')).toHaveCount(3);
      await expect(section.getByRole('combobox', { name: 'Grocery list shown here' })).toBeVisible();
      const widths = await a.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      expect(widths.scroll).toBeLessThanOrEqual(widths.client);

      // The title keeps its width (one line of text-xl, never a column of letters).
      const title = (await section.getByRole('heading', { name: LIST_NAME, level: 2 }).boundingBox())!;
      expect(title.width).toBeGreaterThanOrEqual(128);
      expect(title.height).toBeLessThan(40);
      // The picker and Open list wrap below the title instead.
      const controls = (await section.getByTestId('grocery-overview-controls').boundingBox())!;
      expect(controls.y).toBeGreaterThanOrEqual(title.y + title.height - 1);

      // No sticky dock on a short card: the field sits after the last row, and every row
      // hit-tests to itself without scrolling past the field first.
      await expect(section).toHaveAttribute('data-dock', 'static');
      const form = a.page.getByRole('form', { name: `Quick add to ${LIST_NAME}` });
      const formBox = (await form.boundingBox())!;
      const rowBoxes = await section.locator('[data-row-id]').evaluateAll((rows) => rows.map((row) => {
        const box = row.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return { bottom: box.bottom, uncovered: Boolean(hit && row.contains(hit)) };
      }));
      for (const row of rowBoxes) {
        expect(row.bottom).toBeLessThanOrEqual(formBox.y + 1);
      }
      // Scrolled to the top, the rows on screen are not under the field.
      expect(rowBoxes.filter((row) => row.bottom <= 844 - 100).every((row) => row.uncovered)).toBe(true);

      // A tick's Undo floats above the tab bar and its raised "+", uncovered and on screen.
      await section.locator('[data-row-id="ov-milk"] label').click();
      const undo = a.page.getByRole('button', { name: 'Undo ticking E2E ov milk' });
      await expect(undo).toBeVisible();
      const undoBox = (await undo.boundingBox())!;
      expect(undoBox.y + undoBox.height).toBeLessThanOrEqual(844);
      expect(await a.page.evaluate(() => {
        const button = document.querySelector('[data-testid="undo-snackbar"] button[aria-label^="Undo ticking"]');
        if (!button) return false;
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return Boolean(hit && button.contains(hit));
      })).toBe(true);
      await undo.click();
      await expect(section.locator('#item-needed-ov-milk')).toBeAttached();
    } finally {
      await a.context.close();
      await firestore.recursiveDelete(other);
    }
  });

  test('without a household default the overview shows the Grocery list used most recently, not the first by name; Make this the default saves it (SH3-15)', async ({ browser }, testInfo) => {
    desktopOnly(testInfo);
    await preferences.delete();
    // Alphabetically first, but used long ago.
    const other = lists.doc(SECOND_ID);
    await other.set({ name: 'A E2E Bulk Run', description: '', icon: 'ShoppingCart', type: 'Grocery' });
    await other.collection('items').doc('bulk-old').set({ name: 'E2E bulk rice', quantity: 1, category: 'Pantry', status: 'needed', createdAt: new Date('2020-01-01T00:00:00Z') });
    // Used just now (ahead of the clock, so no other seeded list is more recent).
    await items.doc('ov-fresh').set({ name: 'E2E ov fresh', quantity: 1, category: 'Produce', status: 'needed', createdAt: new Date(Date.now() + 10 * 60_000) });
    const a = await session(browser);
    try {
      const section = await openOverview(a.page);
      await expect(section.getByRole('combobox', { name: 'Grocery list shown here' })).toContainText(LIST_NAME);
      const makeDefault = section.getByRole('button', { name: 'Make this the default' });
      await expect(makeDefault).toBeVisible();
      await makeDefault.click();
      await expect.poll(async () => (await preferences.get()).data()?.defaultGroceryListId, { timeout: 10_000 }).toBe(LIST_ID);
      await expect(section.getByTestId('grocery-overview-default')).toHaveText('Household default');
    } finally {
      await a.context.close();
      await firestore.recursiveDelete(other);
    }
  });
});
