import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import {
  TABLET_VIEWPORTS,
  createDeviceCode,
  householdRef,
  openTabletContext,
  pairWithCode,
  prepareHousehold,
  removeEveryTablet,
  restoreHousehold,
  setOwnerPin,
  showAllTabletChores,
} from './devices-helpers';

// Home, Chores and Calendar on a registered wall tablet at 1263x818 (docs/modules/devices/README.md,
// "Tablet shell"; audit 3 HP3-1, CH3-2, CA3-1): one clock on Home, the finished Chores view,
// and one date-sorted Calendar timeline.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page } | null = null;
const tabletPage = () => tablet!.page;
const chores = householdRef.collection('chores');
const seeded: string[] = [];
const ASSET_ID = 'audit3-calendar-asset';
/** Chores this spec completed, with their stored data, put back afterwards. */
const restored = new Map<string, DocumentData>();

const ZONE = 'America/Chicago';
const dayIn = (offset: number) => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date());
  const date = new Date(`${today}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
const seedChore = async (id: string, task: string, day: string, fields: Record<string, unknown> = {}) => {
  seeded.push(id);
  await chores.doc(id).set({ task, dueDate: day, originalDueDate: day, isCompleted: false, subTasks: [], completedSubTasks: [], roomIds: [], assignedToUid: '', ...fields });
};

test.beforeAll(async () => {
  await prepareHousehold();
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await Promise.all(seeded.map((id) => chores.doc(id).delete().catch(() => undefined)));
  await Promise.all([...restored].map(([id, data]) => chores.doc(id).set(data)));
  await householdRef.collection('home-assets').doc(ASSET_ID).delete().catch(() => undefined);
  await restoreHousehold();
});

test('setup: the owner pairs a tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Audit tablet', 'Kitchen');
  tablet = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  await pairWithCode(tabletPage(), code);
});

test('HP3-1: Home shows one clock: the top bar has the time and date, the subtitle only the household name', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await expect(page.getByTestId('tablet-view-home')).toBeVisible();
  await expect(page.getByTestId('tablet-clock')).toHaveText(/\d{1,2}:\d{2}/);
  await expect(page.getByTestId('tablet-date')).toBeVisible();
  await expect(page.getByTestId('dashboard-household-name')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('dashboard-time')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-date')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-weather-line')).toHaveCount(0);
});

test('CA3-1: Calendar is one timeline in date order; a snoozed reminder sits at the date it shows', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await householdRef.collection('home-assets').doc(ASSET_ID).set({
    name: 'Audit3 Furnace', category: 'Appliance', status: 'active',
    schedules: [
      // Maintenance's own urgency order puts the due-soon one first and the snoozed one after it.
      { id: 'audit3-soon', mode: 'scheduled', scheduleName: 'Audit3 test smoke alarms', frequencyType: 'months', intervalValue: 6, nextDueDate: dayIn(5) },
      { id: 'audit3-snoozed', mode: 'scheduled', scheduleName: 'Audit3 replace filter', frequencyType: 'months', intervalValue: 3, nextDueDate: dayIn(3), snoozedUntil: dayIn(3), snoozedFrom: dayIn(1) },
    ],
    createdAt: '2026-01-20T17:00:00.000Z', updatedAt: '2026-01-20T17:00:00.000Z',
  });
  await seedChore('audit3-cal-chore', 'Audit3 water the ferns', dayIn(4));
  const page = tabletPage();
  await page.getByTestId('tablet-rail-calendar').click();
  const view = page.getByTestId('tablet-view-calendar');
  await expect(view).toBeVisible();
  const upcoming = view.getByTestId('tablet-calendar-group-upcoming');
  await expect(upcoming.getByText('Audit3 replace filter')).toBeVisible({ timeout: 20_000 });
  await expect(upcoming.getByText('Audit3 water the ferns')).toBeVisible();
  const rows = await upcoming.locator('li').allTextContents();
  const at = (text: string) => rows.findIndex((row) => row.includes(text));
  expect(at('Audit3 replace filter')).toBeGreaterThanOrEqual(0);
  expect(at('Audit3 replace filter'), 'the snoozed reminder (day 3) before the chore (day 4)').toBeLessThan(at('Audit3 water the ferns'));
  expect(at('Audit3 water the ferns'), 'the chore (day 4) before the due-soon reminder (day 5)').toBeLessThan(at('Audit3 test smoke alarms'));
  // Headings in time order: Overdue, Today, Upcoming (each only when it has rows).
  const headings = await view.locator('h2').allTextContents();
  const order = ['Overdue', 'Today', 'Upcoming'].filter((label) => headings.includes(label));
  expect(headings.filter((label) => order.includes(label))).toEqual(order);
});

test('CH3-2: when the last chore of the day is done, Chores says so with the count, who did what and what comes next', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await seedChore('audit3-today', 'Audit3 wipe the counters', dayIn(0));
  await seedChore('audit3-tomorrow', 'Audit3 sort the recycling', dayIn(1));
  const page = tabletPage();
  await page.getByTestId('tablet-rail-chores').click();
  const view = page.getByTestId('tablet-view-chores');
  // A chore with no room is under "Elsewhere in the house" on the Kitchen tablet (CH3-6).
  await showAllTabletChores(page);
  await expect(view.getByTestId('tablet-chore-audit3-today')).toBeVisible({ timeout: 20_000 });
  // Opening the view with work left shows the list, never the finished state.
  await expect(view.getByTestId('tablet-chores-finished')).toHaveCount(0);

  // Everything due today or earlier is completed elsewhere (as on a phone); the stored
  // documents are put back afterwards.
  const today = dayIn(0);
  const open = await chores.where('isCompleted', '==', false).get();
  for (const doc of open.docs) {
    const due = String(doc.get('originalDueDate') ?? doc.get('dueDate') ?? '').slice(0, 10);
    if (!due || due > today) continue;
    if (!seeded.includes(doc.id)) restored.set(doc.id, doc.data());
    await doc.ref.update({ isCompleted: true, completedAt: new Date().toISOString(), completedAtServer: FieldValue.serverTimestamp(), completedByUid: 'e2e-owner-uid' });
  }

  await expect(view.getByTestId('tablet-chores-all-done')).toContainText('All done for today', { timeout: 20_000 });
  await expect(view.getByTestId('tablet-chores-done-count')).toHaveText(/^\d+ chores? done$/);
  // The leaderboard is on in the seed: today's points (credited to the owner) and the household's streak (today counts).
  await expect(view.getByTestId('tablet-chores-points')).toHaveText(/^\d+ points? earned$/, { timeout: 20_000 });
  await expect(view.getByTestId('tablet-chores-streak')).toHaveText(/^\d+-day streak$/);
  await expect(view.getByTestId('tablet-chores-done-today')).toContainText('Audit3 wipe the counters');
  await expect(view.getByRole('heading', { name: 'Coming up tomorrow' })).toBeVisible();
  await expect(view.getByTestId('tablet-chores-next')).toContainText('Audit3 sort the recycling');
  await expect(view.getByText('Nothing is due today.')).toHaveCount(0);
  // The finished state fits the tablet without the page itself scrolling sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
