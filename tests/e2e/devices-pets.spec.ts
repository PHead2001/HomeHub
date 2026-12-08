import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import sharp from 'sharp';
import {
  KID,
  OWNER_PIN,
  TABLET_VIEWPORTS,
  enterPin,
  promptReady,
  createDeviceCode,
  householdRef,
  openTabletContext,
  pairWithCode,
  prepareHousehold,
  removeEveryTablet,
  restoreHousehold,
  setOwnerPin,
} from './devices-helpers';

// Pets on a registered wall tablet against the emulators (docs/modules/devices/README.md,
// "Device actions: pets"; PE-2c, PE-17a/b/c, PE-23g, PE-23l, D-P5): at 1263x818, a
// face-chosen person feeds and is credited, Undo removes the feed; a feed recorded on another
// device asks "Feed again?" and the answer is written once; a meal-slot pet logs the due
// slot's portion; offline, then online, one feeding is stored; a care entry and its Undo.
// F4b-2: Give dose from the pet's medication chip and from a reminder's ?dose= link, credited
// to the chosen person, and its Undo; a behaviour note and a weighing with Undo (face level);
// a PIN-level action (pinning a note) asks the PIN pad and nothing else does; the Pets board
// and the pet sheet at 1263x818, 1263x722 and 1264x843 without page scroll, 48 px controls.
// PE3-4: four pets are photo cards two by two, all on screen at every tablet height; from five
// three columns in name order; a due meal is highlighted in place and no card moves when it is
// fed (Fed ✓); at 130 % text no label is clipped and nothing overflows.
// PE3-8: Add pet and a pet's photo at PIN level (camera and an existing image), refused without
// the PIN; feeding the new pet stays face level.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');
const OWNER_UID = 'e2e-owner-uid';
const TZ = 'America/Chicago';

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page } | null = null;
const tabletPage = () => tablet!.page;
const pet = (id: string) => householdRef.collection('pets').doc(id);
const feedings = (id: string) => pet(id).collection('feeding-logs');
const seeded: string[] = [];

const seedPet = async (id: string, fields: Record<string, unknown> = {}) => {
  seeded.push(id);
  await householdRef.firestore.recursiveDelete(pet(id));
  await pet(id).set({ name: `Tablet ${id}`, type: 'Dog', foodSchedule: '1 cup twice daily', feedingsPerDay: 2, portionAmount: 1, portionUnit: 'Cups', photoUrl: '', ...fields });
};

const chicagoTime = (offsetMinutes: number) => {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const minutes = Math.max(0, Number(parts.find((p) => p.type === 'hour')!.value) * 60 + Number(parts.find((p) => p.type === 'minute')!.value) + offsetMinutes);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
};
const chicagoDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());

const openPets = async (page: Page) => {
  await page.getByTestId('tablet-rail-pets').click();
  await expect(page.getByTestId('tablet-view-pets')).toBeVisible();
};

// Closes every open dialog. An Escape goes to the topmost layer, which is a toast while one
// is on screen (Radix), so Escape is pressed until no dialog is left.
const closeDialogs = async (page: Page) => {
  await expect(async () => {
    if (await page.getByRole('dialog').count()) await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 750 });
  }).toPass({ timeout: 15_000 });
};

const forgetFace = async (page: Page) => {
  await page.getByTestId('tablet-done').click({ timeout: 3_000 }).catch(() => undefined);
};

const pick = async (page: Page, uid: string) => {
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await promptReady(page, 'who-is-here');
  await page.getByTestId(`who-person-${uid}`).click();
};

test.beforeAll(async () => {
  await prepareHousehold();
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await Promise.all(seeded.map((id) => householdRef.firestore.recursiveDelete(pet(id)).catch(() => undefined)));
  await restoreHousehold();
});

test('setup: the owner pairs a tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  // Two of this spec's pets with the seed's two (Maple and Pixel): four, the 2 x 2 grid (PE3-4).
  await seedPet('tab-maple');
  await seedPet('tab-rex');
  const code = await createDeviceCode(page, 'Pets tablet', 'Kitchen');
  tablet = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  await pairWithCode(tabletPage(), code);
});

// Every card's box inside the viewport and inside the main area's width: no card is cut off or
// hidden below the fold, and nothing overflows sideways (the main area is the scroller, so the
// page's own scroll height says nothing).
// `gridX`/`gridY`: the card's place in the grid, whatever the main area's scroll.
const cardBoxes = async (page: Page) => page.getByTestId('tablet-pet-grid').locator(':scope > li').evaluateAll((cards) => cards.map((card) => {
  const box = card.getBoundingClientRect();
  const grid = card.parentElement!.getBoundingClientRect();
  return { id: card.getAttribute('data-testid'), x: Math.round(box.x), y: Math.round(box.y), gridX: Math.round(box.x - grid.x), gridY: Math.round(box.y - grid.y), right: box.right, bottom: box.bottom, overflow: card.scrollWidth > card.clientWidth + 1 };
}));

