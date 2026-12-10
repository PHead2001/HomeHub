import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { Timestamp } from 'firebase-admin/firestore';
import sharp from 'sharp';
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

// Shopping on a registered wall tablet against the emulators (docs/modules/devices/README.md,
// "Shopping on the tablet"; audit HP-33, HP-36, SH-11, SH-28; WT-6a, WT-11, WT-18c, WT-20): at
// 1263x818 the Shopping view is kitchen mode: the list's needed items by aisle with who added
// each ("Alex added · 2d"), a big quick add whose items are credited to the face chosen in
// "Who's here?" with the tablet recorded (never the points PIN) and taken back by Undo; a
// one-tap tick with Undo; "Mia is shopping · N left" while a member ticks elsewhere; the
// dashboard's Shopping tile ticks for a face too; the section switched off leaves the rail.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');
const OWNER_UID = 'e2e-owner-uid';
// Named to sort first, so the dashboard tile's first rows are this list's.
const LIST_ID = 'tab-kitchen-e2e';
const LIST_NAME = '0 Tablet kitchen E2E';

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page; deviceId: string } | null = null;
const tabletPage = () => tablet!.page;
const list = () => householdRef.collection('shopping-lists').doc(LIST_ID);
const item = (id: string) => list().collection('items').doc(id);
const itemsNamed = async (nameKey: string) => (await list().collection('items').where('nameKey', '==', nameKey).get()).docs;

const seedItem = (id: string, name: string, fields: Record<string, unknown> = {}) => item(id).set({
  name, nameKey: name.toLowerCase(), quantity: 1, category: 'Produce', categorySource: 'manual', status: 'needed', addedByUid: OWNER_UID,
  createdAt: Timestamp.fromMillis(Date.now() - 2 * 86_400_000 - 60_000), ...fields,
});

const forget = async (page: Page) => {
  const done = page.getByTestId('tablet-done');
  if (await done.isVisible().catch(() => false)) await done.click();
};

const pick = async (page: Page, uid: string) => {
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await promptReady(page, 'who-is-here');
  await page.getByTestId(`who-person-${uid}`).click();
};

const openKitchen = async (page: Page) => {
  await page.getByTestId('tablet-rail-shopping').click();
  await expect(page.getByTestId('tablet-view-shopping')).toBeVisible();
  // Wait until the view has chosen a list (without a default it may be another Grocery
  // list used more recently, SH3-15), then switch to this spec's list if it is not shown.
  await expect(page.getByTestId('tablet-shopping-add-input')).toBeVisible({ timeout: 20_000 });
  if (!(await page.getByRole('heading', { name: LIST_NAME }).isVisible().catch(() => false))) {
    await page.getByTestId(`tablet-shopping-list-${LIST_ID}`).click();
  }
  await expect(page.getByRole('heading', { name: LIST_NAME })).toBeVisible({ timeout: 20_000 });
};

test.beforeAll(async () => {
  await prepareHousehold();
  // Shopping never asks for the points PIN (WT-22d), even with it set to Everyone.
  await householdRef.update({ devicePolicy: { pointsPin: 'everyone' } });
  await householdRef.firestore.recursiveDelete(list());
  await list().set({ name: LIST_NAME, type: 'Grocery', description: '', icon: 'ShoppingCart' });
  await seedItem('apples', 'Apples');
  await seedItem('bananas', 'Bananas');
  await seedItem('soap', 'Dish soap', { category: 'Household' });
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await householdRef.firestore.recursiveDelete(list()).catch(() => undefined);
  await householdRef.update({ devicePolicy: { pointsPin: 'off' } }).catch(() => undefined);
  await restoreHousehold();
});

test('setup: the owner sets a tablet PIN and pairs a Kitchen tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Shopping tablet', 'Kitchen');
  const opened = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  const deviceId = await pairWithCode(opened.page, code);
  tablet = { ...opened, deviceId };
});

test('kitchen mode: the needed items by aisle, who added each, and the quick add on screen', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openKitchen(page);
  await expect(page.getByTestId('tablet-shopping-add-input')).toBeVisible();
  await expect(page.getByTestId('tablet-shopping-aisle').filter({ hasText: 'Produce' })).toContainText('Apples');
  await expect(page.getByTestId('tablet-shopping-aisle').filter({ hasText: 'Household' })).toContainText('Dish soap');
  await expect(page.getByTestId('tablet-shopping-attribution-apples')).toHaveText('Alex added · 2d');
  // No sideways scroll, and the page itself never scrolls.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('quick add: credited to the face chosen (no points PIN), the tablet recorded; Undo takes it back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openKitchen(page);
  await page.getByTestId('tablet-shopping-add-input').fill('milk, 2 bread');
  await page.getByTestId('tablet-shopping-add').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(async () => (await itemsNamed('milk')).length, { timeout: 15_000 }).toBe(1);
  const [milk] = await itemsNamed('milk');
  expect(milk.get('addedByUid')).toBe(OWNER_UID);
  expect(milk.get('deviceAttribution')).toMatchObject({ deviceId: tablet!.deviceId, actorUid: OWNER_UID, level: 'face' });
  expect((await itemsNamed('bread'))[0].get('quantity')).toBe(2);
  await expect(page.getByTestId(`tablet-shopping-item-${milk.id}`)).toBeVisible();
  await expect(page.getByTestId('tablet-shopping-add-input')).toHaveValue('');
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await itemsNamed('milk')).length + (await itemsNamed('bread')).length, { timeout: 15_000 }).toBe(0);
});

