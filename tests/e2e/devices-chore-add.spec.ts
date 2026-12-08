import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { FieldValue } from 'firebase-admin/firestore';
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

// CH3-7 (owner decision OD-9c): adding a one-time chore on a wall tablet in the Kitchen, against
// the emulators (docs/modules/devices/README.md, "Tablet shell", Chores; docs/modules/chores/
// README.md). Chips from the household's chore library (this room's first) and Other…, the room
// preset to the tablet's, Today and Unassigned by default, no reward field; Add is a face-level
// device action with Undo; naming someone else is refused without chores.assign; at 1263x722 the
// sheet's Add stays reachable and nothing scrolls sideways.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');
const OWNER_UID = 'e2e-owner-uid';
const MEMBER_UID = 'e2e-member-uid';
const TASKS = ['Wipe counters', 'E2E tablet added chore', 'E2E chore for Sam', 'E2E short tablet chore', 'E2E chore in a gone room'];
const GARAGE = { name: 'Garage', icon: 'Warehouse' };

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page } | null = null;
let memberPermissions: unknown;
const tabletPage = () => tablet!.page;
const member = () => householdRef.collection('members').doc(MEMBER_UID);
const named = async (task: string) => (await householdRef.collection('chores').where('task', '==', task).get()).docs;
const removeAdded = async () => {
  for (const task of TASKS) await Promise.all((await named(task)).map((snap) => snap.ref.delete()));
};

const openChores = async (page: Page) => {
  await page.getByTestId('tablet-rail-chores').click();
  await expect(page.getByTestId('tablet-view-chores')).toBeVisible();
  await expect(page.getByTestId('tablet-chore-add-open')).toBeVisible({ timeout: 20_000 });
};

/** Chooses a person when the tablet asks who is here (it does not while one is remembered). */
const pickIfAsked = async (page: Page, uid: string) => {
  const who = page.getByTestId('who-is-here');
  if (await who.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await promptReady(page, 'who-is-here');
    await page.getByTestId(`who-person-${uid}`).click();
  }
};

/** Forgets the remembered person, so the next action asks again. */
const forget = async (page: Page) => {
  await page.getByTestId('tablet-done').click({ timeout: 2_000 }).catch(() => undefined);
};

test.beforeAll(async () => {
  await prepareHousehold();
  await householdRef.update({ devicePolicy: { pointsPin: 'off' } });
  memberPermissions = (await member().get()).get('permissions');
  await removeAdded();
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await removeAdded();
  await member().update({ permissions: memberPermissions ?? FieldValue.delete() }).catch(() => undefined);
  await householdRef.collection('rooms').doc('garage').set(GARAGE).catch(() => undefined);
  await householdRef.update({ devicePolicy: FieldValue.delete() }).catch(() => undefined);
  await restoreHousehold();
});

test('setup: the owner pairs a Kitchen tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Kitchen add chore tablet', 'Kitchen');
  tablet = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  await pairWithCode(tabletPage(), code);
});

test('CH3-7: library chips with this room first, Kitchen, Today and Unassigned preset, no reward field; Add and its Undo', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await page.getByTestId('tablet-chore-add-open').click();
  const sheet = page.getByTestId('tablet-chore-add');
  await expect(sheet).toBeVisible();
  // The seeded library's kitchen chore comes first; the common chores follow; then Other….
  const chips = sheet.getByTestId('tablet-chore-add-chip');
  await expect(chips.first()).toHaveText('Reset the kitchen');
  await expect(sheet.getByTestId('tablet-chore-add-chips')).toContainText('Wipe counters');
  await expect(sheet.getByTestId('tablet-chore-add-other')).toBeVisible();
  await expect(sheet.getByTestId('tablet-chore-add-room-kitchen')).toHaveAttribute('aria-pressed', 'true');
  await expect(sheet.getByTestId('tablet-chore-add-today')).toHaveAttribute('aria-pressed', 'true');
  await expect(sheet.getByTestId('tablet-chore-add-unassigned')).toHaveAttribute('aria-pressed', 'true');
  // No reward, points, steps or repeat here: no field at all until Other….
  await expect(sheet.locator('input, textarea, select, [role="spinbutton"], [role="switch"]')).toHaveCount(0);
  await expect(sheet.getByTestId('tablet-chore-add-submit')).toBeDisabled();
  // Kid profiles are not offered as assignees (HO-15d).
  await expect(sheet.getByTestId('tablet-chore-add-people')).not.toContainText('Mia Kid');

  await sheet.getByTestId('tablet-chore-add-chip').filter({ hasText: 'Wipe counters' }).click();
  await sheet.getByTestId('tablet-chore-add-submit').click();
  await pickIfAsked(page, MEMBER_UID);
  await expect(sheet).toBeHidden({ timeout: 15_000 });
  await expect.poll(async () => (await named('Wipe counters')).length, { timeout: 15_000 }).toBe(1);
  const stored = (await named('Wipe counters'))[0].data();
  expect(stored).toMatchObject({ roomIds: ['kitchen'], assignedToUid: '', sourceType: 'temporary', createdByUid: MEMBER_UID, isCompleted: false, noReward: true });
  expect(stored.points).toBeUndefined();
  expect(stored.subTasks).toBeUndefined();
  expect(stored.recurrence).toBeUndefined();
  await expect(page.getByText('Added Wipe counters.').first()).toBeVisible();
  // It shows in this room's list, marked "No points" (CH3-7: nobody earns from a chore added at face level).
  const addedId = (await named('Wipe counters'))[0].id;
  await expect(page.getByTestId('tablet-chores-here')).toContainText('Wipe counters', { timeout: 15_000 });
  await expect(page.getByTestId(`tablet-chore-no-points-${addedId}`)).toHaveText('No points');
  await page.getByTestId(`tablet-chore-open-${addedId}`).click();
  await expect(page.getByTestId('tablet-chore-sheet')).toContainText('No points');
  await page.getByTestId('tablet-chore-sheet-close').click();

  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await named('Wipe counters')).length, { timeout: 15_000 }).toBe(0);
});

