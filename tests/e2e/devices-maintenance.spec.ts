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

// Maintenance on a registered wall tablet against the emulators (M8b; docs/modules/devices/
// README.md, "Maintenance on the tablet"; WT-4, WT-6, WT-20, WT-22, MA-26, MA3-1, MA3-5): at
// 1263x818 the paired tablet shows Maintenance when its section is on, Needs doing with the
// tablet's room first and the rest of the household under "Elsewhere in the household" (a room
// with nothing due says it is up to date; the badge counts the whole household), "All rooms";
// Done for a face-chosen person with Undo; a person without the permission sees the refusal; a
// schedule edit asks for the PIN; Snooze (face, Undo) and Log service with the odometer on a
// vehicle (face, Undo); the read-only Assets, Vehicles and History areas, Coming up and the
// home health score, an asset's details (never its private ones) with Log replacement and Add
// filter to list (face), also at 1263x722; offline Done waits and syncs once; the section
// switched off leaves the rail; a removed tablet stops.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');
const OWNER_UID = 'e2e-owner-uid';

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page; deviceId: string } | null = null;
const tabletPage = () => tablet!.page;
const asset = (id: string) => householdRef.collection('home-assets').doc(id);
const seeded: string[] = [];

/** Today's household day (America/Chicago): device actions run on the real clock, and so does the tablet page. */
const chicagoDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());

/** A home asset with one schedule due today, in a room. */
const seedAsset = async (id: string, name: string, location: string) => {
  seeded.push(id);
  await asset(id).set({
    householdId: householdRef.id, name, category: 'HVAC', location, status: 'active', createdAt: 'x', updatedAt: 'x',
    schedules: [{ id: 'filter', mode: 'scheduled', scheduleName: `Filter ${id}`, frequencyType: 'months', intervalValue: 3, nextDueDate: chicagoDay() }],
  });
};
const filterOf = async (id: string) => ((await asset(id).get()).get('schedules') as Array<Record<string, unknown>>)[0];

// A vehicle (vehicles have no room: shown under All rooms) with an oil change due today by
// date and every 5,000 mi, so completing it asks for the odometer (MA-6a). Named like the
// "Test … E2E" records the maintenance-ux spec sweeps up if a run leaves it behind.
const CAR_ID = 'tab-car';
const CAR_NAME = 'Test Tablet Car E2E';
const car = () => householdRef.collection('vehicles').doc(CAR_ID);
const seedCar = async () => {
  await car().set({
    householdId: householdRef.id, nickname: CAR_NAME, make: 'Honda', model: 'Fit', year: 2018, status: 'active', currentMileage: 24_000, createdAt: 'x', updatedAt: 'x',
    vin: 'E2E-VIN-PRIVATE', licensePlate: 'E2E-PLATE-PRIVATE',
    serviceSchedules: [{ id: 'oil', mode: 'scheduled', serviceName: 'Oil change tab-car', intervalMiles: 5000, lastCompletedMileage: 20_000, nextDueMileage: 25_000, nextDueDate: chicagoDay() }],
  });
};
// MA3-5: a hallway HVAC (not in the tablet's room) with its filter size in the notes, a filter
// schedule due in a month (Coming up, not Needs doing) and private details the tablet never shows.
const HVAC_ID = 'tab-hvac';
const HVAC_NAME = 'Central HVAC E2E';
const HVAC_FILTER_ENTRY = `Filter 16 x 25 x 1 for ${HVAC_NAME}`;
const LIST_ID = 'tab-maintenance-list-e2e';
const hvacFilter = async () => ((await asset(HVAC_ID).get()).get('schedules') as Array<Record<string, unknown>>)[0];
const oilOf = async () => ((await car().get()).get('serviceSchedules') as Array<Record<string, unknown>>)[0];
const chicagoDayPlus = (days: number) => {
  const [year, month, day] = chicagoDay().split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
};

