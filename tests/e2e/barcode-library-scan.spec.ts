import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

// S7 (BL-3, BL-9, BL-10, SH-33f, SH3-22, SH3-23, BL3-3): a scan in Add Item or
// Scan to tick opens the scan card (an unknown code is named on it and remembered
// with the add), Add never replaces an existing product, the photo is optional, a
// lookup outage is not "not found", and scanning a needed product on an open list
// ticks it with the list's Undo. The scanner is driven through
// its manual "Barcode number" field (the deterministic lookup fixtures).
const projectId = 'demo-homehub-e2e';
const householdId = 'the-foxy-residence-e2e';
const ownerUid = 'e2e-owner-uid';
const adminApp = getApps().find((app) => app.name === 'barcode-library-scan-e2e')
  || initializeApp({ projectId }, 'barcode-library-scan-e2e');
const firestore = getFirestore(adminApp);
const household = firestore.collection('households').doc(householdId);
const library = household.collection('barcode-library');
const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser is enough for data flows');

const LIST_ID = 'e2e-scan-list';
const listRef = household.collection('shopping-lists').doc(LIST_ID);
const UNKNOWN = '000000000404';
const TIMEOUT = '000000000408';
const JUICE = '008500001280';
const YOGURT = '009900045000';
const PEANUT_BAR = '005500000551';
// A checked UPC-A nobody knows (no lookup fixture), saved under its 13-digit form.
const NAMED = '008500002104';
const NAMED_ID = '0008500002104';

async function open(page: Page, path: string, heading: string) {
  await page.clock.setFixedTime(fixedNow);
  await page.goto(path);
  await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
}