test('quick add: an unfamiliar name gets an AI aisle as the person chosen, and AI unavailable says so (SH3-24, OD-5)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openKitchen(page);
  const field = page.getByTestId('tablet-shopping-add-input');
  // Nothing on the tablet knows this name, so the server asks AI (the deterministic provider) for its aisle.
  await field.fill('e2e zork relish');
  await page.getByTestId('tablet-shopping-add').click();
  await pick(page, OWNER_UID);
  await expect.poll(async () => (await itemsNamed('e2e zork relish')).map((doc) => [doc.get('categorySource'), doc.get('addedByUid')]), { timeout: 15_000 })
    .toEqual([['ai', OWNER_UID]]);
  const [relish] = await itemsNamed('e2e zork relish');
  expect(relish.get('category')).not.toBe('Other');
  await expect(page.getByTestId('tablet-shopping-aisle').filter({ hasText: relish.get('category') as string })).toContainText('E2e zork relish');
  // Charged to the person chosen and to the household's tablet cap.
  const day = new Date().toISOString().slice(0, 10);
  const usage = householdRef.firestore.collection('aiUsage');
  expect(((await usage.doc(`tablet_${householdRef.id}_${day}`).get()).get('count') as number) >= 1).toBe(true);
  expect(((await usage.doc(`user_${OWNER_UID}_${day}`).get()).get('count') as number) >= 1).toBe(true);
  await expect(page.getByTestId('tablet-quick-add-ai-note')).toHaveCount(0);

  // A provider failure: the item is still saved under Other, and the tablet says AI was unavailable.
  await field.fill('e2e zork ai-test:provider-error');
  await page.getByTestId('tablet-shopping-add').click();
  await expect.poll(async () => (await itemsNamed('e2e zork ai-test:provider-error')).map((doc) => [doc.get('category'), doc.get('categorySource')]), { timeout: 15_000 })
    .toEqual([['Other', 'fallback']]);
  await expect(page.getByTestId('tablet-quick-add-ai-note')).toHaveText("Saved under Other. AI isn't available right now.");
});

test('quick add: a similar item on the list is asked about once, and raised with Increase quantity (SH3-4)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await seedItem('whole-milk', 'Whole milk', { category: 'Dairy' });
  try {
    await forget(page);
    await openKitchen(page);
    const field = page.getByTestId('tablet-shopping-add-input');
    await field.fill('milk');
    await expect(page.getByTestId('tablet-quick-add-suggestion')).toHaveText('Whole milk is already on the list · +1');
    await page.getByTestId('tablet-shopping-add').click();
    // Asked before anything is sent: no "Who's here?" yet, nothing written, the text stays.
    const choice = page.getByTestId('tablet-quick-add-choice');
    await expect(choice).toHaveCount(1);
    await expect(choice).toContainText('Milk: Whole milk is already on the list.');
    await expect(choice).toContainText('Increase quantity: Whole milk: 1 → 2');
    await expect(page.getByTestId('who-is-here')).toHaveCount(0);
    await expect(field).toHaveValue('milk');
    // Large touch targets at face level.
    const box = await choice.getByTestId('tablet-quick-add-increase').boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(56);
    await choice.getByTestId('tablet-quick-add-increase').click();
    await pick(page, OWNER_UID);
    await expect(page.getByTestId('pin-pad')).toHaveCount(0);
    await expect.poll(async () => (await item('whole-milk').get()).get('quantity'), { timeout: 15_000 }).toBe(2);
    expect((await itemsNamed('milk')).length, 'never a separate Milk').toBe(0);
    await expect(field).toHaveValue('');
    // The confirmed answer taught the household the alias (written by the server's add).
    await expect.poll(async () => (await householdRef.collection('product-aliases').doc('milk').get()).get('name'), { timeout: 15_000 }).toBe('Whole milk');
    // Undo takes the quantity back.
    await page.getByTestId('tablet-undo').first().click();
    await expect.poll(async () => (await item('whole-milk').get()).get('quantity'), { timeout: 15_000 }).toBe(1);
    // New text drops a question; "Add as a new item" keeps them apart.
    await forget(page);
    await openKitchen(page);
    await field.fill('milk');
    await page.getByTestId('tablet-shopping-add').click();
    await expect(page.getByTestId('tablet-quick-add-choice')).toContainText('you chose Whole milk before');
    await field.fill('milk ');
    await expect(page.getByTestId('tablet-quick-add-choice')).toHaveCount(0);
    await page.getByTestId('tablet-shopping-add').click();
    await page.getByTestId('tablet-quick-add-new').click();
    await pick(page, OWNER_UID);
    await expect.poll(async () => (await itemsNamed('milk')).length, { timeout: 15_000 }).toBe(1);
    expect((await item('whole-milk').get()).get('quantity')).toBe(1);
  } finally {
    await item('whole-milk').delete();
    for (const doc of await itemsNamed('milk')) await doc.ref.delete();
    await householdRef.firestore.recursiveDelete(householdRef.collection('product-aliases'));
  }
});

