import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

// BL-20, BL-21, BL3-1, SH3-22, SH3-23, BL3-3 (audit 17.3, D-8): the kitchen scan station on a
// personal account, with the scan card. The camera is driven through the scanner's "Barcode
// number" field (a deliberate, typed scan) and, for the repeat policy, through the emulator-only
// camera hook (`__homehubCameraRead`, the same path a decoded camera frame takes). Real-camera
// scanning cannot be tested here. Open Food Facts is the deterministic fixtures in
// src/lib/server/barcode-lookup.ts; every code below has a valid check digit.
const projectId = 'demo-homehub-e2e';
const householdId = 'the-foxy-residence-e2e';
const ownerUid = 'e2e-owner-uid';
const adminApp = getApps().find((app) => app.name === 'barcode-scan-station-e2e')
  || initializeApp({ projectId }, 'barcode-scan-station-e2e');
const firestore = getFirestore(adminApp);
const household = firestore.collection('households').doc(householdId);
const library = household.collection('barcode-library');
const pantry = household.collection('pantry-inventory');
const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser is enough for data flows');

/** A product saved in the household library (not an Open Food Facts code). */
const CODE = '008500002043';
const CODE_ID = '0008500002043';
const NAME = 'E2E Station Beans';
/** Open Food Facts finds these (fixtures): a gallon of milk (Fridge, Dairy) and crackers (Pantry). */
const MILK = '008500002012';
const MILK_ID = '0008500002012';
const MILK_NAME = 'E2E Card Whole Milk';
const CRACKERS = '008500002029';
const CRACKERS_ID = '0008500002029';
const CRACKERS_NAME = 'E2E Card Crackers';
/** Nobody knows this one (not in the library, not in the fixtures). */
const UNKNOWN = '008500002036';
const UNKNOWN_ID = '0008500002036';
const UNKNOWN_NAME = 'E2E Card Tortillas';

/** A multipack Open Food Facts finds without a category (no aisle on the card). */
const CUPS = '008500002111';
const CUPS_ID = '0008500002111';
const CUPS_NAME = 'E2E Card Zork Cups';

const ALL_CODES = [CODE, CODE_ID, MILK, MILK_ID, CRACKERS, CRACKERS_ID, UNKNOWN, UNKNOWN_ID, CUPS, CUPS_ID];
const ALL_NAMES = [NAME, MILK_NAME, CRACKERS_NAME, UNKNOWN_NAME, 'Milk', CUPS_NAME];

async function scan(page: Page, code: string) {
  const station = page.getByTestId('scan-station');
  await station.getByLabel('Barcode number').fill(code);
  await station.getByRole('button', { name: 'Use barcode' }).click();
}

/** A decoded camera frame (emulator builds only), as the camera would report it. */
const cameraRead = async (page: Page, code: string) => {
  await page.waitForFunction(() => typeof (window as unknown as { __homehubCameraRead?: unknown }).__homehubCameraRead === 'function');
  await cameraReadNow(page, code);
};
const cameraReadNow = (page: Page, code: string) => page.evaluate((text) => {
  const hook = (window as unknown as { __homehubCameraRead?: (value: string) => void }).__homehubCameraRead;
  if (!hook) throw new Error('camera hook missing');
  hook(text);
}, code);

const card = (page: Page) => page.getByTestId('scan-card');

/**
 * The Undo of one action: several applied scans each keep their own Undo toast for 10 s, so the
 * Undo is found by its toast's line, never by its place on screen.
 */
const undoOf = (page: Page, line: string) => page.getByRole('region', { name: /Notifications/ }).getByRole('status')
  .filter({ hasText: line }).getByRole('button', { name: 'Undo', exact: true });

const batchesOf = async (...codes: string[]) => (await pantry.where('barcode', 'in', codes).get()).docs.map((entry) => entry.data());
const packagesOf = async (...codes: string[]) => (await batchesOf(...codes)).map((batch) => batch.packages as number);
const saved = async (id: string) => (await library.doc(id).get()).exists;
const onLists = async (name: string) => (await firestore.collectionGroup('items').where('name', '==', name).get()).docs
  .filter((entry) => entry.ref.path.startsWith(`households/${householdId}/`));