test('CH3-7: Other… with a typed name, another room and Tomorrow, for the person adding it', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await page.getByTestId('tablet-chore-add-open').click();
  const sheet = page.getByTestId('tablet-chore-add');
  await sheet.getByTestId('tablet-chore-add-other').click();
  await sheet.getByTestId('tablet-chore-add-name').fill('E2E tablet added chore');
  await sheet.getByTestId('tablet-chore-add-room-garage').click();
  await sheet.getByTestId('tablet-chore-add-tomorrow').click();
  await sheet.getByTestId('tablet-chore-add-me').click();
  await sheet.getByTestId('tablet-chore-add-submit').click();
  await pickIfAsked(page, OWNER_UID);
  await expect.poll(async () => (await named('E2E tablet added chore')).length, { timeout: 15_000 }).toBe(1);
  const stored = (await named('E2E tablet added chore'))[0].data();
  expect(stored).toMatchObject({ roomIds: ['garage'], assignedToUid: OWNER_UID, createdByUid: OWNER_UID, sourceType: 'temporary' });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  expect(stored.originalDueDate > today).toBe(true);
});

test('CH3-7: naming someone else is refused without chores.assign, and allowed with it', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await member().update({ permissions: { 'chores.assign': false, 'chores.create': true } });
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await page.getByTestId('tablet-chore-add-open').click();
  const sheet = page.getByTestId('tablet-chore-add');
  await sheet.getByTestId('tablet-chore-add-other').click();
  await sheet.getByTestId('tablet-chore-add-name').fill('E2E chore for Sam');
  await sheet.getByTestId(`tablet-chore-add-person-${OWNER_UID}`).click();
  await sheet.getByTestId('tablet-chore-add-submit').click();
  await pickIfAsked(page, MEMBER_UID);
  await expect(page.getByText(/role doesn't allow that/).first()).toBeVisible({ timeout: 15_000 });
  expect(await named('E2E chore for Sam')).toHaveLength(0);
  // The sheet stays open with what was chosen. Someone allowed adds it (a new person: the sheet is reopened).
  await expect(sheet).toBeVisible();
  await sheet.getByTestId('tablet-chore-add-cancel').click();
  await forget(page);
  await page.getByTestId('tablet-chore-add-open').click();
  await sheet.getByTestId('tablet-chore-add-other').click();
  await sheet.getByTestId('tablet-chore-add-name').fill('E2E chore for Sam');
  await sheet.getByTestId(`tablet-chore-add-person-${MEMBER_UID}`).click();
  await sheet.getByTestId('tablet-chore-add-submit').click();
  await pickIfAsked(page, OWNER_UID);
  await expect.poll(async () => (await named('E2E chore for Sam')).length, { timeout: 15_000 }).toBe(1);
  expect((await named('E2E chore for Sam'))[0].data()).toMatchObject({ assignedToUid: MEMBER_UID, createdByUid: OWNER_UID });
  await expect(page.getByText('Added E2E chore for Sam for Sam Member.').first()).toBeVisible();
});

test('CH3-7: a room removed meanwhile is refused with what to do, and the sheet keeps what was chosen', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await page.getByTestId('tablet-chore-add-open').click();
  const sheet = page.getByTestId('tablet-chore-add');
  await sheet.getByTestId('tablet-chore-add-other').click();
  await sheet.getByTestId('tablet-chore-add-name').fill('E2E chore in a gone room');
  await sheet.getByTestId('tablet-chore-add-room-garage').click();
  await householdRef.collection('rooms').doc('garage').delete();
  await sheet.getByTestId('tablet-chore-add-submit').click();
  await pickIfAsked(page, OWNER_UID);
  await expect(page.getByText('That room is gone. Choose another.').first()).toBeVisible({ timeout: 15_000 });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('tablet-chore-add-name')).toHaveValue('E2E chore in a gone room');
  expect(await named('E2E chore in a gone room')).toHaveLength(0);
  await householdRef.collection('rooms').doc('garage').set(GARAGE);
  await sheet.getByTestId('tablet-chore-add-cancel').click();
  await expect(sheet).toBeHidden();
});

test('at 1263x722 the sheet scrolls inside, Add stays reachable, and nothing scrolls sideways', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.setViewportSize({ width: 1263, height: 722 });
  await forget(page);
  await openChores(page);
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(sideways).toBeLessThanOrEqual(0);
  await page.getByTestId('tablet-chore-add-open').click();
  const sheet = page.getByTestId('tablet-chore-add');
  await sheet.getByTestId('tablet-chore-add-other').click();
  await sheet.getByTestId('tablet-chore-add-name').fill('E2E short tablet chore');
  const submit = sheet.getByTestId('tablet-chore-add-submit');
  await expect(submit).toBeInViewport();
  const box = await submit.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(48);
  await sheet.getByTestId('tablet-chore-add-people').scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport();
  await sheet.getByTestId('tablet-chore-add-cancel').click();
  await expect(sheet).toBeHidden();
  expect(await named('E2E short tablet chore')).toHaveLength(0);
});