// The scan card on the tablet (SH3-22, SH3-23, BL3-3): codes with valid check digits; Open Food
// Facts is the deterministic fixtures (src/lib/server/barcode-lookup.ts), within the tablet's
// lookup budgets (one or two lookups here).
const TIN = '008500002074';
const TIN_ID = '0008500002074';
const YOGURT = '008500002050';
const YOGURT_ID = '0008500002050';
const NOBODY = '008500002081';
// A multipack Open Food Facts finds without a category (fixture): 3 x 150 g.
const CUPS = '008500002111';
const NOBODY_ID = '0008500002081';
const libraryDoc = (id: string) => householdRef.collection('barcode-library').doc(id);
const batchesOf = async (...codes: string[]) => (await householdRef.collection('pantry-inventory').where('barcode', 'in', codes).get()).docs;
const typeCode = async (page: Page, code: string) => {
  const panel = page.getByTestId('tablet-scan-panel');
  await panel.getByLabel('Barcode number').fill(code);
  await panel.getByRole('button', { name: 'Use barcode' }).click();
};
const openScan = async (page: Page, mode: 'used' | 'restock' | 'list') => {
  await page.getByTestId('tablet-shopping-scan').click();
  const panel = page.getByTestId('tablet-scan-panel');
  await expect(panel).toBeVisible();
  await panel.getByTestId(`tablet-scan-mode-${mode}`).click();
  await expect(panel.getByTestId(`tablet-scan-mode-${mode}`)).toHaveAttribute('aria-checked', 'true');
  return panel;
};
const closeScan = async (page: Page) => {
  const panel = page.getByTestId('tablet-scan-panel');
  // A card still sending its action is busy (Skip disabled) and closes by itself once the answer
  // is back: a Skip that waits on it could outlive the card, so retry until no card is left.
  await expect(async () => {
    const skip = panel.getByTestId('scan-card-skip');
    if (await skip.isEnabled({ timeout: 500 }).catch(() => false)) await skip.click({ timeout: 1_000 });
    await expect(panel.getByTestId('scan-card')).toHaveCount(0, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await panel.getByRole('button', { name: 'Done scanning' }).click();
  await expect(panel).toHaveCount(0);
};

test('scan card: a saved product is one tap onto the list for the face chosen; the chosen action is kept (BL-20, SH3-22, BL3-1)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await libraryDoc(TIN_ID).set({ name: 'E2E Tablet Tin', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'list');
    // The test browser has no camera: the typed number is the scanner's other way in.
    await typeCode(page, TIN);
    await expect(panel.getByTestId('scan-card-source')).toContainText('From your library');
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Tin');
    await expect(panel.getByTestId('scan-card-remember')).toHaveCount(0);
    await panel.getByTestId('scan-card-list').click();
    await pick(page, OWNER_UID);
    await expect(page.getByTestId('pin-pad')).toHaveCount(0);
    await expect.poll(async () => (await itemsNamed('e2e tablet tin')).length, { timeout: 15_000 }).toBe(1);
    const [tin] = await itemsNamed('e2e tablet tin');
    expect(tin.get('quantity')).toBe(1);
    expect(tin.get('barcode')).toBe(TIN_ID);
    expect(tin.get('deviceAttribution')).toMatchObject({ deviceId: tablet!.deviceId, actorUid: OWNER_UID, level: 'face' });
    await expect(panel.getByTestId('tablet-scan-line')).toContainText('E2E Tablet Tin is on');
    await expect(panel.getByTestId('scan-card')).toHaveCount(0);
    // An unedited tap corrects nothing (no PIN asked, the product keeps no shelf).
    expect((await libraryDoc(TIN_ID).get()).get('location')).toBeUndefined();
    await closeScan(page);
    // BL3-1: the action stays chosen when the scanner opens again.
    await page.getByTestId('tablet-shopping-scan').click();
    await expect(page.getByTestId('tablet-scan-mode-list')).toHaveAttribute('aria-checked', 'true');
    await closeScan(page);
  } finally {
    await libraryDoc(TIN_ID).delete();
    for (const doc of await itemsNamed('e2e tablet tin')) await doc.ref.delete();
  }
});

test('scan card: a repeat typed while the card\'s add is being sent opens the next card; it is never lost (SH3-22, BL3-1)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await libraryDoc(TIN_ID).set({ name: 'E2E Tablet Tin', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  const slowActions = async (route: import('@playwright/test').Route) => {
    if (route.request().method() === 'POST' && route.request().headers()['next-action']) await new Promise((resolve) => setTimeout(resolve, 2_000));
    await route.continue();
  };
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'list');
    await typeCode(page, TIN);
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Tin');
    // The server is slow: the add is still on its way after the face is chosen, and the card is still up.
    await page.route('**/*', slowActions);
    await panel.getByTestId('scan-card-list').click();
    await pick(page, OWNER_UID);
    await expect(panel.getByTestId('scan-card')).toHaveCount(1);
    await typeCode(page, TIN);
    await expect.poll(async () => (await itemsNamed('e2e tablet tin')).map((doc) => doc.get('quantity')), { timeout: 15_000 }).toEqual([1]);
    // The repeat is the next card, for the same product, once this one has closed.
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Tin');
    await expect(panel.getByTestId('scan-card-quantity')).toHaveText('1');
    await page.unroute('**/*', slowActions);
    await panel.getByTestId('scan-card-list').click();
    await expect.poll(async () => (await itemsNamed('e2e tablet tin')).map((doc) => doc.get('quantity')), { timeout: 15_000 }).toEqual([2]);
    // The card closes once its add is answered (the item can be written before the answer is back).
    await expect(panel.getByTestId('scan-card')).toHaveCount(0, { timeout: 15_000 });
    await closeScan(page);
  } finally {
    await page.unroute('**/*', slowActions);
    await libraryDoc(TIN_ID).delete();
    for (const doc of await itemsNamed('e2e tablet tin')) await doc.ref.delete();
  }
});