const seedHvac = async () => {
  seeded.push(HVAC_ID);
  await asset(HVAC_ID).set({
    householdId: householdRef.id, name: HVAC_NAME, category: 'HVAC', location: 'Hallway', status: 'active', createdAt: 'x', updatedAt: 'x',
    serialNumber: 'E2E-SERIAL-PRIVATE', purchasePrice: 4321, notes: 'Takes a 16 x 25 x 1 filter.',
    schedules: [
      { id: 'filter', mode: 'scheduled', scheduleName: 'Replace HVAC filter', frequencyType: 'months', intervalValue: 3, lastCompletedDate: chicagoDayPlus(-60), nextDueDate: chicagoDayPlus(30) },
      { id: 'thermostat', mode: 'checklist', scheduleName: 'Check thermostat batteries' },
    ],
  });
};

/** Every visible control in the Maintenance view (and an open sheet) is at least 48 px tall and wide. */
const smallControls = (page: Page) => page.evaluate(() => [...document.querySelectorAll('[data-testid="tablet-view-maintenance"] button, [role="dialog"] button')]
  // The dialog's close X has a 48 px hit area of its own (`hit-slop`), larger than its icon box.
  .filter((el) => (el as HTMLElement).offsetParent !== null && !el.classList.contains('hit-slop'))
  .map((el) => ({ text: (el.textContent ?? '').trim().slice(0, 40), box: el.getBoundingClientRect() }))
  .filter(({ box }) => box.width > 0 && (box.height < 47.5 || box.width < 47.5))
  .map(({ text, box }) => `${text} ${Math.round(box.width)}x${Math.round(box.height)}`));

// Ends the remembered face, if one is showing (a click on an absent button would wait out the test).
const forget = async (page: Page) => {
  const done = page.getByTestId('tablet-done');
  if (await done.isVisible().catch(() => false)) await done.click();
};

const openMaintenance = async (page: Page) => {
  // The tablet page is shared by the tests: when an earlier test left it on Maintenance, stay there
  // (start over on Home first so each test begins from the default room view).
  // A record sheet or prompt an earlier test left open is modal: close it first.
  for (let i = 0; i < 3 && (await page.getByRole('dialog').count()) > 0; i++) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }
  if (await page.getByTestId('tablet-view-maintenance').isVisible().catch(() => false)) {
    await page.getByRole('button', { name: 'Home', exact: true }).click();
  }
  await page.getByTestId('tablet-rail-more').click();
  await page.getByTestId('tablet-more-maintenance').click();
  await expect(page.getByTestId('tablet-view-maintenance')).toBeVisible();
  await expect(page.getByTestId('tablet-maintenance-needs')).toBeVisible({ timeout: 20_000 });
};

const pick = async (page: Page, uid: string) => {
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await promptReady(page, 'who-is-here');
  await page.getByTestId(`who-person-${uid}`).click();
};

// The completion check is a checkbox (CompletionCheck), as on the personal page.
const markDone = (page: Page, id: string, name: string) => page.getByRole('checkbox', { name: `Mark done: Filter ${id} for ${name}` });

test.beforeAll(async () => {
  await prepareHousehold();
  await householdRef.update({ devicePolicy: { pointsPin: 'everyone' } });
  await seedAsset('tab-furnace', 'Kitchen furnace', 'Kitchen');
  await seedAsset('tab-garage', 'Garage heater', 'Garage');
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await Promise.all(seeded.map((id) => asset(id).delete().catch(() => undefined)));
  const logs = await householdRef.collection('maintenance').where('assetId', 'in', ['tab-furnace', 'tab-garage', 'tab-offline', HVAC_ID]).get();
  // (the record-sheet logs tab-log-2020..2025 are on tab-furnace)
  const carLogs = await householdRef.collection('maintenance').where('vehicleId', '==', CAR_ID).get();
  await Promise.all([...logs.docs, ...carLogs.docs].map((d) => d.ref.delete()));
  await car().delete().catch(() => undefined);
  // MA3-5: the filter added to a list, and the list seeded for it.
  const lists = await householdRef.collection('shopping-lists').get();
  for (const listDoc of lists.docs) {
    const added = await listDoc.ref.collection('items').where('name', '==', HVAC_FILTER_ENTRY).get();
    await Promise.all(added.docs.map((d) => d.ref.delete()));
  }
  await householdRef.collection('shopping-lists').doc(LIST_ID).delete().catch(() => undefined);
  await householdRef.update({ devicePolicy: { pointsPin: 'off' } }).catch(() => undefined);
  await restoreHousehold();
});