test('four pets: photo cards two by two, all on screen at 1263x818, 1263x722 and 1264x843 (PE3-4)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openPets(page);
  const grid = page.getByTestId('tablet-pet-grid');
  await expect(grid.locator(':scope > li')).toHaveCount(4);
  await expect(grid).toHaveAttribute('data-columns', '2');
  // A photo where there is one (the seed's Maple), the species art otherwise: never a bare icon.
  await expect(page.getByTestId('tablet-pet-avatar-maple').locator('img')).toHaveAttribute('alt', 'Photo of Maple');
  await expect(page.getByTestId('tablet-pet-avatar-tab-rex').locator('svg').first()).toBeVisible();
  // Today's meals as a count, the ring, Log feeding, Care and History on every card.
  await expect(page.getByTestId('tablet-pet-meals-tab-rex')).toHaveText('0 of 2 meals logged');
  await expect(page.getByTestId('tablet-pet-feed-tab-rex')).toContainText('Log feeding');
  // The fullest cards still fit: a due meal (badge and ring) and a medication chip, for the
  // length of this test (removed again in finally).
  await pet('tab-rex').update({ mealPlan: { slots: [{ id: 'slot-dinner', name: 'Dinner', time: chicagoTime(-30), amount: 1, unit: 'Cups' }], effectiveFrom: chicagoDay(), confirmedAt: Timestamp.now(), confirmedByUid: OWNER_UID, confirmedByName: 'Owner' } });
  await pet('tab-maple').collection('medication-courses').doc('course-fit').set({
    name: 'Carprofen', dosage: '1 tablet', schedule: { kind: 'hours', everyHours: 12, firstTime: '00:00' }, startDay: chicagoDay(), endDay: null, status: 'active', legacyKeys: [],
    lastDose: null, prevDose: null, coveredUntil: null, createdAt: Timestamp.now(), createdByUid: OWNER_UID, createdByName: 'Owner', updatedAt: Timestamp.now(), updatedByUid: OWNER_UID, updatedByName: 'Owner',
  });
  try {
    await expect(page.getByTestId('tablet-pet-tab-rex')).toHaveAttribute('data-attention', 'meal');
    await expect(page.getByTestId('tablet-pet-tab-maple').getByTestId('chip-name')).toHaveText('Carprofen');
    for (const viewport of TABLET_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await expect.poll(async () => (await cardBoxes(page)).length).toBe(4);
      const boxes = await cardBoxes(page);
      const width = await page.evaluate(() => window.innerWidth);
      for (const box of boxes) {
        expect(box.bottom, `${box.id} at ${viewport.height}`).toBeLessThanOrEqual(viewport.height);
        expect(box.right, `${box.id} at ${viewport.width}`).toBeLessThanOrEqual(width);
        expect(box.overflow, `${box.id} overflows`).toBe(false);
      }
      // Two by two: two rows of two, the same left edges.
      expect(boxes[0].y).toBe(boxes[1].y);
      expect(boxes[2].y).toBe(boxes[3].y);
      expect(boxes[2].y).toBeGreaterThan(boxes[0].y);
      expect(boxes[0].x).toBe(boxes[2].x);
      for (const testId of ['tablet-pet-feed-tab-rex', 'tablet-pet-feed-earlier-tab-rex', 'tablet-pet-care-tab-rex', 'tablet-pet-history-tab-rex']) {
        const control = (await page.getByTestId(testId).boundingBox())!;
        expect(control.height, testId).toBeGreaterThanOrEqual(48);
        expect(control.width, testId).toBeGreaterThanOrEqual(48);
      }
      await page.screenshot({ path: testInfo.outputPath(`pets-2x2-${viewport.width}x${viewport.height}.png`) });
    }
  } finally {
    await pet('tab-maple').collection('medication-courses').doc('course-fit').delete();
    await pet('tab-rex').update({ mealPlan: FieldValue.delete() });
    await page.setViewportSize(TABLET_VIEWPORTS[0]);
  }
  await expect(page.getByTestId('tablet-pet-tab-rex')).not.toHaveAttribute('data-attention', /.+/);
  await expect(page.getByTestId('tablet-pet-tab-maple').getByTestId('medication-chips')).toHaveCount(0);
});