test('scan card: a product typed twice while another card is open keeps both scans and the action it was scanned in (BL3-1)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await libraryDoc(TIN_ID).set({ name: 'E2E Tablet Tin', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  await libraryDoc(NOBODY_ID).set({ name: 'E2E Tablet Jar', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'restock');
    await typeCode(page, TIN);
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Tin');
    // Typed twice while the tin's card is open: it waits once, with its second scan.
    await typeCode(page, NOBODY);
    await typeCode(page, NOBODY);
    // The action changes before it opens: it was scanned in Restock, so it opens a card (no Used up).
    await panel.getByTestId('tablet-scan-mode-used').click();
    await panel.getByTestId('scan-card-skip').click();
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Jar');
    await expect(panel.getByTestId('scan-card-quantity')).toHaveText('2');
    await expect(page.getByTestId('who-is-here')).toHaveCount(0);
    await closeScan(page);
    expect(await batchesOf(NOBODY, NOBODY_ID)).toHaveLength(0);
  } finally {
    await libraryDoc(TIN_ID).delete();
    await libraryDoc(NOBODY_ID).delete();
  }
});

test('scan card: an open card keeps the tablet from returning to its start page; once skipped, the idle return is back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const device = householdRef.collection('devices').doc(tablet!.deviceId);
  await libraryDoc(TIN_ID).set({ name: 'E2E Tablet Tin', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  await device.update({ startPage: { kind: 'home' } });
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'restock');
    await typeCode(page, TIN);
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Tin');
    await panel.getByTestId('scan-card-name').fill('E2E Tablet Tin, checked');
    await page.clock.fastForward('02:05');
    await expect(page.getByTestId('tablet-view-shopping')).toBeVisible();
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Tin, checked');
    await panel.getByTestId('scan-card-skip').click();
    await expect(panel.getByTestId('scan-card')).toHaveCount(0);
    await page.clock.fastForward('02:05');
    await expect(page.getByTestId('tablet-view-home')).toBeVisible();
  } finally {
    await libraryDoc(TIN_ID).delete();
  }
});

test('scan card: an Open Food Facts find, put in the Fridge with Remember on; Undo takes back the stock and the product (SH3-22, BL3-3)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'restock');
    await typeCode(page, YOGURT);
    // The lookup is the face's (Who's here?), then the card is prefilled.
    await pick(page, OWNER_UID);
    await expect(panel.getByTestId('scan-card-source')).toContainText('Open Food Facts');
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Card Yogurt');
    await expect(panel.getByRole('radio', { name: 'Fridge' })).toHaveAttribute('aria-checked', 'true');
    await expect(panel.getByTestId('scan-card-remember')).toHaveAttribute('aria-checked', 'true');
    // The find has no photo: the tablet offers its own (SH3-23).
    await expect(panel.getByTestId('scan-card-photo-take')).toHaveText('Take photo');
    await expect(panel.getByTestId('scan-card-expiry')).toBeVisible();
    // Every control on the card is a 48 px touch target at least (the photo's file input is
    // hidden: "Take photo" is its target).
    for (const control of await panel.getByTestId('scan-card').locator('button:not([role="switch"]), input:not([type="file"]), select').all()) {
      if (!(await control.isVisible())) continue;
      const box = (await control.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(47.5);
    }
    await panel.getByRole('radio', { name: '+3 days' }).click();
    await panel.getByTestId('scan-card-pantry').click();
    await expect.poll(async () => (await batchesOf(YOGURT, YOGURT_ID)).map((doc) => [doc.get('packages'), doc.get('location'), typeof doc.get('expiryDate')]), { timeout: 15_000 })
      .toEqual([[1, 'Fridge', 'string']]);
    await expect.poll(async () => (await libraryDoc(YOGURT_ID).get()).exists, { timeout: 10_000 }).toBe(true);
    expect((await libraryDoc(YOGURT_ID).get()).get('createdByUid')).toBe(OWNER_UID);
    await expect(panel.getByTestId('tablet-scan-line')).toContainText('Remembered in the library.');
    await page.getByTestId('tablet-undo').first().click();
    await expect.poll(async () => (await batchesOf(YOGURT, YOGURT_ID)).length, { timeout: 15_000 }).toBe(0);
    await expect.poll(async () => (await libraryDoc(YOGURT_ID).get()).exists, { timeout: 10_000 }).toBe(false);
    await closeScan(page);
  } finally {
    for (const doc of await batchesOf(YOGURT, YOGURT_ID)) await doc.ref.delete();
    await libraryDoc(YOGURT_ID).delete();
  }
});

