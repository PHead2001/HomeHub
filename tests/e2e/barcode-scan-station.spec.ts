import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

// BL-20, BL-21 (audit 17.3, D-8): the kitchen scan station on a personal account.
// The camera is driven through the scanner's "Barcode number" field (no camera in
// the test browser); the station keeps scanning after each code.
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

const CODE = '000000000404';
const NAME = 'E2E Station Beans';

async function scan(page: Page, code: string) {
  const station = page.getByTestId('scan-station');
  await station.getByLabel('Barcode number').fill(code);
  await station.getByRole('button', { name: 'Use barcode' }).click();
}

/**
 * The Undo of one scan: several applied scans each keep their own Undo toast for 10 s, so the
 * Undo is found by its toast's line, never by its place on screen.
 */
const undoOf = (page: Page, line: string) => page.getByRole('region', { name: /Notifications/ }).getByRole('status')
  .filter({ hasText: line }).getByRole('button', { name: 'Undo', exact: true });

const batches = async () => (await pantry.where('barcode', '==', CODE).get()).docs.map((entry) => entry.data().packages as number);

test.describe('kitchen scan station', () => {
  test.beforeEach(async ({}, testInfo) => {
    if (testInfo.project.name !== 'desktop-chromium') return;
    for (const entry of (await pantry.where('barcode', '==', CODE).get()).docs) await entry.ref.delete();
    await library.doc(CODE).set({ name: NAME, imageUrl: '', createdAt: fixedNow.toISOString(), createdByUid: ownerUid });
  });
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.project.name !== 'desktop-chromium') return;
    for (const entry of (await pantry.where('barcode', '==', CODE).get()).docs) await entry.ref.delete();
    for (const entry of (await firestore.collectionGroup('items').where('name', '==', NAME).get()).docs) {
      if (entry.ref.path.startsWith(`households/${householdId}/`)) await entry.ref.delete();
    }
    await library.doc(CODE).delete();
  });

  test('restock, then used up one package at a time; the last one asks "Add to list?" and adds only on Add', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/library/scan?mode=restock');
    await expect(page.getByRole('heading', { name: 'Kitchen scan station' })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Restock' })).toHaveAttribute('aria-checked', 'true');

    await scan(page, CODE);
    await expect(page.getByTestId('scan-station-line')).toContainText(`${NAME} is in the pantry (1).`);
    await expect.poll(batches, { timeout: 10_000 }).toEqual([1]);
    // The same code again right away is a repeat of the camera's read, but a typed code always counts.
    await scan(page, CODE);
    await expect.poll(batches, { timeout: 10_000 }).toEqual([2]);
    // The scan counted toward the product's favourites (BL-23).
    await expect.poll(async () => (await library.doc(CODE).get()).data()?.scanCount ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);

    await page.getByRole('radio', { name: 'Used up' }).click();
    await scan(page, CODE);
    await expect(page.getByTestId('scan-station-line')).toContainText(`Used one ${NAME}. 1 left.`);
    await expect.poll(batches, { timeout: 10_000 }).toEqual([1]);
    await scan(page, CODE);
    await expect(page.getByTestId('scan-station-line')).toContainText(`Used the last ${NAME}.`);
    await expect.poll(batches, { timeout: 10_000 }).toEqual([0]);

    // D-8: nothing is on a list until Add is pressed.
    const ask = page.getByTestId('scan-station-ask');
    await expect(ask).toContainText('Add to list?');
    const onLists = async () => (await firestore.collectionGroup('items').where('name', '==', NAME).get()).docs
      .filter((entry) => entry.ref.path.startsWith(`households/${householdId}/`)).length;
    expect(await onLists()).toBe(0);
    // Where it goes is shown before Add is pressed (BL3-1), and Add never asks which list.
    await expect(page.getByTestId('scan-station-destination')).toContainText('Adding to');
    await ask.getByRole('button', { name: 'Add', exact: true }).click();
    await expect.poll(onLists, { timeout: 15_000 }).toBe(1);
    await expect(page.getByText(`Which list for ${NAME}?`)).toHaveCount(0);
  });

  test('Undo of a Restock and of a Used up is the server\'s, by the scan\'s opId (EH-23)', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/library/scan?mode=restock');
    await expect(page.getByRole('heading', { name: 'Kitchen scan station' })).toBeVisible();
    await scan(page, CODE);
    await expect.poll(batches, { timeout: 10_000 }).toEqual([1]);
    await scan(page, CODE);
    await expect.poll(batches, { timeout: 10_000 }).toEqual([2]);
    await expect(page.getByTestId('scan-station-line')).toContainText(`One more ${NAME} in the pantry.`);
    // Undo the second Restock: the server puts the batch back to the count before it.
    await undoOf(page, `One more ${NAME} in the pantry.`).click();
    await expect.poll(batches, { timeout: 10_000 }).toEqual([1]);
    // The first Restock keeps its own Undo meanwhile.
    await expect(undoOf(page, `${NAME} is in the pantry (1).`)).toBeVisible();

    await page.getByRole('radio', { name: 'Used up' }).click();
    await scan(page, CODE);
    await expect(page.getByTestId('scan-station-line')).toContainText(`Used the last ${NAME}.`);
    await expect.poll(batches, { timeout: 10_000 }).toEqual([0]);
    await undoOf(page, `Used the last ${NAME}.`).click();
    await expect.poll(batches, { timeout: 10_000 }).toEqual([1]);
  });

  test('an unknown code says so and offers Save to library; nothing changes', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await library.doc(CODE).delete();
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/library/scan');
    await scan(page, CODE);
    await expect(page.getByRole('alert').filter({ hasText: 'Product not found' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Save to library' })).toHaveAttribute('href', `/library?add=${CODE}`);
    expect(await batches()).toEqual([]);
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
      await page.clock.setFixedTime(fixedNow);
      await page.goto('/library/scan?mode=list');
      // Choosing the action on the station is what it remembers (the address alone is not).
      await page.getByRole('radio', { name: 'Add to list' }).click();
      const destination = page.getByTestId('scan-station-destination');
      await expect(destination).toContainText('Adding to Weekly Groceries');

      await scan(page, CODE);
      await expect.poll(() => onList(WEEKLY), { timeout: 15_000 }).toBe(1);
      await expect(page.getByText(`Which list for ${NAME}?`)).toHaveCount(0);

      // Change: this station now sends scans to the party list.
      await destination.getByRole('button', { name: 'Change' }).click();
      await destination.getByRole('radio', { name: 'E2E Station Party' }).click();
      await expect(destination).toContainText('Adding to E2E Station Party');
      await scan(page, CODE);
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
});