test('setup: four more pets; from five the grid has three columns, in name order (PE3-4)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedPet('tab-slots', {
    mealPlan: { slots: [{ id: 'slot-dinner', name: 'Dinner', time: chicagoTime(-30), amount: 0.5, unit: 'Cans' }], effectiveFrom: chicagoDay(), confirmedAt: Timestamp.now(), confirmedByUid: OWNER_UID, confirmedByName: 'Owner' },
  });
  await seedPet('tab-offline');
  await seedPet('tab-care');
  await seedPet('tab-meds');
  await pet('tab-meds').collection('medication-courses').doc('course-e2e').set({
    name: 'Apoquel', dosage: '1 tablet', schedule: { kind: 'hours', everyHours: 6, firstTime: '00:00' }, startDay: chicagoDay(), endDay: null, status: 'active', legacyKeys: [],
    lastDose: null, prevDose: null, coveredUntil: null, createdAt: Timestamp.now(), createdByUid: OWNER_UID, createdByName: 'Owner', updatedAt: Timestamp.now(), updatedByUid: OWNER_UID, updatedByName: 'Owner',
  });
  const page = tabletPage();
  await openPets(page);
  const grid = page.getByTestId('tablet-pet-grid');
  await expect(grid.locator(':scope > li')).toHaveCount(8);
  await expect(grid).toHaveAttribute('data-columns', '3');
  expect(await grid.locator(':scope > li').evaluateAll((cards) => cards.map((card) => card.getAttribute('data-testid')))).toEqual([
    'tablet-pet-maple', 'tablet-pet-pixel', 'tablet-pet-tab-care', 'tablet-pet-tab-maple', 'tablet-pet-tab-meds', 'tablet-pet-tab-offline', 'tablet-pet-tab-rex', 'tablet-pet-tab-slots',
  ]);
  const boxes = await cardBoxes(page);
  expect(boxes[0].y).toBe(boxes[2].y);
  expect(boxes[3].y).toBeGreaterThan(boxes[0].y);
  for (const box of boxes) expect(box.overflow, `${box.id} overflows`).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('pets-3col-1263x818.png') });
});

test('a face-chosen kid feeds and is credited (by Mia on Pets tablet); Undo removes the feed', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openPets(page);
  // PE3-4: feeding a card changes its text, never where the cards or their buttons sit.
  const feedButtons = async () => page.getByTestId('tablet-pet-grid').locator('[data-testid^="tablet-pet-feed-tab-"]').evaluateAll((buttons) => buttons.map((button) => {
    const box = button.getBoundingClientRect();
    const grid = button.closest('[data-testid="tablet-pet-grid"]')!.getBoundingClientRect();
    return { id: button.getAttribute('data-testid'), x: Math.round(box.x - grid.x), y: Math.round(box.y - grid.y), width: Math.round(box.width) };
  }));
  const buttonsBefore = await feedButtons();
  await page.getByTestId('tablet-pet-feed-tab-maple').click();
  await pick(page, KID.uid);
  await expect.poll(async () => (await feedings('tab-maple').get()).size, { timeout: 15_000 }).toBe(1);
  const log = (await feedings('tab-maple').get()).docs[0].data();
  expect(log.loggedByUid).toBe(KID.uid);
  expect(log.deviceAttribution?.deviceName).toBe('Pets tablet');
  expect(log.deviceAttribution?.level).toBe('face');
  await expect(page.getByTestId('tablet-pet-meals-tab-maple')).toHaveText('1 of 2 meals logged');
  await expect(page.getByTestId('tablet-pet-last-fed-tab-maple')).toContainText(/Fed (just now|1 min ago) by Mia Kid/);
  expect(await feedButtons()).toEqual(buttonsBefore);
  // The Undo toast starts below the top bar: Done, notices and settings stay reachable.
  const bar = await page.getByTestId('tablet-top-bar').boundingBox();
  // Measured once the toast's slide-in has settled.
  await expect.poll(async () => (await page.getByTestId('tablet-undo').first().boundingBox())!.y, { timeout: 5_000 })
    .toBeGreaterThanOrEqual(bar!.y + bar!.height);
  // D1, D2: the Undo is a 48 px target in a toast at the bottom right, clear of the fed pet's
  // card. In the grid (PE3-4) Maple's card is in the first column, so the toast (right edge)
  // covers no part of it: not its Log feeding, Care or History.
  const undoBox = (await page.getByTestId('tablet-undo').first().boundingBox())!;
  expect(undoBox.height).toBeGreaterThanOrEqual(48);
  expect(undoBox.width).toBeGreaterThanOrEqual(48);
  const toastBox = (await page.getByRole('status').filter({ has: page.getByTestId('tablet-undo') }).first().boundingBox())!;
  const mapleCard = (await page.getByTestId('tablet-pet-tab-maple').boundingBox())!;
  const overlaps = toastBox.x < mapleCard.x + mapleCard.width && mapleCard.x < toastBox.x + toastBox.width && toastBox.y < mapleCard.y + mapleCard.height && mapleCard.y < toastBox.y + toastBox.height;
  expect(overlaps).toBe(false);
  const feedBox = (await page.getByTestId('tablet-pet-feed-tab-maple').boundingBox())!;
  // The toast region takes no tap outside its card: Maple's Feed is what a tap there hits.
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="tablet-pet-feed-tab-maple"]') !== null, [feedBox.x + feedBox.width / 2, feedBox.y + feedBox.height / 2])).toBe(true);
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await feedings('tab-maple').get()).size, { timeout: 15_000 }).toBe(0);
  // The informational "Undone." leaves within 4 s (D2).
  await expect(page.getByText('Undone.')).toHaveCount(0, { timeout: 6_000 });
  // Done ends the remembered person straight away, even with a toast on screen.
  await page.getByTestId('tablet-done').click({ timeout: 5_000 });
  await expect(page.getByTestId('tablet-acting')).toHaveCount(0);
});