test('scan card: a product nobody knows is named on the spot, added to the list and remembered; one card while it stays in view (SH3-23, BL3-4)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'list');
    await page.waitForFunction(() => typeof (window as unknown as { __homehubCameraRead?: unknown }).__homehubCameraRead === 'function');
    const cameraRead = (code: string) => page.evaluate((text) => (window as unknown as { __homehubCameraRead: (value: string) => void }).__homehubCameraRead(text), code);
    await cameraRead(NOBODY);
    await pick(page, OWNER_UID);
    await expect(panel.getByTestId('scan-card-note')).toContainText('Nobody knows this barcode yet');
    // The package comes back into view while the card is open: still one card.
    await cameraRead(TIN);
    await cameraRead(NOBODY);
    await expect(panel.getByTestId('scan-card')).toHaveCount(1);
    await expect(panel.getByTestId('scan-card-photo-take')).toBeVisible();
    await panel.getByTestId('scan-card-name').fill('E2E Tablet Tortillas');
    await panel.getByTestId('scan-card-list').click();
    await expect.poll(async () => (await itemsNamed('e2e tablet tortillas')).length, { timeout: 15_000 }).toBe(1);
    await expect.poll(async () => (await libraryDoc(NOBODY_ID).get()).get('name'), { timeout: 10_000 }).toBe('E2E Tablet Tortillas');
    // The product that waited (TIN, not in the library here) opens next.
    await expect(panel.getByTestId('scan-card')).toHaveCount(1);
    await panel.getByTestId('scan-card-skip').click();
    await closeScan(page);
  } finally {
    await libraryDoc(NOBODY_ID).delete();
    for (const doc of await itemsNamed('e2e tablet tortillas')) await doc.ref.delete();
  }
});

// SH3-23: the tablet's own product photo. The camera itself cannot be driven here (no camera in
// the test browser; the capture input opens the tablet's camera app on real hardware): the photo
// is given to the card's file input, as the camera app hands it back.
const PHOTO_CODE = '008500002098';
const PHOTO_ID = '0008500002098';
const storageObjectOf = (url: string) => fetch(url).then((response) => response.status);

test('scan card: a product nobody knows gets a photo from the tablet, put in the pantry and remembered with it; Undo removes the photo too (SH3-23)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  const page = tabletPage();
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'restock');
    await typeCode(page, PHOTO_CODE);
    await pick(page, OWNER_UID);
    await expect(panel.getByTestId('scan-card-source')).toContainText('New product');
    await panel.getByTestId('scan-card-name').fill('E2E Tablet Photo Crackers');
    const take = panel.getByTestId('scan-card-photo-take');
    await expect(take).toHaveText('Take photo');
    const box = (await take.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(47.5);
    // The tablet's camera is the front one by default: the capture input asks for that side.
    await expect(panel.getByTestId('scan-card-photo-input')).toHaveAttribute('capture', 'user');
    const photo = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#d08a2c' } }).png().toBuffer();
    await panel.getByTestId('scan-card-photo-input').setInputFiles({ name: 'crackers.png', mimeType: 'image/png', buffer: photo });
    // The preview shows at once, and the photo can be removed again.
    await expect(panel.getByTestId('scan-card-photo-remove')).toBeVisible();
    await expect(panel.getByTestId('scan-card').locator('img')).toHaveAttribute('src', /^blob:/);
    await panel.getByTestId('scan-card-pantry').click();
    await expect.poll(async () => (await libraryDoc(PHOTO_ID).get()).get('imagePath') ?? null, { timeout: 20_000 })
      .toMatch(/^households\/[^/]+\/barcode-library\/tablet-[0-9a-f-]{36}\.png$/);
    const saved = (await libraryDoc(PHOTO_ID).get()).data()!;
    expect(saved.name).toBe('E2E Tablet Photo Crackers');
    expect(saved.createdByUid).toBe(OWNER_UID);
    expect(saved.imageUrl).toContain(encodeURIComponent(saved.imagePath));
    expect(await storageObjectOf(saved.imageUrl)).toBe(200);
    await expect(panel.getByTestId('tablet-scan-line')).toContainText('Remembered in the library with its photo.');
    expect((await householdRef.collection('library-photo-uploads').get()).size).toBe(0);
    // Undo takes back the stock, the product and its photo.
    await page.getByTestId('tablet-undo').first().click();
    await expect.poll(async () => (await libraryDoc(PHOTO_ID).get()).exists, { timeout: 15_000 }).toBe(false);
    await expect.poll(() => storageObjectOf(saved.imageUrl), { timeout: 15_000 }).not.toBe(200);
    await closeScan(page);
  } finally {
    for (const doc of await batchesOf(PHOTO_CODE, PHOTO_ID)) await doc.ref.delete();
    await libraryDoc(PHOTO_ID).delete();
  }
});

test('scan card: Skip after a photo was taken leaves nothing behind (SH3-23)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'restock');
    await typeCode(page, PHOTO_CODE);
    await pick(page, OWNER_UID);
    await expect(panel.getByTestId('scan-card-source')).toContainText('New product');
    await panel.getByTestId('scan-card-name').fill('E2E Tablet Photo Crackers');
    const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#2c8ad0' } }).png().toBuffer();
    await panel.getByTestId('scan-card-photo-input').setInputFiles({ name: 'crackers.png', mimeType: 'image/png', buffer: photo });
    await expect(panel.getByTestId('scan-card-photo-remove')).toBeVisible();
    await panel.getByTestId('scan-card-skip').click();
    await expect(panel.getByTestId('scan-card')).toHaveCount(0);
    // Nothing was uploaded (photos go with the action), and nothing was saved.
    expect((await householdRef.collection('library-photo-uploads').get()).size).toBe(0);
    expect((await libraryDoc(PHOTO_ID).get()).exists).toBe(false);
    await closeScan(page);
  } finally {
    await libraryDoc(PHOTO_ID).delete();
  }
});