async function scanWith(page: Page, opener: string, scannerName: string, barcode: string) {
  if (opener === 'Scan to tick') {
    // Scan to tick is in the open list's actions menu (S8b), top right, where the
    // top-right toasts of the previous scan may still sit over it: open the menu and
    // choose the item from the keyboard, which no toast can intercept.
    const menuButton = page.getByTestId('open-list').getByRole('button', { name: 'More list actions' });
    const item = page.getByRole('menu').getByRole('menuitem', { name: opener, exact: true });
    // Right after the previous scanner closes, focus is still being handed back to the menu
    // button, and an Enter pressed in that moment can be lost: press again until the menu is open.
    await expect(async () => {
      if (!(await item.isVisible())) {
        await menuButton.focus();
        await page.keyboard.press('Enter');
      }
      await expect(item).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await item.focus();
    await page.keyboard.press('Enter');
  } else {
    await page.getByRole('button', { name: opener, exact: true }).click();
  }
  const scanner = page.getByRole('dialog', { name: scannerName });
  await scanner.getByLabel('Barcode number').fill(barcode);
  await scanner.getByRole('button', { name: 'Use barcode' }).click();
}

/** Scans into Add Item's scanner (opening it unless it is still open): the scan card opens under the camera. */
async function scanIntoAddItem(page: Page, barcode: string) {
  const scanner = page.getByRole('dialog', { name: 'Scan Barcode' });
  if (!(await scanner.isVisible())) {
    await page.getByRole('button', { name: 'Add Item' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add Item to List' });
    await dialog.getByRole('button', { name: 'Scan Barcode' }).click();
  }
  await scanner.getByLabel('Barcode number').fill(barcode);
  await scanner.getByRole('button', { name: 'Use barcode' }).click();
  await expect(scanner.getByTestId('scan-card')).toBeVisible({ timeout: 15_000 });
  return scanner;
}

/** Closes the scanner and Add Item (the list behind them shows the waiting scans). */
async function closeDialogs(page: Page) {
  await expect(async () => {
    if ((await page.getByRole('dialog').count()) > 0) await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
}

/** Scans into Add Item and taps the card's Add to list (SH3-22). */
async function scanAndAdd(page: Page, barcode: string) {
  const scanner = await scanIntoAddItem(page, barcode);
  await scanner.getByTestId('scan-card-list').click();
  await expect(scanner.getByTestId('scan-card')).toHaveCount(0);
  return scanner;
}

test.describe('barcode library: save from a scan and scan to tick', () => {
  test.beforeEach(async ({}, testInfo) => {
    if (testInfo.project.name !== 'desktop-chromium') return;
    await firestore.recursiveDelete(listRef);
    await listRef.set({ name: 'E2E Scan', description: '', icon: 'ShoppingCart', type: 'Custom', color: 'tint-3' });
    await listRef.collection('config').doc('categories').set({ list: ['Drinks', 'Dairy', 'Other'] });
    await library.doc(UNKNOWN).delete();
  });
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.project.name !== 'desktop-chromium') return;
    await firestore.recursiveDelete(listRef);
    await library.doc(UNKNOWN).delete();
  });

  test('an unknown code is named on the scan card, added and remembered; the next scan knows it (SH3-23, BL3-3)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(NAMED_ID).delete();
    try {
      await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
      const scanner = await scanIntoAddItem(page, NAMED);
      await expect(scanner.getByTestId('scan-card-note')).toContainText('Nobody knows this barcode yet');
      // No separate "Save to library" step (BL3-3): the card's switch remembers it with the add.
      await expect(page.getByRole('link', { name: 'Save to library' })).toHaveCount(0);
      await expect(scanner.getByTestId('scan-card-remember')).toHaveAttribute('aria-checked', 'true');
      // A name is the only thing required.
      await scanner.getByTestId('scan-card-list').click();
      await expect(scanner.getByText('Give it a name first.')).toBeVisible();
      await scanner.getByTestId('scan-card-name').fill('E2E Mystery Tin');
      await scanner.getByTestId('scan-card-list').click();
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Mystery Tin').get()).docs
        .map((document) => [document.data().quantity, document.data().barcode]), { timeout: 15_000 })
        .toEqual([[1, NAMED_ID]]);
      // No aisle on the card, online: saved pending, then sorted by this phone's AI call as a typed add is.
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Mystery Tin').get()).docs[0]?.data().categorySource, { timeout: 15_000 })
        .toBe('ai');
      await expect.poll(async () => {
        const data = (await library.doc(NAMED_ID).get()).data();
        return data && [data.name, data.createdByUid];
      }, { timeout: 10_000 }).toEqual(['E2E Mystery Tin', ownerUid]);
      // The scanner kept scanning: the same product again is the household's now.
      await page.waitForTimeout(2_600);
      await scanIntoAddItem(page, NAMED);
      await expect(scanner.getByTestId('scan-card-source')).toContainText('From your library');
      await expect(scanner.getByTestId('scan-card-name')).toHaveValue('E2E Mystery Tin');
      await expect(scanner.getByTestId('scan-card-match')).toContainText('already on the list');
    } finally {
      await library.doc(NAMED_ID).delete();
    }
  });

  test('a repeat typed while the card is still sending (its photo uploading) is part of the add (SH3-22, BL3-1)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(NAMED_ID).delete();
    const slowUpload = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'POST') await new Promise((resolve) => setTimeout(resolve, 2_000));
      await route.continue();
    };
    try {
      await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
      const scanner = await scanIntoAddItem(page, NAMED);
      await scanner.getByTestId('scan-card-name').fill('E2E Photo Tin');
      const base64 = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const context = canvas.getContext('2d')!;
        context.fillStyle = '#c0392b';
        context.fillRect(0, 0, 64, 64);
        return canvas.toDataURL('image/png').split(',')[1];
      });
      await scanner.getByTestId('scan-card-photo-input').setInputFiles({ name: 'tin.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') });
      await page.route('http://127.0.0.1:9199/**', slowUpload);
      await scanner.getByTestId('scan-card-list').click();
      await expect(scanner.getByTestId('scan-card')).toBeVisible();
      await scanner.getByLabel('Barcode number').fill(NAMED);
      await scanner.getByRole('button', { name: 'Use barcode' }).click();
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Photo Tin').get()).docs
        .map((document) => document.data().quantity), { timeout: 15_000 })
        .toEqual([2]);
      await expect(scanner.getByTestId('scan-card')).toHaveCount(0);
    } finally {
      await page.unroute('http://127.0.0.1:9199/**', slowUpload);
      await library.doc(NAMED_ID).delete();
    }
  });

  test('a product typed twice while another card is open opens with both scans (BL3-1)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
    const scanner = await scanIntoAddItem(page, NAMED);
    await expect(scanner.getByTestId('scan-card-note')).toContainText('Nobody knows this barcode yet');
    for (let typed = 0; typed < 2; typed += 1) {
      await scanner.getByLabel('Barcode number').fill(JUICE);
      await scanner.getByRole('button', { name: 'Use barcode' }).click();
    }
    await scanner.getByTestId('scan-card-skip').click();
    await expect(scanner.getByTestId('scan-card-name')).not.toHaveValue('');
    await expect(scanner.getByTestId('scan-card-quantity')).toHaveText('2');
  });

  test('a repeat on a later card never changes an earlier card\'s add still sending (SH3-22, BL3-1)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(NAMED_ID).delete();
    const slowUpload = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'POST') await new Promise((resolve) => setTimeout(resolve, 8_000));
      await route.continue();
    };
    try {
      await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
      let scanner = await scanIntoAddItem(page, NAMED);
      await scanner.getByTestId('scan-card-name').fill('E2E Early Tin');
      const base64 = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const context = canvas.getContext('2d')!;
        context.fillStyle = '#2980b9';
        context.fillRect(0, 0, 64, 64);
        return canvas.toDataURL('image/png').split(',')[1];
      });
      await scanner.getByTestId('scan-card-photo-input').setInputFiles({ name: 'tin.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') });
      await page.route('http://127.0.0.1:9199/**', slowUpload);
      await scanner.getByTestId('scan-card-list').click();
      // The scanner closes and opens again while the photo still uploads; another product, typed twice.
      await closeDialogs(page);
      scanner = await scanIntoAddItem(page, JUICE);
      await scanner.getByLabel('Barcode number').fill(JUICE);
      await scanner.getByRole('button', { name: 'Use barcode' }).click();
      await expect(scanner.getByTestId('scan-card-quantity')).toHaveText('2');
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Early Tin').get()).docs
        .map((document) => document.data().quantity), { timeout: 20_000 })
        .toEqual([1]);
    } finally {
      await page.unroute('http://127.0.0.1:9199/**', slowUpload);
      await library.doc(NAMED_ID).delete();
    }
  });

  test('a scan still waiting when its scanner closed is dropped, never opened in a later scanner (SH3-22)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    const slowLookups = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'POST' && route.request().headers()['next-action']) await new Promise((resolve) => setTimeout(resolve, 4_000));
      await route.continue();
    };
    const openScanner = async () => {
      await page.getByRole('button', { name: 'Add Item' }).click();
      await page.getByRole('dialog', { name: 'Add Item to List' }).getByRole('button', { name: 'Scan Barcode' }).click();
      return page.getByRole('dialog', { name: 'Scan Barcode' });
    };
    const type = async (scanner: import('@playwright/test').Locator, code: string) => {
      await scanner.getByLabel('Barcode number').fill(code);
      await scanner.getByRole('button', { name: 'Use barcode' }).click();
    };
    try {
      await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
      await page.route('**/*', slowLookups);
      // A's lookup is slow; the scanner closes and opens again, B is scanned behind it, and that scanner closes too.
      await type(await openScanner(), NAMED);
      await closeDialogs(page);
      await type(await openScanner(), JUICE);
      await closeDialogs(page);
      await page.waitForTimeout(9_000);
      await page.unroute('**/*', slowLookups);
      const scanner = await openScanner();
      await expect(scanner.getByLabel('Barcode number')).toBeVisible();
      await page.waitForTimeout(1_500);
      await expect(scanner.getByTestId('scan-card')).toHaveCount(0);
    } finally {
      await page.unroute('**/*', slowLookups);
    }
  });

  test('Add never replaces an existing product: it offers to edit it (BL-3)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(UNKNOWN).set({ name: 'E2E Saved First', imageUrl: '', createdAt: fixedNow.toISOString() });
    // `?add=` opens the Add dialog at once, and a modal dialog hides the page heading from the
    // accessibility tree: wait for the dialog, not the heading.
    await page.clock.setFixedTime(fixedNow);
    await page.goto(`/library?add=${UNKNOWN}`);
    const dialog = page.getByRole('dialog', { name: 'Add New Library Item' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Product Name').fill('E2E Overwrite Attempt');
    await dialog.getByRole('button', { name: 'Save Item' }).click();
    await expect(dialog.getByRole('alert').filter({ hasText: 'already saved as E2E Saved First' })).toBeVisible();
    expect((await library.doc(UNKNOWN).get()).data()?.name).toBe('E2E Saved First');

    await dialog.getByRole('button', { name: 'Edit E2E Saved First' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit Library Item' });
    await edit.getByLabel('Product Name').fill('E2E Renamed');
    await edit.getByRole('button', { name: 'Save Item' }).click();
    await expect.poll(async () => (await library.doc(UNKNOWN).get()).data(), { timeout: 10_000 })
      .toMatchObject({ name: 'E2E Renamed', createdAt: fixedNow.toISOString() });
  });

  test('a deleted product can be restored with Undo (BL-4)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(UNKNOWN).set({ name: 'E2E Undo Me', imageUrl: '', createdAt: fixedNow.toISOString(), createdByUid: ownerUid });
    await open(page, '/library', 'Barcode Library');
    await page.getByRole('button', { name: 'Delete E2E Undo Me' }).click();
    await expect.poll(async () => (await library.doc(UNKNOWN).get()).exists, { timeout: 5_000 }).toBe(false);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(async () => (await library.doc(UNKNOWN).get()).data()?.name, { timeout: 5_000 }).toBe('E2E Undo Me');
    await expect(page.getByRole('article', { name: 'E2E Undo Me' })).toBeVisible();
  });

  test('a lookup that cannot answer opens the card to name by hand, not "not found" (BL-9, BL3-3)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
    const scanner = await scanIntoAddItem(page, TIMEOUT);
    // The card opens to be named by hand (BL3-3): never "not found".
    await expect(scanner.getByTestId('scan-card-note')).toContainText('Open Food Facts could not answer');
    await expect(scanner.getByTestId('scan-card-name')).toHaveValue('');
    await expect(page.getByText('Product not found')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Save to library' })).toHaveCount(0);
  });

  test('scanning a needed product ticks it with Undo; a product not on the list is offered as an Add (SH-33f)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    const juice = listRef.collection('items').doc('juice');
    await juice.set({ name: 'E2E Family Juice', quantity: 1, category: 'Drinks', status: 'needed', createdAt: fixedNow });
    // A second needed item, so ticking the juice does not complete the trip (that
    // opens the trip receipt over the list, as any last tick does).
    await listRef.collection('items').doc('tea').set({ name: 'E2E tea', quantity: 1, category: 'Other', status: 'needed', createdAt: fixedNow });
    await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
    await expect(page.getByRole('checkbox', { name: /E2E Family Juice/ })).toBeVisible();

    await scanWith(page, 'Scan to tick', 'Scan to tick', JUICE);
    await expect.poll(async () => (await juice.get()).data()?.status, { timeout: 10_000 }).toBe('purchased');
    expect((await juice.get()).data()?.purchasedByUid).toBe(ownerUid);
    await expect(page.getByTestId('undo-snackbar')).toContainText('E2E Family Juice is in the cart');
    await page.getByRole('button', { name: 'Undo ticking E2E Family Juice' }).click();
    await expect.poll(async () => (await juice.get()).data()?.status, { timeout: 10_000 }).toBe('needed');

    // Not on the list: the scan card, with Add to list highlighted, stays on the scanner (SH3-22).
    await scanWith(page, 'Scan to tick', 'Scan to tick', YOGURT);
    const scanner = page.getByRole('dialog', { name: 'Scan to tick' });
    await expect(scanner.getByTestId('scan-card-name')).toHaveValue('E2E Yogurt Multipack');
    await expect(scanner.getByTestId('scan-card-list')).toHaveClass(/bg-primary/);
    // Remember off: nothing is saved to the library.
    await scanner.getByTestId('scan-card-remember').click();
    await scanner.getByTestId('scan-card-list').click();
    await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Yogurt Multipack').get()).docs
      .map((document) => [document.data().quantity, document.data().size, document.data().sizeUnit, document.data().packCount, document.data().status]), { timeout: 15_000 })
      .toEqual([[1, 150, 'g', 3, 'needed']]);
    expect((await library.where('name', '==', 'E2E Yogurt Multipack').get()).size).toBe(0);
    await expect(scanner.getByTestId('scan-card')).toHaveCount(0);

    // An item added by scanning ticks on the next scan of the same code (the scanner kept scanning).
    await page.waitForTimeout(2_600);
    await scanner.getByLabel('Barcode number').fill(YOGURT);
    await scanner.getByRole('button', { name: 'Use barcode' }).click();
    await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Yogurt Multipack').get()).docs
      .map((document) => document.data().status), { timeout: 10_000 })
      .toEqual(['purchased']);
  });

  test('the card\'s Undo works with the scanner still open: the item and the remembered product go (SH3-22)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(JUICE).delete();
    try {
      await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
      const scanner = await scanIntoAddItem(page, JUICE);
      await scanner.getByTestId('scan-card-list').click();
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Family Juice').get()).size, { timeout: 15_000 }).toBe(1);
      await expect.poll(async () => (await library.doc(JUICE).get()).exists, { timeout: 10_000 }).toBe(true);
      const item = (await listRef.collection('items').where('name', '==', 'E2E Family Juice').get()).docs[0].data();
      expect(item.category).toBe('Drinks');
      await expect(scanner).toBeVisible();
      // The toast sits behind the modal scanner: the card's line carries the same Undo.
      await scanner.getByTestId('scan-card-undo').click();
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Family Juice').get()).size, { timeout: 15_000 }).toBe(0);
      await expect.poll(async () => (await library.doc(JUICE).get()).exists, { timeout: 10_000 }).toBe(false);
    } finally {
      await library.doc(JUICE).delete();
    }
  });

  test('on a phone the card\'s three buttons are on screen in Add Item\'s scanner and in Scan to tick (SH3-22)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
    const scanner = await scanIntoAddItem(page, JUICE);
    for (const id of ['scan-card-pantry', 'scan-card-list', 'scan-card-skip']) {
      await scanner.getByTestId(id).scrollIntoViewIfNeeded();
      await expect(scanner.getByTestId(id)).toBeInViewport({ ratio: 1 });
      expect((await scanner.getByTestId(id).boundingBox())!.height).toBeGreaterThanOrEqual(56);
    }
    await scanner.getByTestId('scan-card-skip').click();
    await expect(scanner.getByTestId('scan-card')).toHaveCount(0);
    await closeDialogs(page);
    await scanWith(page, 'Scan to tick', 'Scan to tick', YOGURT);
    const tick = page.getByRole('dialog', { name: 'Scan to tick' });
    await expect(tick.getByTestId('scan-card')).toBeVisible({ timeout: 15_000 });
    for (const id of ['scan-card-pantry', 'scan-card-list', 'scan-card-skip']) {
      await tick.getByTestId(id).scrollIntoViewIfNeeded();
      await expect(tick.getByTestId(id)).toBeInViewport({ ratio: 1 });
    }
    // Skip: nothing written, the scanner keeps scanning.
    await tick.getByTestId('scan-card-skip').click();
    await expect(tick.getByTestId('scan-card')).toHaveCount(0);
    await expect(tick.getByLabel('Barcode number')).toBeVisible();
    expect((await listRef.collection('items').get()).size).toBe(0);
  });

  test('a camera that cannot start says why over the camera area and moves focus to the number field (BL-6, BL-18)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    // BL3-2: a missing or refused camera is not an app error: no console error (no dev "Issue" badge).
    const consoleErrors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /Scanner/i.test(message.text())) consoleErrors.push(message.text());
    });
    // The test browser has no camera (or no permission): the denial or no-camera path.
    await page.clock.setFixedTime(fixedNow);
    await page.goto(`/library?add=${TIMEOUT}`);
    await page.getByRole('dialog', { name: 'Add New Library Item' }).getByRole('button', { name: 'Scan product barcode' }).click();
    const scanner = page.getByRole('dialog', { name: 'Scan Barcode' });
    await expect(scanner.getByTestId('scanner-camera-error')).toBeVisible({ timeout: 15_000 });
    // No aiming frame over an error, and the way on is the typed number.
    await expect(scanner.getByTestId('scanner-frame')).toHaveCount(0);
    await expect(scanner.getByLabel('Barcode number')).toBeFocused();
    await expect(scanner.getByTestId('scanner-status')).toHaveText(/type the barcode number instead/i);
    // One message, over the camera area: no toast repeats it.
    await expect(page.getByRole('region', { name: /^Notifications/ }).getByRole('status').filter({ hasText: /camera|scan/i })).toHaveCount(0);
    expect(consoleErrors).toEqual([]);
    // A typed code fills the form and focus moves on to the product name (BL-18).
    await scanner.getByLabel('Barcode number').fill(UNKNOWN);
    await scanner.getByRole('button', { name: 'Use barcode' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add New Library Item' });
    await expect(dialog.getByLabel('Barcode (UPC)')).toHaveValue(UNKNOWN);
    await expect(dialog.getByLabel('Product Name')).toBeFocused();
  });

  test('Add saves one normalised ID and refuses what is not a barcode (BL-12)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    const NORMALISED = '0036000291452';
    await library.doc(NORMALISED).delete();
    try {
      await page.clock.setFixedTime(fixedNow);
      await page.goto(`/library?add=${UNKNOWN}`);
      const dialog = page.getByRole('dialog', { name: 'Add New Library Item' });
      await dialog.getByLabel('Product Name').fill('E2E Normalised Beans');
      await dialog.getByLabel('Barcode (UPC)').fill('12345');
      await dialog.getByRole('button', { name: 'Save Item' }).click();
      await expect(dialog.getByText('Enter 6 to 32 digits.')).toBeVisible();
      // A UPC-A typed with spaces and hyphens is saved under its 13-digit form.
      await dialog.getByLabel('Barcode (UPC)').fill('0-36000 29145-2');
      await dialog.getByRole('button', { name: 'Save Item' }).click();
      await expect(dialog).toHaveCount(0);
      await expect.poll(async () => (await library.doc(NORMALISED).get()).data()?.name, { timeout: 10_000 }).toBe('E2E Normalised Beans');
    } finally {
      await library.doc(NORMALISED).delete();
    }
  });

  test('a product saved verbatim with spaces and hyphens (before BL-12) is found by Add, not duplicated', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    const LEGACY = '0-42100 00526-4';
    await library.doc(LEGACY).set({ name: 'E2E Legacy Spaced', imageUrl: '', createdAt: fixedNow.toISOString() });
    try {
      await page.clock.setFixedTime(fixedNow);
      await page.goto(`/library?add=${UNKNOWN}`);
      const dialog = page.getByRole('dialog', { name: 'Add New Library Item' });
      await dialog.getByLabel('Barcode (UPC)').fill(LEGACY);
      await dialog.getByLabel('Product Name').fill('E2E Duplicate Attempt');
      await dialog.getByRole('button', { name: 'Save Item' }).click();
      await expect(dialog.getByRole('alert').filter({ hasText: 'already saved as E2E Legacy Spaced' })).toBeVisible();
      expect((await library.doc('0042100005264').get()).exists).toBe(false);
    } finally {
      await library.doc(LEGACY).delete();
      await library.doc('0042100005264').delete();
    }
  });

  test('tapping a product opens its actions: Add to pantry and Add to list (BL-13)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    const name = 'E2E Sheet Tin';
    const pantry = household.collection('pantry-inventory');
    const cleanup = async () => {
      for (const entry of (await pantry.where('barcode', '==', UNKNOWN).get()).docs) await entry.ref.delete();
      for (const entry of (await firestore.collectionGroup('items').where('name', '==', name).get()).docs) {
        if (entry.ref.path.startsWith(`households/${householdId}/`)) await entry.ref.delete();
      }
    };
    await cleanup();
    await library.doc(UNKNOWN).set({ name, imageUrl: '', createdAt: fixedNow.toISOString(), createdByUid: ownerUid });
    try {
      await open(page, '/library', 'Barcode Library');
      await page.getByLabel('Search the library').fill('tin sheet');
      await page.getByRole('button', { name: `Open ${name}` }).click();
      const sheet = page.getByRole('dialog', { name });
      const pantryButton = sheet.getByRole('button', { name: 'Add to pantry' });
      const box = await pantryButton.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(48);
      await pantryButton.click();
      await expect.poll(async () => (await pantry.where('barcode', '==', UNKNOWN).get()).docs.map((entry) => [entry.data().name, entry.data().packages, entry.data().location]), { timeout: 10_000 })
        .toEqual([[name, 1, 'Pantry']]);

      await page.getByRole('button', { name: `Open ${name}` }).click();
      await sheet.getByRole('button', { name: 'Add to list' }).click();
      const added = async () => (await firestore.collectionGroup('items').where('name', '==', name).get()).docs
        .filter((entry) => entry.ref.path.startsWith(`households/${householdId}/`)).map((entry) => [entry.data().quantity, entry.data().status]);
      // One Grocery list (the seed's Weekly Groceries) adds at once; with several the sheet asks which.
      await expect(async () => {
        const which = sheet.getByText('Which list?');
        if (await which.isVisible()) await sheet.getByRole('button', { name: 'Weekly Groceries' }).click();
        expect(await added()).toEqual([[1, 'needed']]);
      }).toPass({ timeout: 15_000 });
    } finally {
      await cleanup();
      await library.doc(UNKNOWN).delete();
    }
  });

  test('an Open Food Facts find is remembered with its add, and the saved product then answers without the server (BL-19, BL3-3)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(JUICE).delete();
    try {
      await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
      const scanner = await scanIntoAddItem(page, JUICE);
      await expect(scanner.getByTestId('scan-card-source')).toContainText('Open Food Facts');
      await scanner.getByTestId('scan-card-list').click();
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Family Juice').get()).size, { timeout: 15_000 }).toBe(1);
      await expect.poll(async () => (await library.doc(JUICE).get()).data(), { timeout: 10_000 })
        .toMatchObject({ name: 'E2E Family Juice', createdByUid: ownerUid });

      // No server action can be reached (the lookup, and the scan's add itself): the saved
      // product still fills in, and its addition waits on this device (EH-23) until the
      // server can be reached, then reaches the list once.
      const shoppingPage = (url: URL) => url.pathname === '/shopping';
      await page.route(shoppingPage, async (route) => {
        if (route.request().method() === 'POST') await route.abort('failed');
        else await route.continue();
      });
      await page.waitForTimeout(2_600);
      await scanIntoAddItem(page, JUICE);
      await expect(scanner.getByTestId('scan-card-source')).toContainText('From your library');
      await scanner.getByTestId('scan-card-list').click();
      await closeDialogs(page);
      await expect(page.getByTestId('waiting-scans')).toContainText('E2E Family Juice', { timeout: 15_000 });
      // BL-23: that scan found the saved product, so it counts.
      await expect.poll(async () => (await library.doc(JUICE).get()).data()?.scanCount, { timeout: 10_000 }).toBe(1);
      await page.unroute(shoppingPage);
      // Later (the pinned clock moves past the retry's backoff), the page is opened again with the
      // server reachable: the waiting addition is sent with its opId and applies once.
      await page.clock.setFixedTime(new Date(fixedNow.getTime() + 10 * 60_000));
      await page.goto(`/shopping?list=${LIST_ID}`);
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Family Juice').get()).docs
        .map((document) => document.data().quantity), { timeout: 20_000 }).toEqual([2]);
      await expect(page.getByTestId('waiting-scans')).toHaveCount(0);
      await open(page, '/library', 'Barcode Library');
      await expect(page.getByRole('article', { name: 'E2E Family Juice' }).getByText('Scanned once')).toBeVisible();
    } finally {
      await library.doc(JUICE).delete();
    }
  });

  test('a saved product with a photo from an older source is still added by a scan, without that photo (EH-23)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(UNKNOWN).set({ name: 'E2E Legacy Photo', imageUrl: 'https://example.com/e2e-old-photo.jpg', createdAt: fixedNow.toISOString(), createdByUid: ownerUid });
    await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
    await scanAndAdd(page, UNKNOWN);
    await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Legacy Photo').get()).docs
      .map((document) => [document.data().quantity, document.data().imageUrl ?? null]), { timeout: 15_000 }).toEqual([[1, null]]);
    await expect(page.getByTestId('waiting-scans')).toHaveCount(0);
  });

  test('a scan waiting in one tab leaves its "Waiting to sync" line once another tab sends it (EH-23)', async ({ page, context }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(UNKNOWN).set({ name: 'E2E Two Tabs', imageUrl: '', createdAt: fixedNow.toISOString(), createdByUid: ownerUid });
    // This tab is offline (the browser says so, and its server calls could not get through
    // anyway): it never sends, so its scan waits on the device (shared IndexedDB) unsent. Not
    // a failed send instead: the pinned clock is shared by every tab of the context and does
    // not move, so a failed send's 5 s backoff would never end in the other tab either.
    await page.route((url) => url.pathname === '/shopping', async (route) => {
      if (route.request().method() === 'POST') await route.abort('failed');
      else await route.continue();
    });
    await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
    await page.evaluate(() => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }));
    await scanAndAdd(page, UNKNOWN);
    await closeDialogs(page);
    await expect(page.getByTestId('waiting-scans')).toContainText('E2E Two Tabs', { timeout: 15_000 });
    const waitingHere = () => page.evaluate(() => new Promise<Array<{ attempts: number }>>((resolve, reject) => {
      const request = indexedDB.open('homehub-personal');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const all = db.transaction('queue').objectStore('queue').getAll();
        all.onsuccess = () => { db.close(); resolve(all.result as Array<{ attempts: number }>); };
        all.onerror = () => { db.close(); reject(all.error); };
      };
    }));
    expect((await waitingHere()).map((entry) => entry.attempts)).toEqual([0]);
    // Another tab, online, sends it when it opens.
    const other = await context.newPage();
    try {
      await other.goto(`/shopping?list=${LIST_ID}`);
      await expect.poll(async () => (await listRef.collection('items').where('name', '==', 'E2E Two Tabs').get()).size, { timeout: 20_000 }).toBe(1);
      await expect(other.getByTestId('waiting-scans')).toHaveCount(0);
      // The first tab is told through the queue's broadcast, without a reload.
      await expect(page.getByTestId('waiting-scans')).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await other.close();
    }
  });

  test('signing out while a scan\'s send hangs removes the waiting scan at once, before sign-out finishes (EH-23)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(UNKNOWN).set({ name: 'E2E Sign Out', imageUrl: '', createdAt: fixedNow.toISOString(), createdByUid: ownerUid });
    // The scan's request is sent but never answered (a connection the browser does not report
    // as lost): its send holds the queue for up to 20 s.
    const shoppingPage = (url: URL) => url.pathname === '/shopping';
    await page.route(shoppingPage, async (route) => {
      if (route.request().method() !== 'POST') await route.continue();
    });
    try {
      await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
      await scanAndAdd(page, UNKNOWN);
      await closeDialogs(page);
      await expect(page.getByTestId('waiting-scans')).toContainText('E2E Sign Out', { timeout: 15_000 });
      await page.getByRole('button', { name: 'Account menu' }).click();
      await page.getByTestId('header-sign-out').click();
      await page.getByRole('alertdialog', { name: 'Sign out on this device?' }).getByRole('button', { name: 'Sign out' }).click();
      await expect(page.getByRole('button', { name: /sign in/i }).first()).toBeVisible({ timeout: 15_000 });
      const waitingOnDevice = () => page.evaluate(() => new Promise<number>((resolve, reject) => {
        const request = indexedDB.open('homehub-personal');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('queue')) { db.close(); resolve(0); return; }
          const count = db.transaction('queue').objectStore('queue').count();
          count.onsuccess = () => { db.close(); resolve(count.result); };
          count.onerror = () => { db.close(); reject(count.error); };
        };
      }));
      // Removed by the time sign-out is done, not after the hung request's 20 s limit.
      expect(await waitingOnDevice()).toBe(0);
    } finally {
      // The hung request is never answered: drop the route without waiting for it.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
    expect((await listRef.collection('items').where('name', '==', 'E2E Sign Out').get()).size).toBe(0);
  });

  test('allergens and Nutri-Score come with a saved product and show on its row and card (BL-22)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(PEANUT_BAR).delete();
    try {
      await open(page, `/shopping?list=${LIST_ID}`, 'Shopping Center');
      // Remembered with the add (BL3-3): the card shows the allergens and Nutri-Score first.
      const scanner = await scanIntoAddItem(page, PEANUT_BAR);
      await expect(scanner.getByTestId('scan-card').getByText('Contains: peanuts, milk')).toBeVisible();
      await scanner.getByTestId('scan-card-list').click();
      await closeDialogs(page);
      await expect.poll(async () => (await library.doc(PEANUT_BAR).get()).data(), { timeout: 10_000 })
        .toMatchObject({ name: 'E2E Peanut Bar', allergens: ['peanuts', 'milk'], nutriScore: 'd' });
      const row = page.getByTestId('open-list').getByText('Contains: peanuts, milk');
      await expect(row).toBeVisible({ timeout: 10_000 });
      await open(page, '/library', 'Barcode Library');
      await expect(page.getByRole('article', { name: 'E2E Peanut Bar' }).getByText('Nutri-Score D')).toBeVisible();
    } finally {
      await library.doc(PEANUT_BAR).delete();
    }
  });
});