test('setup: the owner sets a tablet PIN and pairs a Kitchen tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Maintenance tablet', 'Kitchen');
  const opened = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  const deviceId = await pairWithCode(opened.page, code);
  tablet = { ...opened, deviceId };
});

test("Needs doing leads with the tablet's room, the rest of the household under Elsewhere; All rooms shows one list", async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openMaintenance(page);
  await expect(page.getByTestId('tablet-maintenance-needs')).toHaveAttribute('data-room', 'Kitchen');
  // MA3-1: room-aware, not room-exclusive. The Garage item is not in the Kitchen's list, but it
  // is on the same screen, under "Elsewhere in the household".
  const room = page.getByTestId('tablet-maintenance-room');
  const elsewhere = page.getByTestId('tablet-maintenance-elsewhere');
  await expect(room.getByRole('checkbox', { name: 'Mark done: Filter tab-furnace for Kitchen furnace' })).toBeVisible();
  await expect(room.getByRole('checkbox', { name: 'Mark done: Filter tab-garage for Garage heater' })).toHaveCount(0);
  await expect(elsewhere.getByRole('checkbox', { name: 'Mark done: Filter tab-garage for Garage heater' })).toBeVisible();
  await expect(elsewhere).toContainText('Elsewhere in the household');
  await expect(markDone(page, 'tab-furnace', 'Kitchen furnace')).toHaveCount(1);
  await expect(markDone(page, 'tab-garage', 'Garage heater')).toHaveCount(1);
  await page.getByRole('button', { name: 'All rooms' }).click();
  await expect(page.getByTestId('tablet-maintenance-elsewhere')).toHaveCount(0);
  await expect(markDone(page, 'tab-garage', 'Garage heater')).toBeVisible();
  await page.getByRole('button', { name: /^Kitchen, / }).click();
  await expect(room.getByRole('checkbox', { name: 'Mark done: Filter tab-garage for Garage heater' })).toHaveCount(0);
  await expect(elsewhere.getByRole('checkbox', { name: 'Mark done: Filter tab-garage for Garage heater' })).toBeVisible();
  // No sideways scroll at the tablet's size.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('Done for a face-chosen person (never the points PIN), with the tablet recorded; Undo puts it back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  await markDone(page, 'tab-furnace', 'Kitchen furnace').click();
  await pick(page, OWNER_UID);
  // The household's points PIN is Everyone: maintenance still never asks for it.
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(async () => ((await filterOf('tab-furnace')).lastCompletion as { byUid?: string } | undefined)?.byUid, { timeout: 15_000 }).toBe(OWNER_UID);
  const logs = await householdRef.collection('maintenance').where('assetId', '==', 'tab-furnace').get();
  expect(logs.size).toBe(1);
  expect(logs.docs[0].get('doneByUid')).toBe(OWNER_UID);
  expect(logs.docs[0].get('deviceAttribution')).toMatchObject({ deviceId: tablet!.deviceId, actorUid: OWNER_UID, level: 'face' });
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await filterOf('tab-furnace')).nextDueDate, { timeout: 15_000 }).toBe(chicagoDay());
  await expect.poll(async () => (await householdRef.collection('maintenance').where('assetId', '==', 'tab-furnace').get()).size, { timeout: 15_000 }).toBe(0);
});

test("a person without maintenance permissions sees the refusal and nothing is written", async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  await markDone(page, 'tab-furnace', 'Kitchen furnace').click();
  await pick(page, KID.uid);
  await expect(page.getByText(`${KID.name}'s role doesn't allow that.`).first()).toBeVisible();
  expect((await filterOf('tab-furnace')).lastCompletion).toBeUndefined();
});