test('scan card: offline, a card action is saved on the tablet and reaches the server once', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await libraryDoc(TIN_ID).set({ name: 'E2E Tablet Tin', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'restock');
    await expect(async () => {
      await typeCode(page, TIN);
      await expect(panel.getByTestId('scan-card-source')).toContainText('From your library', { timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await tablet!.context.setOffline(true);
    try {
      await panel.getByTestId('scan-card-pantry').click();
      await pick(page, OWNER_UID);
      await expect(panel.getByTestId('tablet-scan-line')).toContainText('Saved on this tablet', { timeout: 15_000 });
      expect((await batchesOf(TIN, TIN_ID)).length).toBe(0);
    } finally {
      await tablet!.context.setOffline(false);
    }
    await expect.poll(async () => (await batchesOf(TIN, TIN_ID)).map((doc) => doc.get('packages')), { timeout: 45_000 }).toEqual([1]);
    await page.waitForTimeout(2_000);
    expect((await batchesOf(TIN, TIN_ID)).map((doc) => doc.get('packages'))).toEqual([1]);
    await closeScan(page);
  } finally {
    await libraryDoc(TIN_ID).delete();
    for (const doc of await batchesOf(TIN, TIN_ID)) await doc.ref.delete();
  }
});

test('scan card: an edit to a saved product is a PIN-level correction after the action; a cancelled PIN leaves the action done (SH3-22)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await libraryDoc(TIN_ID).set({ name: 'E2E Tablet Tin', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  const answerPin = async (pin: string | null) => {
    const who = page.getByTestId('who-is-here');
    const pad = page.getByTestId('pin-pad');
    await expect(who.or(pad).first()).toBeVisible({ timeout: 15_000 });
    if (await who.isVisible()) await pick(page, OWNER_UID);
    if (pin) await enterPin(page, pin);
    else {
      await promptReady(page, 'pin-pad');
      await pad.getByRole('button', { name: 'Cancel' }).click();
    }
    await expect(pad).toHaveCount(0);
  };
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'restock');
    // Cancelled: the stock is put away, the library keeps its name.
    await typeCode(page, TIN);
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Tin');
    await panel.getByTestId('scan-card-name').fill('E2E Tablet Tin Large');
    await panel.getByTestId('scan-card-pantry').click();
    await pick(page, OWNER_UID);
    await answerPin(null);
    await expect.poll(async () => (await batchesOf(TIN, TIN_ID)).map((doc) => doc.get('packages')), { timeout: 15_000 }).toEqual([1]);
    expect((await libraryDoc(TIN_ID).get()).get('name')).toBe('E2E Tablet Tin');
    // With the PIN: the correction is saved.
    await page.waitForTimeout(2_600);
    await typeCode(page, TIN);
    await expect(panel.getByTestId('scan-card-name')).toHaveValue('E2E Tablet Tin');
    await panel.getByTestId('scan-card-name').fill('E2E Tablet Tin Large');
    await panel.getByTestId('scan-card-pantry').click();
    const who = page.getByTestId('who-is-here');
    if (await who.isVisible({ timeout: 3_000 }).catch(() => false)) await pick(page, OWNER_UID);
    await answerPin(OWNER_PIN);
    await expect.poll(async () => (await libraryDoc(TIN_ID).get()).get('name'), { timeout: 15_000 }).toBe('E2E Tablet Tin Large');
    await closeScan(page);
  } finally {
    await libraryDoc(TIN_ID).delete();
    for (const doc of await batchesOf(TIN, TIN_ID)) await doc.ref.delete();
  }
});

test('scan card: a similar item on the list is offered as +1, never merged blindly (SH3-4)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await libraryDoc(TIN_ID).set({ name: 'E2E Tablet Tin', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  await item('e2e-tab-tin').set({ name: 'Tin', nameKey: 'tin', quantity: 1, status: 'needed', category: 'Pantry', createdAt: new Date().toISOString(), addedByUid: OWNER_UID });
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'list');
    await typeCode(page, TIN);
    await expect(panel.getByTestId('scan-card-match')).toContainText('Tin');
    await expect(panel.getByTestId('scan-card-list')).toHaveCount(0);
    await panel.getByRole('button', { name: /^\+1 to Tin/ }).click();
    await pick(page, OWNER_UID);
    await expect.poll(async () => (await item('e2e-tab-tin').get()).get('quantity'), { timeout: 15_000 }).toBe(2);
    expect((await itemsNamed('e2e tablet tin')).length).toBe(0);
    // The card closes once the answer is back (the write can land first).
    await expect(panel.getByTestId('scan-card')).toHaveCount(0, { timeout: 15_000 });
    await closeScan(page);
  } finally {
    await libraryDoc(TIN_ID).delete();
    await item('e2e-tab-tin').delete();
  }
});

test('scan card: when the product lookup cannot answer, the card is named by hand (BL3-3)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openKitchen(page);
  const panel = await openScan(page, 'list');
  // The deterministic Open Food Facts timeout of the lookup fixtures (a checked GTIN).
  await typeCode(page, '008500002098');
  await pick(page, OWNER_UID);
  await expect(panel.getByTestId('scan-card-note')).toContainText('could not answer: name it yourself');
  await expect(panel.getByTestId('scan-card-name')).toHaveValue('');
  await expect(panel.getByTestId('scan-card-remember')).toHaveAttribute('aria-checked', 'true');
  await closeScan(page);
});