test('a feed on another device a minute ago: the tablet asks "Feed again?" and writes the answer once', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const at = Timestamp.fromDate(new Date(Date.now() - 60_000));
  await feedings('tab-rex').doc('phone-feed').set({ date: at, loggedAt: at, cups: 1, foodAmountType: 'Cups', foodType: 'Dry', comments: '', ampm: 'AM', loggedByUid: OWNER_UID, loggedByName: 'Owner', repeat: 'none' });
  await pet('tab-rex').collection('feeding-state').doc('current').set({ lastLogId: 'phone-feed', lastFedAt: at, lastFedByUid: OWNER_UID, lastFedByName: 'Owner', day: chicagoDay(), countOnDay: 1, prev: null });
  await forgetFace(page);
  await openPets(page);
  await page.getByTestId('tablet-pet-feed-tab-rex').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('tablet-feed-again')).toBeVisible();
  await expect(page.getByTestId('tablet-feed-again')).toContainText('Owner fed');
  expect((await feedings('tab-rex').get()).size).toBe(1);
  await promptReady(page, 'tablet-feed-again');
  await page.getByTestId('tablet-feed-again-yes').click();
  await expect.poll(async () => (await feedings('tab-rex').get()).size, { timeout: 15_000 }).toBe(2);
  const confirmed = (await feedings('tab-rex').where('repeat', '==', 'confirmed').get()).docs;
  expect(confirmed).toHaveLength(1);
  expect(confirmed[0].get('confirmOf')).toBe('phone-feed');
});

test('a meal-slot pet logs the due slot and its portion (D-P5)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openPets(page);
  // A meal due now is highlighted in place, with its words (PE3-4).
  const card = page.getByTestId('tablet-pet-tab-slots');
  await expect(card).toHaveAttribute('data-attention', 'meal');
  await expect(page.getByTestId('tablet-pet-attention-tab-slots')).toContainText('Dinner due');
  const before = await cardBoxes(page);
  await page.getByTestId('tablet-pet-feed-tab-slots').click();
  // The owner is still remembered (2 minutes): no "Who's here?" this time (PE-17b).
  await expect.poll(async () => (await feedings('tab-slots').get()).size, { timeout: 15_000 }).toBe(1);
  const log = (await feedings('tab-slots').get()).docs[0].data();
  expect(log.slotId).toBe('slot-dinner');
  expect(log.cups).toBe(0.5);
  expect(log.foodAmountType).toBe('Cans');
  // Fed: the highlight goes, the button reads Fed ✓, and no card moved.
  await expect(card).not.toHaveAttribute('data-attention', /.+/);
  await expect(page.getByTestId('tablet-pet-feed-tab-slots')).toContainText('Fed ✓');
  await expect(page.getByTestId('tablet-pet-meals-tab-slots')).toHaveText('1 of 1 meal logged');
  await expect(page.getByTestId('tablet-pet-last-fed-tab-slots')).toContainText(/Fed (just now|1 min ago) by /);
  expect((await cardBoxes(page)).map(({ id, gridX, gridY }) => ({ id, gridX, gridY }))).toEqual(before.map(({ id, gridX, gridY }) => ({ id, gridX, gridY })));
});

test('at 130 % text the cards keep every label whole, nothing overflows sideways (PE3-4)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openPets(page);
  for (const scale of ['130', '100']) {
    await page.evaluate((value) => document.documentElement.setAttribute('data-text-scale', value), scale);
    for (const viewport of [TABLET_VIEWPORTS[0], TABLET_VIEWPORTS[1]]) {
      await page.setViewportSize(viewport);
      await expect(page.locator('html')).toHaveAttribute('data-text-scale', scale);
      const width = await page.evaluate(() => window.innerWidth);
      for (const box of await cardBoxes(page)) {
        expect(box.overflow, `${box.id} overflows at ${scale} %`).toBe(false);
        expect(box.right, `${box.id} at ${scale} %`).toBeLessThanOrEqual(width);
      }
      // No clipped label: each control's text fits inside it.
      const clipped = await page.getByTestId('tablet-pet-grid').locator('button').evaluateAll((buttons) => buttons
        .filter((button) => button.scrollWidth > button.clientWidth + 1)
        .map((button) => button.getAttribute('data-testid') ?? button.textContent));
      expect(clipped, `at ${scale} % and ${viewport.height}`).toEqual([]);
      // The medication chip keeps its name (its status wraps under it on a narrow card).
      const chipName = page.getByTestId('tablet-pet-tab-meds').getByTestId('chip-name').first();
      await expect(chipName).toHaveText('Apoquel');
      expect(await chipName.evaluate((name) => name.scrollWidth <= name.clientWidth + 1 && name.clientWidth > 0)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`pets-${scale}-${viewport.width}x${viewport.height}.png`) });
    }
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-text-scale'));
  await page.setViewportSize(TABLET_VIEWPORTS[0]);
});