test('editing a schedule asks for the PIN and changes only that schedule', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  await page.getByRole('button', { name: 'Open: Filter tab-furnace for Kitchen furnace' }).click();
  await expect(page.getByTestId('tablet-maintenance-record')).toBeVisible();
  await page.getByTestId('tablet-maintenance-edit-schedule').first().click();
  await page.getByTestId('tablet-maintenance-schedule-interval').fill('6');
  await page.getByTestId('tablet-maintenance-schedule-save').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toBeVisible();
  await enterPin(page, OWNER_PIN);
  await expect.poll(async () => (await filterOf('tab-furnace')).intervalValue, { timeout: 15_000 }).toBe(6);
  expect((await asset('tab-furnace').get()).get('name')).toBe('Kitchen furnace');
  const audit = await householdRef.collection('auditLogs').where('action', '==', 'device.action').get();
  expect(audit.docs.some((d) => d.get('details')?.capability === 'maintenance.editSchedules' && d.get('level') === 'pin')).toBe(true);
  await page.keyboard.press('Escape');
});

test('the record sheet lists the newest logs; a delete is confirmed first, even with an open PIN session', async ({}, testInfo) => {
  desktopOnly(testInfo);
  // Six logs whose document ids run oldest first: the sheet must show the newest five by date.
  const logs = householdRef.collection('maintenance');
  for (let year = 2020; year <= 2025; year += 1) {
    await logs.doc(`tab-log-${year}`).set({ householdId: householdRef.id, targetType: 'home_asset', assetId: 'tab-furnace', title: `Service ${year}`, item: `Service ${year}`, date: `${year}-06-01`, type: 'routine', createdAt: 'x', updatedAt: 'x' });
  }
  const page = tabletPage();
  // The owner stays chosen with the PIN session from the schedule edit (no "Done" here).
  await openMaintenance(page);
  await page.getByRole('button', { name: 'Open: Filter tab-furnace for Kitchen furnace' }).click();
  await expect(page.getByTestId('tablet-maintenance-log-tab-log-2025')).toBeVisible();
  await expect(page.getByTestId('tablet-maintenance-log-tab-log-2020')).toHaveCount(0);
  // Delete asks first, naming the log; Cancel keeps it.
  await page.getByTestId('tablet-maintenance-delete-log-tab-log-2025').click();
  await expect(page.getByTestId('tablet-maintenance-delete-confirm')).toContainText('Delete maintenance log "Service 2025"?');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('tablet-maintenance-delete-confirm')).toHaveCount(0);
  expect((await logs.doc('tab-log-2025').get()).exists).toBe(true);
  // Confirmed, it is deleted (the PIN pad only if the session ended meanwhile).
  await page.getByTestId('tablet-maintenance-delete-log-tab-log-2025').click();
  await page.getByTestId('tablet-maintenance-delete-confirm-button').click();
  if (await page.getByTestId('who-is-here').isVisible().catch(() => false)) await pick(page, OWNER_UID);
  if (await page.getByTestId('pin-pad').isVisible().catch(() => false)) await enterPin(page, OWNER_PIN);
  await expect.poll(async () => (await logs.doc('tab-log-2025').get()).exists, { timeout: 15_000 }).toBe(false);
  await page.keyboard.press('Escape');
});