test('scan card: a multipack goes on the list as 3 × 150 g (never a total or a quantity); with no aisle it stays deterministic (SH3-22)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'list');
    await typeCode(page, CUPS);
    await pick(page, OWNER_UID);
    await expect(panel.getByTestId('scan-card-package')).toHaveValue('3 x 150 g');
    await panel.getByTestId('scan-card-remember').click();
    await panel.getByTestId('scan-card-list').click();
    await expect.poll(async () => (await itemsNamed('e2e card zork cups')).map((doc) => [doc.get('quantity'), doc.get('size'), doc.get('sizeUnit'), doc.get('packCount'), doc.get('categorySource')]), { timeout: 15_000 })
      .toEqual([[1, 150, 'g', 3, 'fallback']]);
    const [cups] = await itemsNamed('e2e card zork cups');
    await expect(page.getByTestId(`tablet-shopping-package-${cups.id}`)).toHaveText(' · 3 × 150 g');
    await expect(panel.getByTestId('scan-card')).toHaveCount(0, { timeout: 15_000 });
    await closeScan(page);
  } finally {
    for (const doc of await itemsNamed('e2e card zork cups')) await doc.ref.delete();
  }
});

test('scan card: a bulk pack the card cannot read ("100 cups") keeps its package as written on the list row, never the quantity (SH3-22)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'list');
    await typeCode(page, CUPS);
    await pick(page, OWNER_UID);
    await panel.getByTestId('scan-card-package').fill('100 cups');
    await panel.getByTestId('scan-card-remember').click();
    await panel.getByTestId('scan-card-list').click();
    await expect.poll(async () => (await itemsNamed('e2e card zork cups')).map((doc) => [doc.get('quantity'), doc.get('size') ?? null, doc.get('packCount') ?? null, doc.get('packageText'), doc.get('packageUnresolved')]), { timeout: 15_000 })
      .toEqual([[1, null, null, '100 cups', true]]);
    const [cups] = await itemsNamed('e2e card zork cups');
    await expect(page.getByTestId(`tablet-shopping-package-${cups.id}`)).toHaveText(' · 100 cups');
    await expect(panel.getByTestId('scan-card')).toHaveCount(0, { timeout: 15_000 });
    await closeScan(page);
  } finally {
    for (const doc of await itemsNamed('e2e card zork cups')) await doc.ref.delete();
  }
});

test('scan card: the three buttons are on screen at every wall size', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await libraryDoc(TIN_ID).set({ name: 'E2E Tablet Tin', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  try {
    await forget(page);
    await openKitchen(page);
    const panel = await openScan(page, 'restock');
    await typeCode(page, TIN);
    await expect(panel.getByTestId('scan-card')).toBeVisible();
    for (const viewport of TABLET_VIEWPORTS) {
      await page.setViewportSize(viewport);
      for (const id of ['scan-card-pantry', 'scan-card-list', 'scan-card-skip']) {
        await panel.getByTestId('scan-card').scrollIntoViewIfNeeded();
        await expect(panel.getByTestId(id)).toBeInViewport({ ratio: 1 });
        expect((await panel.getByTestId(id).boundingBox())!.height).toBeGreaterThanOrEqual(56);
      }
    }
    await closeScan(page);
  } finally {
    await page.setViewportSize(TABLET_VIEWPORTS[0]);
    await libraryDoc(TIN_ID).delete();
  }
});

test('scan: Used up takes one package for the face chosen, with Undo; the last one asks "Add to list?" and adds only on Add (BL-20, BL-21)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const code = TIN_ID;
  const product = householdRef.collection('barcode-library').doc(code);
  const stock = householdRef.collection('pantry-inventory').doc('e2e-tablet-beans');
  await product.set({ name: 'E2E Tablet Beans', imageUrl: '', createdAt: new Date().toISOString(), createdByUid: OWNER_UID });
  await stock.set({
    name: 'E2E Tablet Beans', nameKey: 'e2e tablet beans', location: 'Pantry', unit: 'cans', packages: 2, packageSize: null, expiryDate: null,
    quantity: 2, schemaVersion: 2, barcode: code, addedByUid: OWNER_UID,
  });
  const scan = async () => {
    const panel = page.getByTestId('tablet-scan-panel');
    await panel.getByLabel('Barcode number').fill(code);
    await panel.getByRole('button', { name: 'Use barcode' }).click();
  };
  try {
    await forget(page);
    await openKitchen(page);
    // A library product in Used up is taken out at once, without a card.
    const panel = await openScan(page, 'used');
    await scan();
    await pick(page, OWNER_UID);
    await expect(page.getByTestId('pin-pad')).toHaveCount(0);
    await expect.poll(async () => (await stock.get()).get('packages'), { timeout: 15_000 }).toBe(1);
    expect((await stock.get()).get('updatedByUid')).toBe(OWNER_UID);
    // Undo puts the package back.
    await page.getByTestId('tablet-undo').first().click();
    await expect.poll(async () => (await stock.get()).get('packages'), { timeout: 15_000 }).toBe(2);
    // Two more scans (the face is remembered), the second typed while the first is still being sent
    // (the server slowed down): each is one Used up (BL3-1). The last one asks, and nothing is
    // added until Add.
    const slowActions = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'POST' && route.request().headers()['next-action']) await new Promise((resolve) => setTimeout(resolve, 1_500));
      await route.continue();
    };
    await page.route('**/*', slowActions);
    await scan();
    await scan();
    await expect.poll(async () => (await stock.get()).get('packages'), { timeout: 15_000 }).toBe(0);
    // Wait for a request still held by the slow route: one released after the route is gone
    // throws "Route is already handled" into whichever test runs next.
    await page.unrouteAll({ behavior: 'wait' });
    await expect(panel.getByTestId('tablet-scan-ask')).toContainText('Add to');
    expect((await itemsNamed('e2e tablet beans')).length).toBe(0);
    await panel.getByTestId('tablet-scan-ask').getByRole('button', { name: 'Add', exact: true }).click();
    await expect.poll(async () => (await itemsNamed('e2e tablet beans')).length, { timeout: 15_000 }).toBe(1);
  } finally {
    await product.delete();
    await stock.delete();
    for (const doc of await itemsNamed('e2e tablet beans')) await doc.ref.delete();
  }
});