test('offline: the feed waits on the tablet and is stored once when the connection is back (PE-23l)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forgetFace(page);
  await openPets(page);
  await tablet!.context.setOffline(true);
  await page.getByTestId('tablet-pet-feed-tab-offline').click();
  await pick(page, KID.uid);
  await expect(page.getByText('Saved on this tablet. It syncs when the connection is back.').first()).toBeVisible();
  expect((await feedings('tab-offline').get()).size).toBe(0);
  await tablet!.context.setOffline(false);
  await expect.poll(async () => (await feedings('tab-offline').get()).size, { timeout: 45_000 }).toBe(1);
  const log = (await feedings('tab-offline').get()).docs[0].data();
  expect(log.loggedByUid).toBe(KID.uid);
  expect(log.repeat).toBe('offline');
  expect(log.clockSource).toBe('device');
});

test('a care entry for the chosen person, and its Undo', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forgetFace(page);
  await openPets(page);
  await page.getByTestId('tablet-pet-care-tab-care').click();
  await page.getByTestId('tablet-care-activity').fill('Brushing');
  await page.getByTestId('tablet-care-save').click();
  await pick(page, KID.uid);
  const entries = () => pet('tab-care').collection('care-logs').get();
  await expect.poll(async () => (await entries()).size, { timeout: 15_000 }).toBe(1);
  expect((await entries()).docs[0].get('loggedByUid')).toBe(KID.uid);
  // Toasts are grouped per pet, so an earlier pet's Undo can still be on screen: use this entry's.
  await page.getByRole('status').filter({ hasText: 'Brushing' }).getByTestId('tablet-undo').click();
  await expect.poll(async () => (await entries()).size, { timeout: 15_000 }).toBe(0);
});

test('at 1263x818 the Pets view has no page scroll and 48 px controls', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openPets(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  for (const testId of ['tablet-pet-feed-tab-maple', 'tablet-pet-care-tab-maple']) {
    const box = await page.getByTestId(testId).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(48);
    expect(box!.width).toBeGreaterThanOrEqual(48);
  }
});

const doses = (id: string) => pet(id).collection('medication-logs');

test('Give dose from the medication chip, credited to the chosen person; Undo removes the record (F4b-2)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forgetFace(page);
  await openPets(page);
  await page.getByTestId('tablet-pet-tab-meds').getByTestId('medication-chips').getByRole('button').first().click();
  await expect(page.getByTestId('give-dose-dialog')).toBeVisible();
  await page.getByTestId('give-dose-dialog').getByRole('button', { name: 'Record dose' }).click();
  await pick(page, KID.uid);
  await expect.poll(async () => (await doses('tab-meds').get()).size, { timeout: 15_000 }).toBe(1);
  const log = (await doses('tab-meds').get()).docs[0].data();
  expect(log.loggedByUid).toBe(KID.uid);
  expect(log.courseId).toBe('course-e2e');
  expect(log.deviceAttribution?.level).toBe('face');
  await page.getByTestId('tablet-undo').last().click();
  await expect.poll(async () => (await doses('tab-meds').get()).size, { timeout: 15_000 }).toBe(0);
  await closeDialogs(page);
});

test("a reminder's ?dose= link opens Give dose for that course on the tablet", async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.goto('/pets/tab-meds?tab=medication&dose=course-e2e');
  await expect(page.getByTestId('tablet-pet-sheet')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('give-dose-dialog')).toBeVisible();
  // One dialog per Escape: Give dose first, then the sheet (each waits for the one before to leave).
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('give-dose-dialog')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tablet-pet-sheet')).toHaveCount(0);
  await expect(page).toHaveURL(/\/pets$/);
});

test('a behaviour note and a weighing are face-level with Undo; pinning a note asks the PIN pad', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forgetFace(page);
  await openPets(page);
  await page.getByTestId('tablet-pet-history-tab-meds').click();
  await page.getByTestId('tablet-pet-tab-notes').click();
  await page.getByTestId('tablet-note-text').fill('Barked at the mail carrier');
  await page.getByTestId('tablet-note-save').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(async () => (await pet('tab-meds').collection('notes').get()).size, { timeout: 15_000 }).toBe(1);
  const noteId = (await pet('tab-meds').collection('notes').get()).docs[0].id;
  await page.getByTestId(`tablet-note-${noteId}`).getByRole('button', { name: 'Pin' }).click();
  await expect(page.getByTestId('pin-pad')).toBeVisible();
  await enterPin(page, OWNER_PIN);
  await expect.poll(async () => (await pet('tab-meds').collection('notes').doc(noteId).get()).get('pinned'), { timeout: 15_000 }).toBe(true);
  await page.getByTestId('tablet-pet-tab-weight').click();
  await page.getByTestId('tablet-weight-value').fill('12.4');
  await page.getByTestId('tablet-weight-save').click();
  await expect.poll(async () => (await pet('tab-meds').collection('weights').get()).size, { timeout: 15_000 }).toBe(1);
  // The weighing's own Undo (the note's may still be offered beside it).
  await page.locator('li', { hasText: 'Weight for' }).getByTestId('tablet-undo').click();
  await expect.poll(async () => (await pet('tab-meds').collection('weights').get()).size, { timeout: 15_000 }).toBe(0);
  await closeDialogs(page);
});