test('Snooze for a face-chosen person (no PIN): "Snoozed until" shows, and Undo puts the due day back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedAsset('tab-snooze', 'Kitchen vent', 'Kitchen');
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  // One card per schedule at all times: the most cards for this schedule seen at once, from the
  // Snooze through the Undo (its status changes twice; the card must update in place, never a
  // second card entering while the old one leaves).
  await page.evaluate(() => {
    const scope = window as unknown as { __snoozeRowsMax: number; __snoozeRowsObserver?: MutationObserver };
    const count = () => [...document.querySelectorAll('[data-testid="tablet-maintenance-needs"] li')].filter((li) => li.textContent?.includes('Filter tab-snooze')).length;
    scope.__snoozeRowsMax = count();
    scope.__snoozeRowsObserver?.disconnect();
    scope.__snoozeRowsObserver = new MutationObserver(() => { scope.__snoozeRowsMax = Math.max(scope.__snoozeRowsMax, count()); });
    scope.__snoozeRowsObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  const mostCardsAtOnce = () => page.evaluate(() => (window as unknown as { __snoozeRowsMax: number }).__snoozeRowsMax);
  await page.getByRole('button', { name: 'Snooze 1 week: Filter tab-snooze for Kitchen vent' }).click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  const week = chicagoDayPlus(7);
  await expect.poll(async () => (await filterOf('tab-snooze')).snoozedUntil, { timeout: 15_000 }).toBe(week);
  expect((await filterOf('tab-snooze')).nextDueDate).toBe(week);
  // The same card stays in Needs doing, muted, saying until when.
  const card = page.getByTestId('tablet-maintenance-needs').getByRole('listitem').filter({ hasText: 'Filter tab-snooze' });
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('data-snoozed', 'true');
  await expect(card).toContainText('Snoozed until');
  // This snooze's own Undo (an earlier toast may still be up).
  await page.locator('li').filter({ hasText: 'Filter tab-snooze for Kitchen vent' }).getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await filterOf('tab-snooze')).nextDueDate, { timeout: 15_000 }).toBe(chicagoDay());
  expect((await filterOf('tab-snooze')).snoozedUntil).toBeUndefined();
  await expect(card).toHaveCount(1);
  await expect(card).not.toContainText('Snoozed until');
  await expect(card).not.toHaveAttribute('data-snoozed', 'true');
  expect(await mostCardsAtOnce()).toBe(1);
  await page.evaluate(() => (window as unknown as { __snoozeRowsObserver?: MutationObserver }).__snoozeRowsObserver?.disconnect());
});

test('Log service on a vehicle service due by mileage asks for the odometer, records the tablet and raises the odometer; Undo reverts', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedCar();
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  // Vehicles have no room: they are listed under All rooms.
  await page.getByRole('button', { name: 'All rooms' }).click();
  await page.getByRole('button', { name: `Log service: Oil change tab-car for ${CAR_NAME}` }).click();
  const dialog = page.getByTestId('tablet-maintenance-log');
  await expect(dialog).toBeVisible();
  // MA3-2: Save leads and has the focus (no keyboard over the form); no name to type, since
  // the person chosen next is recorded; provider, cost and notes wait behind "Add details".
  const save = dialog.getByTestId('tablet-maintenance-log-save');
  await expect(save).toHaveText('Save and mark done');
  await expect(save).toBeFocused();
  await expect(dialog.getByText(/Done by/)).toHaveCount(0);
  await expect(dialog.getByPlaceholder('Done by (optional)')).toHaveCount(0);
  const toggle = dialog.getByTestId('tablet-maintenance-log-details-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(dialog.getByLabel('Cost (optional)')).toBeHidden();
  // The odometer prompt, prefilled with the recorded reading.
  const odometer = dialog.getByTestId('tablet-maintenance-log-mileage');
  await expect(odometer).toHaveValue('24000');
  await odometer.fill('25100');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await dialog.getByLabel('Service provider or technician (optional)').fill('Corner Garage E2E');
  await dialog.getByLabel('Cost (optional)').fill('45');
  await save.click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(async () => ((await oilOf()).lastCompletion as { byUid?: string } | undefined)?.byUid, { timeout: 15_000 }).toBe(OWNER_UID);
  expect(await oilOf()).toMatchObject({ lastCompletedMileage: 25_100, nextDueMileage: 30_100, lastCompletedDate: chicagoDay() });
  // The owner holds maintenance.edit: the reading raises the vehicle's odometer.
  expect((await car().get()).get('currentMileage')).toBe(25_100);
  const logs = await householdRef.collection('maintenance').where('vehicleId', '==', CAR_ID).get();
  expect(logs.size).toBe(1);
  expect(logs.docs[0].get('mileage')).toBe(25_100);
  expect(logs.docs[0].get('doneByUid')).toBe(OWNER_UID);
  // The optional service provider is a separate field from who logged it (MA3-2).
  expect(logs.docs[0].get('serviceProvider')).toBe('Corner Garage E2E');
  expect(logs.docs[0].get('cost')).toBe(45);
  expect(logs.docs[0].get('deviceAttribution')).toMatchObject({ deviceId: tablet!.deviceId, actorUid: OWNER_UID, level: 'face' });
  await page.locator('li').filter({ hasText: `Oil change tab-car for ${CAR_NAME}` }).getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await householdRef.collection('maintenance').where('vehicleId', '==', CAR_ID).get()).size, { timeout: 15_000 }).toBe(0);
  expect(await oilOf()).toMatchObject({ lastCompletedMileage: 20_000, nextDueMileage: 25_000, nextDueDate: chicagoDay() });
  expect((await oilOf()).lastCompletion).toBeUndefined();
  expect((await car().get()).get('currentMileage')).toBe(24_000);
  await page.getByRole('button', { name: /^Kitchen, / }).click();
});

