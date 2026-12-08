import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { FieldValue } from 'firebase-admin/firestore';
import {
  KID,
  OWNER_PIN,
  TABLET_VIEWPORTS,
  createDeviceCode,
  enterPin,
  promptReady,
  householdRef,
  openTabletContext,
  pairWithCode,
  prepareHousehold,
  removeEveryTablet,
  restoreHousehold,
  setOwnerPin,
  showAllTabletChores,
} from './devices-helpers';

// Chores on a registered wall tablet against the emulators (docs/modules/devices/README.md,
// "Device actions"; design 9-11; WT-6a, WT-8, WT-20, WT-22, CH-12b, HP-33e): at 1263x818,
// a face-chosen person completes a chore and is credited; Undo puts it back; with the
// points-PIN setting a completion needs the person's PIN; Take; offline, then online, with
// exactly one completion stored.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');
const OWNER_UID = 'e2e-owner-uid';

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page } | null = null;
const tabletPage = () => tablet!.page;
const chore = (id: string) => householdRef.collection('chores').doc(id);
const seeded: string[] = [];

/** Noon of today's household day (America/Chicago) as an ISO instant: the same day whether read by its date part or in the household zone, at any hour the suite runs. */
const householdNoonIso = () => `${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date())}T18:00:00.000Z`;

/** An open chore due today (the server judges eligibility by the household day). */
const seedChore = async (id: string, fields: Record<string, unknown> = {}) => {
  seeded.push(id);
  await chore(id).set({
    task: `Tablet chore ${id}`, dueDate: householdNoonIso(), isCompleted: false, subTasks: [], completedSubTasks: [], roomIds: [],
    assignedToUid: '', assignedToDisplayName: 'Unassigned', ...fields,
  });
};

const openChores = async (page: Page) => {
  await page.getByTestId('tablet-rail-chores').click();
  await expect(page.getByTestId('tablet-view-chores')).toBeVisible();
  // These chores have no room: on the Kitchen tablet they are under "Elsewhere in the house" (CH3-6).
  await showAllTabletChores(page);
};

const pick = async (page: Page, uid: string) => {
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await promptReady(page, 'who-is-here');
  await page.getByTestId(`who-person-${uid}`).click();
};

test.beforeAll(async () => {
  await prepareHousehold();
  await householdRef.update({ devicePolicy: { pointsPin: 'off' } });
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await Promise.all(seeded.map((id) => chore(id).delete().catch(() => undefined)));
  await householdRef.update({ devicePolicy: FieldValue.delete() }).catch(() => undefined);
  await restoreHousehold();
});

test('setup: the owner sets a tablet PIN and pairs a tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Chores tablet', 'Kitchen');
  tablet = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  await pairWithCode(tabletPage(), code);
});

test('a face-chosen kid completes a chore and gets the credit; Undo puts it back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedChore('tablet-credit');
  const page = tabletPage();
  await openChores(page);
  await page.getByTestId('tablet-chore-done-tablet-credit').click();
  await pick(page, KID.uid);
  await expect.poll(async () => (await chore('tablet-credit').get()).get('completedByUid'), { timeout: 15_000 }).toBe(KID.uid);
  const stored = (await chore('tablet-credit').get()).data()!;
  expect(stored.deviceAttribution?.actorUid).toBe(KID.uid);
  expect(stored.deviceAttribution?.level).toBe('face');
  // Undo within the 10 s window.
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await chore('tablet-credit').get()).get('isCompleted'), { timeout: 15_000 }).toBe(false);
  expect((await chore('tablet-credit').get()).get('deviceAttribution')).toBeUndefined();
});

test('Take: an unassigned chore becomes the chosen person\'s', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedChore('tablet-take');
  const page = tabletPage();
  await openChores(page);
  // "Done" forgets the remembered kid: taking needs chores.assign, which the Child role lacks.
  await page.getByTestId('tablet-done').click().catch(() => undefined);
  await page.getByTestId('tablet-chore-take-tablet-take').click();
  await pick(page, OWNER_UID);
  await expect.poll(async () => (await chore('tablet-take').get()).get('assignedToUid'), { timeout: 15_000 }).toBe(OWNER_UID);
});