test('a touch pick in "Who\'s here?" saves the note and keeps the pet sheet open (Android, 2026-11-23)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forgetFace(page);
  await openPets(page);
  await page.getByTestId('tablet-pet-history-tab-meds').tap();
  await page.getByTestId('tablet-pet-tab-notes').tap();
  await page.getByTestId('tablet-note-text').fill('Touch pick');
  await page.getByTestId('tablet-note-save').tap();
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await promptReady(page, 'who-is-here');
  // A touch is judged as outside only at its click, after the pick has closed "Who's here?".
  await page.getByTestId(`who-person-${OWNER_UID}`).tap();
  await expect.poll(async () => (await pet('tab-meds').collection('notes').where('text', '==', 'Touch pick').get()).size, { timeout: 15_000 }).toBe(1);
  await expect(page.getByTestId('who-is-here')).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(page.getByTestId('tablet-pet-sheet')).toBeVisible();
  await closeDialogs(page);
});

for (const viewport of TABLET_VIEWPORTS) {
  test(`at ${viewport.width}x${viewport.height} the Pets board has no page scroll; the pet sheet keeps 48 px controls`, async ({}, testInfo) => {
    desktopOnly(testInfo);
    const page = tabletPage();
    await page.setViewportSize(viewport);
    await openPets(page);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight && document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByTestId('tablet-pet-history-tab-meds').click();
    await expect(page.getByTestId('tablet-pet-sheet')).toBeVisible();
    // History opens the sheet on its History tab (PE3-4); Medication is one tap away.
    await expect(page.getByTestId('tablet-pet-tab-history')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('tablet-pet-tab-medication').click();
    for (const testId of ['tablet-pet-tab-medication', 'tablet-pet-tab-profile', 'tablet-give-course-e2e']) {
      const box = await page.getByTestId(testId).boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(48);
    }
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    await closeDialogs(page);
  });
}

test('D3 and D4: Done with the pet sheet open ends the remembered person; Back closes the topmost dialog and stays on Pets', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.setViewportSize(TABLET_VIEWPORTS[0]);
  await forgetFace(page);
  await openPets(page);
  // Someone is remembered (a note as the kid).
  await page.getByTestId('tablet-pet-history-tab-meds').click();
  await page.getByTestId('tablet-pet-tab-notes').click();
  await page.getByTestId('tablet-note-text').fill('Napped in the sun');
  await page.getByTestId('tablet-note-save').click();
  await pick(page, KID.uid);
  await expect(page.getByTestId('tablet-acting')).toBeVisible();
  await page.getByTestId('tablet-done').click();
  await expect(page.getByTestId('tablet-acting')).toHaveCount(0);
  // Back: the Give dose dialog first, then the sheet, never leaving Pets.
  await page.getByTestId('tablet-pet-history-tab-meds').click();
  await page.getByTestId('tablet-pet-tab-medication').click();
  await page.getByTestId('tablet-give-course-e2e').click();
  await expect(page.getByTestId('give-dose-dialog')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('give-dose-dialog')).toHaveCount(0);
  await expect(page.getByTestId('tablet-pet-sheet')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('tablet-pet-sheet')).toHaveCount(0);
  await expect(page.getByTestId('tablet-view-pets')).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/pets');
});

test('D6: a PIN-level action for someone with no tablet PIN says so at once (no pad) and offers someone else', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forgetFace(page);
  await openPets(page);
  await page.getByTestId('tablet-pet-history-tab-meds').click();
  await page.getByTestId('tablet-pet-tab-notes').click();
  const noteId = (await pet('tab-meds').collection('notes').get()).docs[0].id;
  await page.getByTestId(`tablet-note-${noteId}`).getByRole('button', { name: /^(Pin|Unpin)$/ }).click();
  await pick(page, KID.uid);
  await expect(page.getByText(`${KID.name} has no tablet PIN. An adult can set one in Household > Members.`).first()).toBeVisible();
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  // Someone else may act: "Who's here?" again.
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await closeDialogs(page);
});