test("a room with nothing due says it is up to date; the household's work stays on screen and the badge counts all of it (MA3-1)", async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  const count = async (testId: string) => Number((await page.getByTestId(testId).first().textContent())?.trim());
  // The badge counts the whole household: the room's items plus everything elsewhere.
  await expect(page.getByTestId('tablet-maintenance-room-count')).toBeVisible();
  expect(await count('tablet-maintenance-count')).toBe(await count('tablet-maintenance-room-count') + await count('tablet-maintenance-elsewhere-count'));
  // The record's room changes to one with nothing due: it leads with "Attic is up to date".
  await householdRef.collection('devices').doc(tablet!.deviceId).update({ room: 'Attic' });
  try {
    await expect(page.getByTestId('tablet-maintenance-needs')).toHaveAttribute('data-room', 'Attic', { timeout: 15_000 });
    await expect(page.getByTestId('tablet-maintenance-room')).toContainText('Attic is up to date');
    await expect(page.getByTestId('tablet-maintenance-room-count')).toHaveText('0');
    const elsewhere = page.getByTestId('tablet-maintenance-elsewhere');
    await expect(elsewhere.getByRole('checkbox', { name: 'Mark done: Filter tab-furnace for Kitchen furnace' })).toBeVisible();
    await expect(elsewhere.getByRole('checkbox', { name: 'Mark done: Filter tab-garage for Garage heater' })).toBeVisible();
    expect(await count('tablet-maintenance-count')).toBe(await count('tablet-maintenance-elsewhere-count'));
    expect(await count('tablet-maintenance-count')).toBeGreaterThan(0);
  } finally {
    await householdRef.collection('devices').doc(tablet!.deviceId).update({ room: 'Kitchen' });
  }
  await expect(page.getByTestId('tablet-maintenance-needs')).toHaveAttribute('data-room', 'Kitchen', { timeout: 15_000 });
});