test('with the points PIN set to Everyone, a completion asks for the person\'s PIN', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await householdRef.update({ devicePolicy: { pointsPin: 'everyone' } });
  await seedChore('tablet-pin');
  const page = tabletPage();
  // "Done" forgets the remembered person.
  await page.getByTestId('tablet-done').click().catch(() => undefined);
  await openChores(page);
  await page.getByTestId('tablet-chore-done-tablet-pin').click();
  await pick(page, OWNER_UID);
  await expect(page.getByTestId('pin-pad')).toBeVisible();
  await enterPin(page, OWNER_PIN);
  await expect.poll(async () => (await chore('tablet-pin').get()).get('completedByUid'), { timeout: 15_000 }).toBe(OWNER_UID);
  expect((await chore('tablet-pin').get()).get('deviceAttribution')?.level).toBe('pin');
  await householdRef.update({ devicePolicy: { pointsPin: 'off' } });
});

test('offline: the completion waits on the tablet and syncs once when the connection is back', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedChore('tablet-offline');
  const page = tabletPage();
  await page.getByTestId('tablet-done').click().catch(() => undefined);
  await openChores(page);
  await tablet!.context.setOffline(true);
  await page.getByTestId('tablet-chore-done-tablet-offline').click();
  await pick(page, KID.uid);
  await expect(page.getByText('Saved on this tablet. It syncs when the connection is back.').first()).toBeVisible();
  expect((await chore('tablet-offline').get()).get('isCompleted')).toBe(false);
  await tablet!.context.setOffline(false);
  await expect.poll(async () => (await chore('tablet-offline').get()).get('isCompleted'), { timeout: 45_000 }).toBe(true);
  const stored = (await chore('tablet-offline').get()).data()!;
  expect(stored.completedByUid).toBe(KID.uid);
  // One completion, one ledger entry under the queued opId.
  const ops = await householdRef.collection('devices').get();
  const entries = (await Promise.all(ops.docs.map((d) => d.ref.collection('ops').where('targetPath', '==', chore('tablet-offline').path).get()))).flatMap((q) => q.docs);
  expect(entries).toHaveLength(1);
  expect(entries[0].id).toBe(stored.completionId);
  expect(entries[0].get('deviceCreatedAt')).toBeTruthy();
});

// EH-2: after a deploy, a tablet loaded before it calls server actions the new server does not
// know (409 with x-nextjs-action-not-found: 1, simulated here by answering every server action
// call that way). The completion is kept on the tablet (never applied, never dropped), the tablet
// reloads once when idle instead of waiting for the 45-minute update check, and the completion
// then syncs exactly once. With the skew still there after that reload, the guard holds: no
// second reload, and the change keeps waiting.
const SKEW_RELOAD_KEY = 'homehub.shell.skew-reload-at';
const skewAnswer = { status: 409, headers: { 'x-nextjs-action-not-found': '1', 'content-type': 'text/plain' }, body: 'Server Action unavailable.' };
const isServerAction = (method: string, headers: Record<string, string>) => method === 'POST' && 'next-action' in headers;

const completionEntries = async (choreId: string) => {
  const devices = await householdRef.collection('devices').get();
  return (await Promise.all(devices.docs.map((d) => d.ref.collection('ops').where('targetPath', '==', chore(choreId).path).get()))).flatMap((q) => q.docs);
};

test('deploy skew: the completion waits on the tablet, the tablet reloads once when idle, and it syncs once (EH-2)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(120_000);
  await seedChore('tablet-skew');
  const page = tabletPage();
  await page.evaluate((key) => window.localStorage.removeItem(key), SKEW_RELOAD_KEY);
  await page.getByTestId('tablet-done').click({ timeout: 2_000 }).catch(() => undefined);
  await openChores(page);
  let loads = 0;
  page.on('load', () => { loads += 1; });
  let refused = 0;
  // The old build's action ids are unknown until the page reloads onto the "new" build.
  await page.route('**/*', async (route) => {
    const request = route.request();
    if (loads === 0 && isServerAction(request.method(), request.headers())) {
      refused += 1;
      return route.fulfill(skewAnswer);
    }
    return route.fallback();
  });
  await page.getByTestId('tablet-chore-done-tablet-skew').click();
  await pick(page, KID.uid);
  await expect(page.getByText('Saved on this tablet. It syncs once HomeHub finishes updating.').first()).toBeVisible();
  expect(refused).toBeGreaterThan(0);
  expect((await chore('tablet-skew').get()).get('isCompleted')).toBe(false);
  // Idle (nobody chosen, the Undo window over): the tablet reloads by itself, once.
  await page.getByTestId('tablet-done').click({ timeout: 2_000 }).catch(() => undefined);
  await expect.poll(() => loads, { timeout: 60_000 }).toBe(1);
  await expect.poll(async () => (await chore('tablet-skew').get()).get('isCompleted'), { timeout: 45_000 }).toBe(true);
  const stored = (await chore('tablet-skew').get()).data()!;
  expect(stored.completedByUid).toBe(KID.uid);
  const entries = await completionEntries('tablet-skew');
  expect(entries).toHaveLength(1);
  expect(entries[0].id).toBe(stored.completionId);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  expect(loads).toBe(1);
});