test('Codex #190: a legacy medication shows on the tablet and its schedule is confirmed (PIN level)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await pet('tab-meds').collection('medication-logs').doc('legacy-heartgard').set({ date: '2026-11-01', medication: 'Heartgard', dosage: '1 chew', nextDueDate: '2026-12-01', notes: '', loggedByUid: OWNER_UID, loggedByName: 'Owner' });
  await forgetFace(page);
  await openPets(page);
  await page.getByTestId('tablet-pet-history-tab-meds').click();
  await page.getByTestId('tablet-pet-tab-medication').click();
  await expect(page.getByTestId('tablet-legacy-heartgard')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('tablet-legacy-confirm-heartgard').click();
  await expect(page.getByTestId('tablet-course-form')).toBeVisible();
  await page.getByLabel('Every how many days').fill('30');
  await page.getByTestId('tablet-course-save').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toBeVisible();
  await enterPin(page, OWNER_PIN);
  await expect.poll(async () => (await pet('tab-meds').collection('medication-courses').where('legacyKeys', 'array-contains', 'heartgard').get()).size, { timeout: 15_000 }).toBe(1);
  await closeDialogs(page);
});

test('Codex #190: history merges both date shapes; Log weight tapped twice saves one weighing', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const care = pet('tab-care').collection('care-logs');
  for (let index = 0; index < 13; index += 1) await care.doc(`old-${index}`).set({ date: `2025-01-${String(index + 1).padStart(2, '0')}`, activity: `Old walk ${index}`, notes: '', loggedByUid: OWNER_UID, loggedByName: 'Owner' });
  await care.doc('new-stamped').set({ date: Timestamp.now(), activity: 'Brushed today', notes: '', loggedByUid: OWNER_UID, loggedByName: 'Owner' });
  await forgetFace(page);
  await openPets(page);
  await page.getByTestId('tablet-pet-history-tab-care').click();
  await page.getByTestId('tablet-pet-tab-history').click();
  await expect(page.getByTestId('tablet-log-new-stamped')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('tablet-pet-tab-weight').click();
  // With nobody remembered, "Who's here?" opens under the finger: the second tap of a double
  // tap on Log weight lands on nothing (the prompts' tap guard), so nobody is credited.
  await page.getByTestId('tablet-weight-value').fill('7.5');
  await page.getByTestId('tablet-weight-save').dblclick();
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  expect((await pet('tab-care').collection('weights').get()).size).toBe(0);
  await expect(page.getByTestId('tablet-acting')).toHaveCount(0);
  // A deliberate tap once the guard has passed picks the face.
  await pick(page, KID.uid);
  await expect.poll(async () => (await pet('tab-care').collection('weights').get()).size, { timeout: 15_000 }).toBe(1);
  expect((await pet('tab-care').collection('weights').get()).docs[0].get('loggedByUid')).toBe(KID.uid);
  await expect(page.getByTestId('tablet-acting')).toBeVisible();
  // Someone remembered: a double tap goes straight to Save, and its pending guard saves once.
  await page.getByTestId('tablet-weight-value').fill('7.6');
  await page.getByTestId('tablet-weight-save').dblclick();
  await expect.poll(async () => (await pet('tab-care').collection('weights').get()).size, { timeout: 15_000 }).toBe(2);
  await page.waitForTimeout(1500);
  expect((await pet('tab-care').collection('weights').get()).size).toBe(2);
  await closeDialogs(page);
});

test('a pet without a daily goal reads "Fed once today", with who fed, on one line (PE3-3)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  // No structured count and no number in the schedule: no daily goal.
  await seedPet('tab-nogoal', { foodSchedule: 'a pinch of flakes', feedingsPerDay: null });
  try {
    await openPets(page);
    const row = page.getByTestId('tablet-pet-tab-nogoal');
    await expect(row).toContainText('No feedings logged yet');
    const at = Timestamp.now();
    await feedings('tab-nogoal').doc('e2e-nogoal').set({ date: at, loggedAt: at, foodType: 'Wet', amount: 1, unit: 'Other', notes: '', loggedByUid: KID.uid, loggedByName: 'Mia Kid' });
    await expect(row).toContainText(/Fed once today, (just now|1 min ago) by Mia Kid/);
    await expect(row).not.toContainText(/\b1 today\b/);
    await expect(row).not.toContainText('· Fed');
  } finally {
    await householdRef.firestore.recursiveDelete(pet('tab-nogoal')).catch(() => undefined);
  }
});