test('Coming up, the home health score and Assets (room first); an asset opens its details, never its private ones, also at 1263x722 (MA3-5)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedHvac();
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  await expect(page.getByTestId('tablet-maintenance-health')).toBeVisible();
  // Due in a month: in Coming up, not in Needs doing.
  await expect(page.getByTestId('tablet-maintenance-coming-up')).toContainText(`Replace HVAC filter · ${HVAC_NAME}`);
  await expect(page.getByTestId('tablet-maintenance-needs')).not.toContainText(HVAC_NAME);
  await page.getByTestId('tablet-maintenance-tab-assets').click();
  await expect(page.getByTestId('tablet-maintenance-tab-assets')).toHaveAttribute('aria-selected', 'true');
  const here = page.locator('section').filter({ has: page.getByRole('heading', { name: 'In Kitchen' }) });
  await expect(here.getByTestId('tablet-maintenance-asset-tab-furnace')).toBeVisible();
  const rest = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Elsewhere in the household' }) });
  await expect(rest.getByTestId(`tablet-maintenance-asset-${HVAC_ID}`)).toBeVisible();
  expect(await smallControls(page)).toEqual([]);
  await page.getByTestId(`tablet-maintenance-asset-${HVAC_ID}`).click();
  const sheet = page.getByTestId('tablet-maintenance-record');
  await expect(sheet).toBeVisible();
  // Details read without a face or a PIN.
  await expect(page.getByTestId('who-is-here')).toHaveCount(0);
  await expect(sheet.getByTestId('tablet-maintenance-details')).toContainText('Hallway');
  await expect(sheet.getByTestId('tablet-maintenance-notes')).toContainText('16 x 25 x 1');
  const schedule = sheet.getByTestId('tablet-maintenance-schedule-0');
  await expect(schedule).toContainText('Every 3 months');
  await expect(schedule).toContainText('Filter size 16 x 25 x 1');
  await expect(schedule).toContainText('Last done');
  await expect(schedule).toContainText('Next due');
  await expect(sheet).not.toContainText('E2E-SERIAL-PRIVATE');
  await expect(sheet).not.toContainText('4,321');
  await expect(schedule.getByTestId('tablet-maintenance-log-schedule')).toHaveText('Log replacement');
  // A checklist item is never due: nothing to complete, as on a phone; it can still be edited (PIN).
  const checklist = sheet.getByTestId('tablet-maintenance-schedule-1');
  await expect(checklist).toContainText('Check thermostat batteries');
  await expect(checklist.getByTestId('tablet-maintenance-log-schedule')).toHaveCount(0);
  await expect(checklist.getByTestId('tablet-maintenance-edit-schedule')).toBeVisible();
  expect(await smallControls(page)).toEqual([]);
  // At 1263x722 (the URL bar showing) the sheet scrolls inside: its last actions are reachable.
  await page.setViewportSize({ width: 1263, height: 722 });
  try {
    const last = sheet.getByTestId('tablet-maintenance-delete-record');
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    await page.setViewportSize({ width: 1263, height: 818 });
  }
  await page.keyboard.press('Escape');
  await page.getByTestId('tablet-maintenance-tab-needs').click();
});

test('Log replacement from an asset (face, the completion, Undo) and Add filter to list (face, shopping.add) (MA3-5)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedHvac();
  // A list to add to, whatever else the household has.
  await householdRef.collection('shopping-lists').doc(LIST_ID).set({ name: '0 Tablet maintenance E2E', createdAt: new Date().toISOString() });
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  await page.getByTestId('tablet-maintenance-tab-assets').click();
  await page.getByTestId(`tablet-maintenance-asset-${HVAC_ID}`).click();
  const sheet = page.getByTestId('tablet-maintenance-record');
  await sheet.getByTestId('tablet-maintenance-schedule-0').getByTestId('tablet-maintenance-log-schedule').click();
  const dialog = page.getByTestId('tablet-maintenance-log');
  await expect(dialog).toBeVisible();
  const save = dialog.getByTestId('tablet-maintenance-log-save');
  await expect(save).toHaveText('Save and mark done');
  await save.click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(async () => ((await hvacFilter()).lastCompletion as { byUid?: string } | undefined)?.byUid, { timeout: 15_000 }).toBe(OWNER_UID);
  expect((await hvacFilter()).lastCompletedDate).toBe(chicagoDay());
  const logs = await householdRef.collection('maintenance').where('assetId', '==', HVAC_ID).get();
  expect(logs.size).toBe(1);
  expect(logs.docs[0].get('deviceAttribution')).toMatchObject({ deviceId: tablet!.deviceId, actorUid: OWNER_UID, level: 'face' });
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await hvacFilter()).lastCompletion, { timeout: 15_000 }).toBeUndefined();
  await expect.poll(async () => (await householdRef.collection('maintenance').where('assetId', '==', HVAC_ID).get()).size, { timeout: 15_000 }).toBe(0);
  // Add filter to list: the filter, its size from the notes, onto the household's list.
  await forget(page);
  await page.getByTestId(`tablet-maintenance-asset-${HVAC_ID}`).click();
  const add = sheet.getByTestId('tablet-maintenance-add-filter');
  await expect(add).toHaveText(/^Add filter to /, { timeout: 15_000 });
  await expect(add).toBeEnabled();
  await add.click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect.poll(async () => {
    const lists = await householdRef.collection('shopping-lists').get();
    for (const listDoc of lists.docs) {
      const added = await listDoc.ref.collection('items').where('name', '==', HVAC_FILTER_ENTRY).get();
      if (!added.empty) return added.docs[0].get('addedByUid');
    }
    return null;
  }, { timeout: 15_000 }).toBe(OWNER_UID);
  // The next test's openMaintenance closes the sheet (Escape may first go to the Undo toast).
});