async function cleanUp() {
  for (const entry of (await pantry.where('barcode', 'in', ALL_CODES).get()).docs) await entry.ref.delete();
  for (const name of ALL_NAMES) for (const entry of await onLists(name)) await entry.ref.delete();
  for (const id of ALL_CODES) await library.doc(id).delete();
}

async function openStation(page: Page, mode: 'used' | 'restock' | 'list', options: { freezeClock?: boolean } = {}) {
  if (options.freezeClock !== false) await page.clock.setFixedTime(fixedNow);
  await page.goto(`/library/scan?mode=${mode}`);
  await expect(page.getByRole('heading', { name: 'Kitchen scan station' })).toBeVisible();
}

test.describe('kitchen scan station', () => {
  test.beforeEach(async ({}, testInfo) => {
    if (testInfo.project.name !== 'desktop-chromium') return;
    await cleanUp();
    await library.doc(CODE_ID).set({ name: NAME, imageUrl: '', createdAt: fixedNow.toISOString(), createdByUid: ownerUid });
  });
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.project.name !== 'desktop-chromium') return;
    await cleanUp();
  });

  test('a library product is one tap: scanned several times, put in the pantry, then used up; the last asks "Add to list?"', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await expect(page.getByRole('radio', { name: 'Restock' })).toHaveAttribute('aria-checked', 'true');

    await scan(page, CODE);
    await expect(card(page)).toBeVisible();
    await expect(page.getByTestId('scan-card-source')).toContainText('From your library');
    await expect(page.getByTestId('scan-card-name')).toHaveValue(NAME);
    // A library product is not offered "Remember" again.
    await expect(page.getByTestId('scan-card-remember')).toHaveCount(0);
    await page.getByTestId('scan-card-pantry').click();
    // Back to scanning at once; the line follows the server's answer.
    await expect(card(page)).toHaveCount(0);
    await expect(page.getByTestId('scan-station-line')).toContainText(`${NAME} is in the pantry (1).`);
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([1]);
    // An unedited tap corrects nothing: the product saved without a shelf keeps none.
    expect((await library.doc(CODE_ID).get()).data()?.location).toBeUndefined();
    // The same product again (a typed scan after the card closed): a second card, a second package.
    await scan(page, CODE);
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([2]);
    await expect(page.getByTestId('scan-station-line')).toContainText(`${NAME}: 1 → 2 in the pantry.`);
    // The scans counted toward the product's favourites (BL-23).
    await expect.poll(async () => (await library.doc(CODE_ID).get()).data()?.scanCount ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);

    // Used up takes a library product out at once, without a card.
    await page.getByRole('radio', { name: 'Used up' }).click();
    await scan(page, CODE);
    await expect(page.getByTestId('scan-station-line')).toContainText(`Used one ${NAME}. 1 left.`);
    await expect(card(page)).toHaveCount(0);
    await scan(page, CODE);
    await expect(page.getByTestId('scan-station-line')).toContainText(`Used the last ${NAME}.`);
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([0]);
    // D-8: nothing is on a list until Add is pressed.
    const ask = page.getByTestId('scan-station-ask');
    await expect(ask).toContainText('Add to list?');
    expect((await onLists(NAME)).length).toBe(0);
    await expect(page.getByTestId('scan-station-destination')).toContainText('Adding to');
    await ask.getByRole('button', { name: 'Add', exact: true }).click();
    await expect.poll(async () => (await onLists(NAME)).length, { timeout: 15_000 }).toBe(1);
    await expect(page.getByText(`Which list for ${NAME}?`)).toHaveCount(0);
  });

  test('a typed repeat during a Used up is one more Used up; it never adds to the next product\'s card (BL3-1)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    // Three of the library product: two deliberate repeats on its card.
    await scan(page, CODE);
    await expect(card(page)).toBeVisible();
    await scan(page, CODE);
    await scan(page, CODE);
    await expect(page.getByTestId('scan-card-quantity')).toHaveText('3');
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([3]);

    // Used up, with the server slow to answer: the second typed scan arrives while the first is sent.
    await page.getByRole('radio', { name: 'Used up' }).click();
    const stationPosts = (url: URL) => url.pathname === '/library/scan';
    await page.route(stationPosts, async (route) => {
      if (route.request().method() === 'POST') await new Promise((resolve) => setTimeout(resolve, 1_500));
      await route.continue();
    });
    await scan(page, CODE);
    await scan(page, CODE);
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 15_000 }).toEqual([1]);
    await expect(page.getByTestId('scan-station-line')).toContainText(`Used one ${NAME}. 1 left.`);
    await page.unroute(stationPosts);

    // The next product's card starts at one.
    await page.getByRole('radio', { name: 'Restock' }).click();
    await scan(page, MILK);
    await expect(page.getByTestId('scan-card-name')).toHaveValue(MILK_NAME);
    await expect(page.getByTestId('scan-card-quantity')).toHaveText('1');
  });

  test('Undo of a card action and of a Used up is the server\'s, by the opId (EH-23)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await scan(page, CODE);
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([1]);
    await scan(page, CODE);
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([2]);
    await undoOf(page, `${NAME}: 1 → 2 in the pantry.`).click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([1]);
    // The first keeps its own Undo meanwhile.
    await expect(undoOf(page, `${NAME} is in the pantry (1).`)).toBeVisible();

    await page.getByRole('radio', { name: 'Used up' }).click();
    await scan(page, CODE);
    await expect(page.getByTestId('scan-station-line')).toContainText(`Used the last ${NAME}.`);
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([0]);
    await undoOf(page, `Used the last ${NAME}.`).click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([1]);
  });

  test('an Open Food Facts find is prefilled; Put in pantry with Remember on saves it, and the next scan comes from the library', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await scan(page, MILK);
    await expect(page.getByTestId('scan-card-source')).toContainText('Open Food Facts');
    await expect(page.getByTestId('scan-card-name')).toHaveValue(MILK_NAME);
    await expect(page.getByTestId('scan-card-package')).toHaveValue('1 gal');
    await expect(page.getByRole('radio', { name: 'Fridge' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('scan-card-remember')).toHaveAttribute('aria-checked', 'true');
    // No separate "Save to library" step (BL3-3).
    await expect(page.getByRole('button', { name: 'Save to library' })).toHaveCount(0);
    // Expiry chips on the Fridge; none chosen by default (never invented).
    await expect(page.getByTestId('scan-card-expiry')).toBeVisible();
    await expect(page.getByRole('radio', { name: 'No date' })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('radio', { name: '+1 week' }).click();
    await page.getByTestId('scan-card-pantry').click();
    await expect(page.getByTestId('scan-station-line')).toContainText('Remembered in the library.');
    await expect.poll(async () => (await batchesOf(MILK, MILK_ID)).map((batch) => [batch.packages, batch.packageSize, batch.unit, batch.location, batch.expiryDate]), { timeout: 10_000 })
      .toEqual([[1, 128, 'fl oz', 'Fridge', '2026-08-08']]);
    const product = (await library.doc(MILK_ID).get()).data();
    expect(product).toMatchObject({ name: MILK_NAME, createdByUid: ownerUid, location: 'Fridge', category: 'Dairy', packageText: '1 gal' });

    // The next scan is instant from the library, with what was remembered.
    await scan(page, MILK);
    await expect(page.getByTestId('scan-card-source')).toContainText('From your library');
    await expect(page.getByTestId('scan-card-name')).toHaveValue(MILK_NAME);
    await expect(page.getByRole('radio', { name: 'Fridge' })).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('scan-card-skip').click();
    await expect(card(page)).toHaveCount(0);
  });

  test('Remember off: the stock goes in, the library is not touched', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await scan(page, CRACKERS);
    await expect(page.getByTestId('scan-card-name')).toHaveValue(CRACKERS_NAME);
    await page.getByTestId('scan-card-remember').click();
    await expect(page.getByTestId('scan-card-remember')).toHaveAttribute('aria-checked', 'false');
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(CRACKERS, CRACKERS_ID), { timeout: 10_000 }).toEqual([1]);
    expect(await saved(CRACKERS_ID)).toBe(false);
  });

  test('expiry chips only for the Fridge and Freezer', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await scan(page, CRACKERS);
    await expect(page.getByRole('radio', { name: 'Pantry' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('scan-card-expiry')).toHaveCount(0);
    await page.getByRole('radio', { name: 'Freezer' }).click();
    await expect(page.getByTestId('scan-card-expiry')).toBeVisible();
    await page.getByRole('radio', { name: '+1 month' }).click();
    // Back on the Pantry shelf, the chosen date goes too.
    await page.getByRole('radio', { name: 'Pantry' }).click();
    await expect(page.getByTestId('scan-card-expiry')).toHaveCount(0);
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(async () => (await batchesOf(CRACKERS, CRACKERS_ID)).map((batch) => [batch.location, batch.expiryDate ?? null]), { timeout: 10_000 })
      .toEqual([['Pantry', null]]);
  });

  test('a product nobody knows: only a name, Add to list, and the library has it', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'list');
    // The test browser has no camera: its message moves focus to "Barcode number" once, when it
    // shows; wait for it so the card's own focus is what the test sees.
    await expect(page.getByTestId('scanner-camera-error')).toBeVisible();
    await scan(page, UNKNOWN);
    await expect(page.getByTestId('scan-card-note')).toContainText('Nobody knows this barcode yet');
    await expect(page.getByTestId('scan-card-name')).toHaveValue('');
    await expect(page.getByTestId('scan-card-name')).toBeFocused();
    // Nothing goes without a name.
    await page.getByTestId('scan-card-list').click();
    await expect(page.getByText('Give it a name first.')).toBeVisible();
    await page.getByTestId('scan-card-name').fill(UNKNOWN_NAME);
    await page.getByTestId('scan-card-list').click();
    await expect.poll(async () => (await onLists(UNKNOWN_NAME)).map((entry) => [entry.data().quantity, entry.data().barcode]), { timeout: 15_000 })
      .toEqual([[1, UNKNOWN_ID]]);
    await expect.poll(() => saved(UNKNOWN_ID), { timeout: 10_000 }).toBe(true);
    expect((await library.doc(UNKNOWN_ID).get()).data()).toMatchObject({ name: UNKNOWN_NAME, createdByUid: ownerUid });
  });

  test('a deliberate repeat typed while the card is still sending (its photo uploading) is part of what it sends', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await expect(page.getByTestId('scanner-camera-error')).toBeVisible();
    await scan(page, UNKNOWN);
    await page.getByTestId('scan-card-name').fill(UNKNOWN_NAME);
    const base64 = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#2980b9';
      context.fillRect(0, 0, 64, 64);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await page.getByTestId('scan-card-photo-input').setInputFiles({ name: 'tortillas.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') });
    // The photo upload is slow: the card is still open while Put in pantry gets ready.
    const slowUpload = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'POST') await new Promise((resolve) => setTimeout(resolve, 2_000));
      await route.continue();
    };
    await page.route('http://127.0.0.1:9199/**', slowUpload);
    await page.getByTestId('scan-card-pantry').click();
    await expect(card(page)).toBeVisible();
    // The card is read-only meanwhile: an edit now would be shown and never sent.
    await expect(page.getByRole('button', { name: 'One more' })).toBeDisabled();
    await expect(page.getByTestId('scan-card-package')).toBeDisabled();
    await expect(page.getByTestId('scan-card-shelf-fridge')).toBeDisabled();
    await expect(page.getByTestId('scan-card-name')).not.toBeEditable();
    await scan(page, UNKNOWN);
    await expect.poll(() => packagesOf(UNKNOWN, UNKNOWN_ID), { timeout: 15_000 }).toEqual([2]);
    await expect(card(page)).toHaveCount(0);
    await page.unroute('http://127.0.0.1:9199/**', slowUpload);
  });

  test('a card the server would refuse stays open and says what to check (SH3-22)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await expect(page.getByTestId('scanner-camera-error')).toBeVisible();
    await scan(page, UNKNOWN);
    await page.getByTestId('scan-card-name').fill(UNKNOWN_NAME);
    // 1000 cans a purchase, 11 purchases: more than one batch takes.
    await page.getByTestId('scan-card-package').fill('1000 x 330 ml');
    for (let i = 0; i < 10; i += 1) await page.getByRole('button', { name: 'One more' }).click();
    await expect(page.getByTestId('scan-card-quantity')).toHaveText('11');
    await page.getByTestId('scan-card-pantry').click();
    await expect(page.getByTestId('scan-card-problem')).toContainText('more than 10,000 packages');
    await expect(card(page)).toBeVisible();
    // Fixed on the card, it goes.
    await page.getByRole('button', { name: 'One fewer' }).click();
    await expect(page.getByTestId('scan-card-problem')).toHaveCount(0);
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(UNKNOWN, UNKNOWN_ID), { timeout: 15_000 }).toEqual([10_000]);
  });

  test('the same barcode held in view is one card; a deliberate second scan makes it 2; another product waits its turn', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    // The real clock: the camera's repeat pacing and the card's after-close window are timed.
    await openStation(page, 'restock', { freezeClock: false });
    await cameraRead(page, CODE);
    await expect(card(page)).toHaveCount(1);
    await expect(page.getByTestId('scan-card-quantity')).toHaveText('1');
    // Another product read meanwhile waits; the first one read again (it came back into view) is the same card.
    await cameraRead(page, CRACKERS);
    await cameraRead(page, CODE);
    await page.waitForTimeout(500);
    await expect(card(page)).toHaveCount(1);
    await expect(page.getByTestId('scan-card-name')).toHaveValue(NAME);
    await expect(page.getByTestId('scan-card-quantity')).toHaveText('1');
    // A deliberate second scan of the same product: 2.
    await scan(page, CODE);
    await expect(page.getByTestId('scan-card-quantity')).toHaveText('2');
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([2]);
    // The product that waited opens next.
    await expect(page.getByTestId('scan-card-name')).toHaveValue(CRACKERS_NAME);
    await page.getByTestId('scan-card-skip').click();
    // Right after its card closed, the camera still seeing that package opens nothing.
    await cameraRead(page, CRACKERS);
    await page.waitForTimeout(500);
    await expect(card(page)).toHaveCount(0);
  });

  test('a product typed twice while another card is open keeps both scans and the action it was scanned in (BL3-1)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await scan(page, MILK);
    await expect(page.getByTestId('scan-card-name')).toHaveValue(MILK_NAME);
    // Typed twice while the milk's card is open: it waits once, with its second scan.
    await scan(page, CODE);
    await scan(page, CODE);
    // The action changes before it opens: it was scanned in Restock, so it still opens a card.
    await page.getByRole('radio', { name: 'Used up' }).click();
    await page.getByTestId('scan-card-skip').click();
    await expect(page.getByTestId('scan-card-name')).toHaveValue(NAME);
    await expect(page.getByTestId('scan-card-quantity')).toHaveText('2');
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([2]);

    // In Used up, the same: two scans that waited are two Used ups.
    await scan(page, UNKNOWN);
    await expect(page.getByTestId('scan-card-note')).toContainText('Nobody knows this barcode yet');
    await scan(page, CODE);
    await scan(page, CODE);
    await page.getByTestId('scan-card-skip').click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 15_000 }).toEqual([0]);
    await expect(card(page)).toHaveCount(0);
  });

  test('Undo of Put in pantry with Remember takes back the stock and the remembered product', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await scan(page, MILK);
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(MILK, MILK_ID), { timeout: 10_000 }).toEqual([1]);
    await expect.poll(() => saved(MILK_ID), { timeout: 10_000 }).toBe(true);
    await undoOf(page, `${MILK_NAME} is in the fridge (1).`).click();
    await expect.poll(() => packagesOf(MILK, MILK_ID), { timeout: 10_000 }).toEqual([]);
    await expect.poll(() => saved(MILK_ID), { timeout: 10_000 }).toBe(false);
  });

  test('Undo after another member changed the same item is refused and keeps their change', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    await scan(page, CODE);
    await page.getByTestId('scan-card-pantry').click();
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([1]);
    // Another member uses the batch meanwhile (a later write to it).
    const [batch] = (await pantry.where('barcode', 'in', [CODE, CODE_ID]).get()).docs;
    await batch.ref.update({ packages: 3, updatedByUid: 'e2e-member-uid' });
    await undoOf(page, `${NAME} is in the pantry (1).`).click();
    await expect(page.getByRole('region', { name: /Notifications/ })).toContainText('Not undone');
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 10_000 }).toEqual([3]);
  });

  test('offline: the card\'s action is saved on this device and reaches the server once', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'restock');
    // The on-device library answers first, so a known product's card opens offline.
    await expect(async () => {
      await scan(page, CODE);
      await expect(page.getByTestId('scan-card-source')).toContainText('From your library', { timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await page.getByTestId('scan-card-skip').click();
    await page.context().setOffline(true);
    try {
      await scan(page, CODE);
      await expect(page.getByTestId('scan-card-source')).toContainText('From your library');
      await page.getByTestId('scan-card-pantry').click();
      await expect(page.getByTestId('scan-station-line')).toContainText('saved on this device, will sync', { timeout: 15_000 });
      expect(await packagesOf(CODE, CODE_ID)).toEqual([]);
    } finally {
      await page.context().setOffline(false);
    }
    await expect.poll(() => packagesOf(CODE, CODE_ID), { timeout: 30_000 }).toEqual([1]);
    await page.waitForTimeout(2_000);
    expect(await packagesOf(CODE, CODE_ID)).toEqual([1]);
  });

  test('a multipack goes on the list as 3 × 150 g, never 450 g or a quantity of 3; with no aisle it is sorted afterwards (SH3-22)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openStation(page, 'list');
    await scan(page, CUPS);
    await expect(page.getByTestId('scan-card-name')).toHaveValue(CUPS_NAME);
    await expect(page.getByTestId('scan-card-package')).toHaveValue('3 x 150 g');
    await page.getByTestId('scan-card-remember').click();
    await page.getByTestId('scan-card-list').click();
    await expect.poll(async () => (await onLists(CUPS_NAME)).map((entry) => [entry.data().quantity, entry.data().size, entry.data().sizeUnit, entry.data().packCount]), { timeout: 15_000 })
      .toEqual([[1, 150, 'g', 3]]);
    // No aisle on the card: saved as pending and sorted by the typed add's AI call, never left pending.
    await expect.poll(async () => (await onLists(CUPS_NAME))[0]?.data().categorySource, { timeout: 20_000 }).toBe('ai');
  });

  test('Add to list asks about a similar item on the list, never merging it blindly (SH3-4)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    const WEEKLY = 'weekly-groceries';
    const preferences = household.collection('shopping-settings').doc('preferences');
    await preferences.set({ defaultGroceryListId: WEEKLY, updatedAt: new Date() });
    const items = household.collection('shopping-lists').doc(WEEKLY).collection('items');
    await items.doc('e2e-card-milk').set({ name: 'Milk', quantity: 1, status: 'needed', category: 'Dairy', createdAt: fixedNow.toISOString(), addedByUid: ownerUid });
    try {
      await openStation(page, 'list');
      await expect(page.getByTestId('scan-station-destination')).toContainText('Adding to Weekly Groceries');
      await scan(page, MILK);
      await expect(page.getByTestId('scan-card-match')).toContainText('Milk is already on the list · +1');
      await expect(page.getByTestId('scan-card-list')).toHaveCount(0);
      await page.getByRole('button', { name: 'Add as a new item' }).click();
      await expect.poll(async () => (await onLists(MILK_NAME)).length, { timeout: 15_000 }).toBe(1);
      expect((await items.doc('e2e-card-milk').get()).data()?.quantity).toBe(1);

      // The same product again: the card says it is on the list and adds one more to it.
      await scan(page, MILK);
      await expect(page.getByTestId('scan-card-source')).toContainText('From your library');
      await expect(page.getByTestId('scan-card-match')).toContainText(`${MILK_NAME} is already on the list · +1`);
      await page.getByTestId('scan-card-list').click();
      await expect.poll(async () => (await onLists(MILK_NAME)).map((entry) => entry.data().quantity), { timeout: 15_000 }).toEqual([2]);
    } finally {
      await items.doc('e2e-card-milk').delete();
      await preferences.delete();
    }
  });

  test('Add to list: the destination is shown before scanning, Change is remembered with the action, and scans never ask which list (BL3-1)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    const lists = household.collection('shopping-lists');
    const second = lists.doc('e2e-station-second');
    const preferences = household.collection('shopping-settings').doc('preferences');
    await second.set({ name: 'E2E Station Party', description: '', icon: 'ShoppingCart', type: 'Grocery' });
    // The household default decides until this station chooses otherwise.
    const WEEKLY = 'weekly-groceries';
    await preferences.set({ defaultGroceryListId: WEEKLY, updatedAt: new Date() });
    const onList = async (listId: string) => (await lists.doc(listId).collection('items').where('name', '==', NAME).get()).size;
    try {
      await openStation(page, 'list');
      // Choosing the action on the station is what it remembers (the address alone is not).
      await page.getByRole('radio', { name: 'Add to list' }).click();
      const destination = page.getByTestId('scan-station-destination');
      await expect(destination).toContainText('Adding to Weekly Groceries');

      await scan(page, CODE);
      await expect(page.getByTestId('scan-card-list')).toBeVisible();
      await page.getByTestId('scan-card-list').click();
      await expect.poll(() => onList(WEEKLY), { timeout: 15_000 }).toBe(1);
      await expect(page.getByText(`Which list for ${NAME}?`)).toHaveCount(0);

      // Change: this station now sends scans to the party list.
      await destination.getByRole('button', { name: 'Change' }).click();
      await destination.getByRole('radio', { name: 'E2E Station Party' }).click();
      await expect(destination).toContainText('Adding to E2E Station Party');
      await scan(page, CODE);
      await page.getByTestId('scan-card-list').click();
      await expect.poll(() => onList(second.id), { timeout: 15_000 }).toBe(1);

      // After a reload without ?mode, the action and the destination are still the chosen ones.
      await page.goto('/library/scan');
      await expect(page.getByRole('radio', { name: 'Add to list' })).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByTestId('scan-station-destination')).toContainText('Adding to E2E Station Party');
    } finally {
      await firestore.recursiveDelete(second);
      await preferences.delete();
    }
  });

  for (const [width, height] of [[1263, 722], [1263, 818], [1263, 843], [390, 844]]) {
    test(`the card's three buttons are on screen once it opens at ${width} × ${height}`, async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await page.setViewportSize({ width, height });
      await openStation(page, 'restock');
      await scan(page, CRACKERS);
      await expect(card(page)).toBeVisible();
      for (const id of ['scan-card-pantry', 'scan-card-list', 'scan-card-skip']) {
        await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
        const box = await page.getByTestId(id).boundingBox();
        expect(box!.height).toBeGreaterThanOrEqual(56);
      }
    });
  }
});