test('deploy skew that outlasts the reload: no reload loop, and the change keeps waiting (EH-2)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(120_000);
  await seedChore('tablet-skew-loop');
  const page = tabletPage();
  // The previous test's reload is within the guard's 10 minutes.
  expect(await page.evaluate((key) => window.localStorage.getItem(key), SKEW_RELOAD_KEY)).toMatch(/^\d+$/);
  await page.getByTestId('tablet-done').click({ timeout: 2_000 }).catch(() => undefined);
  await openChores(page);
  let loads = 0;
  page.on('load', () => { loads += 1; });
  await page.route('**/*', (route) => (isServerAction(route.request().method(), route.request().headers()) ? route.fulfill(skewAnswer) : route.fallback()));
  await page.getByTestId('tablet-chore-done-tablet-skew-loop').click();
  await pick(page, KID.uid);
  await expect(page.getByText('Saved on this tablet. It syncs once HomeHub finishes updating.').first()).toBeVisible();
  await page.getByTestId('tablet-done').click({ timeout: 2_000 }).catch(() => undefined);
  // Well past the Undo window and several recovery checks: no reload.
  await page.waitForTimeout(20_000);
  expect(loads).toBe(0);
  expect((await chore('tablet-skew-loop').get()).get('isCompleted')).toBe(false);
  // Served the new build (a manual reload): the waiting completion is sent once.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.reload();
  await expect.poll(async () => (await chore('tablet-skew-loop').get()).get('isCompleted'), { timeout: 45_000 }).toBe(true);
  expect(await completionEntries('tablet-skew-loop')).toHaveLength(1);
});

// The owner's bound: a wall tablet must never stay cut off for long. A draft left in a field
// (and a panel or form left open) would otherwise hold the skew reload until someone clears it;
// once nobody has touched the tablet for its idle-return interval (30 s here, 2 min by default),
// it reloads anyway.
test('deploy skew with a draft abandoned on the tablet: it still reloads once its idle interval has passed (EH-2)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(150_000);
  const page = tabletPage();
  const active = await householdRef.collection('devices').where('status', '==', 'active').get();
  await Promise.all(active.docs.map((d) => d.ref.update({ idle: { homeAfterSec: 30, ambientAfterSec: 600 } })));
  try {
    await page.reload();
    await page.getByTestId('tablet-done').click({ timeout: 2_000 }).catch(() => undefined);
    await openChores(page);
    await page.evaluate((key) => window.localStorage.removeItem(key), SKEW_RELOAD_KEY);
    let loads = 0;
    page.on('load', () => { loads += 1; });
    await page.route('**/*', (route) => (loads === 0 && isServerAction(route.request().method(), route.request().headers()) ? route.fulfill(skewAnswer) : route.fallback()));
    // A field typed into and left (its contents unsaved), then focus moves away.
    await page.evaluate(() => {
      const field = document.createElement('input');
      field.type = 'text';
      field.setAttribute('data-testid', 'abandoned-draft');
      document.body.appendChild(field);
    });
    await page.getByTestId('abandoned-draft').fill('Half-typed note');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const typedAt = Date.now();
    // Skew noticed (any server action of the old build; the heartbeat would do it within 5 minutes).
    await page.evaluate(() => fetch('/', { method: 'POST', headers: { 'Next-Action': '0'.repeat(42) }, body: '[]' }).catch(() => undefined));
    // The draft holds the reload while the tablet may still be in use...
    await page.waitForTimeout(10_000);
    expect(loads, 'the draft holds the reload at first').toBe(0);
    await expect(page.getByTestId('abandoned-draft')).toHaveValue('Half-typed note');
    // ...and the tablet reloads once its idle interval has passed, within a bounded time.
    await expect.poll(() => loads, { timeout: 60_000 }).toBe(1);
    const elapsed = Date.now() - typedAt;
    expect(elapsed).toBeGreaterThanOrEqual(29_000);
    expect(elapsed).toBeLessThan(60_000);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await Promise.all(active.docs.map((d) => d.ref.update({ idle: FieldValue.delete() })));
  }
});