test('one tap ticks an item for the face chosen; Undo puts it back on the list', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openKitchen(page);
  await page.getByTestId('tablet-shopping-item-bananas').click();
  await pick(page, OWNER_UID);
  await expect.poll(async () => (await item('bananas').get()).get('status'), { timeout: 15_000 }).toBe('purchased');
  const ticked = (await item('bananas').get()).data()!;
  expect(ticked.purchasedByUid).toBe(OWNER_UID);
  expect(ticked.purchaseDeviceAttribution).toMatchObject({ deviceId: tablet!.deviceId, actorUid: OWNER_UID, purchaseOpId: ticked.purchaseOpId });
  await expect(page.getByTestId('tablet-shopping-item-bananas')).toHaveCount(0);
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await item('bananas').get()).get('status'), { timeout: 15_000 }).toBe('needed');
  await expect(page.getByTestId('tablet-shopping-item-bananas')).toBeVisible();
});

test('"Mia is shopping · N left" while a member ticks items elsewhere, live', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openKitchen(page);
  await expect(page.getByTestId('tablet-shopping-activity')).toHaveCount(0);
  const now = Timestamp.now();
  await seedItem('kiwi', 'Kiwi', { status: 'purchased', purchasedByUid: KID.uid, purchasedAt: now, purchaseOpId: 'phone-kiwi' });
  await seedItem('lemons', 'Lemons', { status: 'purchased', purchasedByUid: KID.uid, purchasedAt: now, purchaseOpId: 'phone-lemons' });
  await expect(page.getByTestId('tablet-shopping-activity')).toHaveText(/Mia is shopping · \d+ left/, { timeout: 15_000 });
  await item('kiwi').delete();
  await item('lemons').delete();
  await expect(page.getByTestId('tablet-shopping-activity')).toHaveCount(0, { timeout: 15_000 });
});

test("the dashboard's Shopping tile ticks for a face (HP-33, HP-36)", async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  const tick = page.getByTestId(`shopping-tick-${LIST_ID}-apples`);
  await expect(tick).toBeVisible({ timeout: 20_000 });
  // The palette's "+" is not on a tablet.
  await expect(page.getByTestId('tile-quick-add-add-item')).toHaveCount(0);
  await tick.click();
  await pick(page, OWNER_UID);
  await expect.poll(async () => (await item('apples').get()).get('purchasedByUid'), { timeout: 15_000 }).toBe(OWNER_UID);
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await item('apples').get()).get('status'), { timeout: 15_000 }).toBe('needed');
});

test('without a household default the kitchen view opens the Grocery list used most recently, not the first by name (SH3-15)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const preferences = householdRef.collection('shopping-settings').doc('preferences');
  const saved = await preferences.get();
  const recent = householdRef.collection('shopping-lists').doc('tab-recent-e2e');
  try {
    await preferences.delete();
    // Sorts after the kitchen list by name, but was used just now.
    await recent.set({ name: 'zz Tablet recent E2E', type: 'Grocery', description: '', icon: 'ShoppingCart' });
    await recent.collection('items').doc('recent-milk').set({
      name: 'Recent milk', nameKey: 'recent milk', quantity: 1, category: 'Dairy', categorySource: 'manual', status: 'needed', addedByUid: OWNER_UID,
      createdAt: Timestamp.now(),
    });
    await forget(page);
    // A fresh visit: the kitchen view keeps a list chosen by use for as long as it is open.
    await page.getByTestId('tablet-rail-home').click();
    await expect(page.getByTestId('tablet-view-home')).toBeVisible();
    await page.getByTestId('tablet-rail-shopping').click();
    await expect(page.getByTestId('tablet-view-shopping')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'zz Tablet recent E2E' })).toBeVisible({ timeout: 20_000 });
    // The quick add goes where the heading says.
    await expect(page.getByTestId('tablet-shopping-add-input')).toHaveAttribute('placeholder', /^Add to zz Tablet recent E2E:/);
  } finally {
    await householdRef.firestore.recursiveDelete(recent).catch(() => undefined);
    if (saved.exists) await preferences.set(saved.data()!).catch(() => undefined);
  }
});

test('a child cannot add (shopping.edit, as on a phone); the section switched off leaves the rail', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openKitchen(page);
  await page.getByTestId('tablet-shopping-add-input').fill('Candy');
  await page.getByTestId('tablet-shopping-add').click();
  await pick(page, KID.uid);
  await expect(page.getByText(`${KID.name}'s role doesn't allow that.`).first()).toBeVisible();
  expect((await itemsNamed('candy')).length).toBe(0);
  await householdRef.collection('devices').doc(tablet!.deviceId).update({ 'sections.shopping': false });
  await expect(page.getByTestId('tablet-rail-shopping')).toHaveCount(0, { timeout: 15_000 });
  await householdRef.collection('devices').doc(tablet!.deviceId).update({ 'sections.shopping': true });
});