test('Vehicles and History are read-only lists that open their record; a vehicle shows no VIN or plate (MA3-5)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedCar();
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  await page.getByTestId('tablet-maintenance-tab-vehicles').click();
  const row = page.getByTestId(`tablet-maintenance-vehicle-${CAR_ID}`);
  await expect(row).toContainText('2018 Honda Fit');
  await expect(row).toContainText('24,000 mi');
  expect(await smallControls(page)).toEqual([]);
  await row.click();
  const sheet = page.getByTestId('tablet-maintenance-record');
  await expect(sheet.getByTestId('tablet-maintenance-details')).toContainText('24,000 mi');
  await expect(sheet.getByTestId('tablet-maintenance-schedule-0')).toContainText('Every 5,000 miles');
  await expect(sheet).not.toContainText('E2E-VIN-PRIVATE');
  await expect(sheet).not.toContainText('E2E-PLATE-PRIVATE');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  // History: every log, newest first; a row opens its record (tab-log-2024 is on the Kitchen furnace).
  await page.getByTestId('tablet-maintenance-tab-history').click();
  const entry = page.getByTestId('tablet-maintenance-history-tab-log-2024');
  await expect(entry).toContainText('Service 2024 · Kitchen furnace');
  expect(await smallControls(page)).toEqual([]);
  await entry.getByRole('button').click();
  await expect(page.getByTestId('tablet-maintenance-record')).toContainText('Kitchen furnace');
  await page.keyboard.press('Escape');
  await page.getByTestId('tablet-maintenance-tab-needs').click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('offline: Done waits on the tablet and syncs once when the connection is back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedAsset('tab-offline', 'Kitchen boiler', 'Kitchen');
  const page = tabletPage();
  await forget(page);
  await openMaintenance(page);
  await expect(markDone(page, 'tab-offline', 'Kitchen boiler')).toBeVisible();
  await tablet!.context.setOffline(true);
  await markDone(page, 'tab-offline', 'Kitchen boiler').click();
  await pick(page, OWNER_UID);
  await expect(page.getByText('Saved on this tablet. It syncs when the connection is back.').first()).toBeVisible();
  expect((await filterOf('tab-offline')).lastCompletion).toBeUndefined();
  await tablet!.context.setOffline(false);
  await expect.poll(async () => ((await filterOf('tab-offline')).lastCompletion as { byUid?: string } | undefined)?.byUid, { timeout: 45_000 }).toBe(OWNER_UID);
  expect((await householdRef.collection('maintenance').where('assetId', '==', 'tab-offline').get()).size).toBe(1);
});

test('the section switched off leaves the rail; a removed tablet stops', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await householdRef.collection('devices').doc(tablet!.deviceId).update({ 'sections.maintenance': false });
  await page.getByTestId('tablet-rail-more').click();
  await expect(page.getByTestId('tablet-more-maintenance')).toHaveCount(0, { timeout: 15_000 });
  await page.keyboard.press('Escape');
  await householdRef.collection('devices').doc(tablet!.deviceId).update({ 'sections.maintenance': true });
  await removeEveryTablet();
  await expect(page.getByText('This tablet was removed.')).toBeVisible({ timeout: 30_000 });
});