// PE3-8 (OD-9d): Add pet and a pet's photo at PIN level, with the personal form's defaults and
// checks; the camera input (rear camera) and an existing image; refused without the PIN (nothing
// written); the dialog's Save reachable at 1263x722; feeding the new pet stays face level.
test('Add pet with a PIN and a camera photo, refused without one; the photo changed and removed from Profile; feeding stays face level (PE3-8)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(120_000);
  const page = tabletPage();
  const photo = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#c08030' } }).jpeg().toBuffer();
  const another = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#3080c0' } }).png().toBuffer();
  const byName = async (name: string) => (await householdRef.collection('pets').where('name', '==', name).get()).docs;
  try {
    await forgetFace(page);
    await page.setViewportSize(TABLET_VIEWPORTS[1]);
    await openPets(page);
    await page.getByTestId('tablet-add-pet').click();
    const dialog = page.getByTestId('tablet-add-pet-dialog');
    await expect(dialog).toBeVisible();
    // The personal form's defaults: a dog, cups; the photo from the rear camera or an existing image.
    await expect(dialog.locator('#tablet-add-pet-type')).toContainText('Dog');
    const camera = dialog.locator('input[type="file"][capture="environment"]');
    await expect(camera).toHaveCount(1);
    await expect(dialog.getByRole('button', { name: 'Choose photo' })).toBeVisible();
    // The form's own checks before anything is sent: no name, no schedule.
    await dialog.getByTestId('tablet-add-pet-save').click();
    await expect(page.getByTestId('who-is-here')).toHaveCount(0);
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await dialog.getByLabel('Name', { exact: true }).fill('Juniper');
    await dialog.getByLabel('Food schedule', { exact: true }).fill('1 cup at 8am and 6pm');
    await camera.setInputFiles({ name: 'camera.jpg', mimeType: 'image/jpeg', buffer: photo });
    await expect(dialog.getByRole('img', { name: /Photo preview for Juniper/ })).toBeVisible();
    // At 722 tall the dialog scrolls inside itself and Save is reachable without page scroll.
    const save = dialog.getByTestId('tablet-add-pet-save');
    await save.scrollIntoViewIfNeeded();
    const box = await save.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(TABLET_VIEWPORTS[1].height);
    expect(box!.height).toBeGreaterThanOrEqual(48);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    // Without the PIN: the pad's Cancel writes nothing.
    await save.click();
    await pick(page, OWNER_UID);
    await expect(page.getByTestId('pin-pad')).toBeVisible();
    await promptReady(page, 'pin-pad');
    await page.getByTestId('pin-pad').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('pin-pad')).toHaveCount(0);
    await page.waitForTimeout(1000);
    expect(await byName('Juniper')).toHaveLength(0);
    await expect(dialog).toBeVisible();
    // With the PIN: one pet, the default type and its photo, stored by the server in the pet's folder.
    await save.click();
    // The owner may still be remembered (no "Who's here?" then); either way the PIN pad asks again.
    await expect(page.getByTestId('who-is-here').or(page.getByTestId('pin-pad'))).toBeVisible();
    if (await page.getByTestId('who-is-here').count()) await pick(page, OWNER_UID);
    await expect(page.getByTestId('pin-pad')).toBeVisible();
    await enterPin(page, OWNER_PIN);
    await expect.poll(async () => (await byName('Juniper')).length, { timeout: 20_000 }).toBe(1);
    const [created] = await byName('Juniper');
    seeded.push(created.id);
    expect(created.get('type')).toBe('Dog');
    expect(created.get('feedingsPerDay')).toBeUndefined();
    await expect.poll(async () => String((await pet(created.id).get()).get('photoUrl') ?? ''), { timeout: 20_000 }).toContain(encodeURIComponent(`/pets/${created.id}/`));
    await expect(dialog).toHaveCount(0);
    await page.setViewportSize(TABLET_VIEWPORTS[0]);

    // The new pet's card shows the photo; Profile changes it (an existing image) and removes it.
    const card = page.getByTestId(`tablet-pet-${created.id}`);
    await expect(card.locator('img')).toBeVisible({ timeout: 15_000 });
    const first = String((await pet(created.id).get()).get('photoUrl'));
    await page.getByTestId(`tablet-pet-history-${created.id}`).click();
    await page.getByTestId('tablet-pet-tab-profile').click();
    await expect(page.getByTestId('tablet-pet-photo')).toBeVisible();
    await page.getByTestId('tablet-pet-photo-choose').setInputFiles({ name: 'chosen.png', mimeType: 'image/png', buffer: another });
    // The same PIN unlock (two idle minutes since its last use): no pad.
    await expect.poll(async () => String((await pet(created.id).get()).get('photoUrl')), { timeout: 20_000 }).not.toBe(first);
    await expect(page.getByTestId('pin-pad')).toHaveCount(0);
    await page.getByTestId('tablet-pet-photo').getByRole('button', { name: 'Remove photo' }).click();
    await expect.poll(async () => (await pet(created.id).get()).get('photoUrl'), { timeout: 20_000 }).toBe('');
    await expect(page.getByTestId('pin-pad')).toHaveCount(0);
    await closeDialogs(page);

    // Feeding the new pet is face level: no PIN pad.
    await forgetFace(page);
    await page.getByTestId(`tablet-pet-feed-${created.id}`).click();
    await pick(page, KID.uid);
    await expect(page.getByTestId('pin-pad')).toHaveCount(0);
    await expect.poll(async () => (await feedings(created.id).get()).size, { timeout: 15_000 }).toBe(1);
  } finally {
    await page.setViewportSize(TABLET_VIEWPORTS[0]);
    for (const doc of await byName('Juniper')) await householdRef.firestore.recursiveDelete(doc.ref).catch(() => undefined);
  }
});
