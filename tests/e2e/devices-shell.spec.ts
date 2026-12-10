import { expect, test, type BrowserContext, type Page, type Request, type TestInfo } from '@playwright/test';
import {
  KID,
  OWNER_PIN,
  TABLET_VIEWPORTS,
  createDeviceCode,
  deviceRecord,
  enterPin,
  promptReady,
  householdRef,
  openTabletContext,
  pairWithCode,
  prepareHousehold,
  removeEveryTablet,
  restoreHousehold,
  setOwnerPin,
} from './devices-helpers';

// The registered wall tablet's shell against the emulators (docs/modules/devices/README.md,
// "Tablet shell", "Protected exit and Tablet settings", "Revocation on the tablet"; design
// 13-14; WT-5, WT-8, WT-9, WT-11, WT-14, WT-16, WT-19, D-T1-D-T18): the household resting
// view at the measured sizes, sections and deep links, local quick add (Pets refused until
// F4b; chores: devices-chores.spec.ts), "Who's here?", the PIN pad (wrong, right, lockout), admin settings live, the
// idle return and the ambient screen, the protected exit, and a removal observed.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page } | null = null;
let deviceId = '';

const tabletPage = () => tablet!.page;

test.beforeAll(async () => {
  await prepareHousehold();
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await restoreHousehold();
});

test('setup: the owner sets a tablet PIN in Profile and pairs a tablet', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Kitchen tablet', 'Kitchen');
  tablet = await openTabletContext(browser);
  deviceId = await pairWithCode(tabletPage(), code);
});

test('resting view: the household brief, nothing personal, one screen at every measured size', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await expect(page.getByTestId('tablet-view-home')).toBeVisible();
  // Tablet default text size 115 % (PR-14, WT-14j).
  await expect(page.locator('html')).toHaveAttribute('data-text-scale', '115');
  const brief = page.getByTestId('morning-brief');
  await expect(brief).toBeVisible({ timeout: 20_000 });
  await expect(brief).not.toContainText('Alex');
  await expect(brief).not.toContainText('needs you');
  // The brief's AI rewrite is offered (SH3-24, OD-5; loaded on the tablet only); no Home Wrapped
  // download and no keyboard hints on a tablet (D-T15).
  await expect(page.getByTestId('brief-ai-rewrite')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('dashboard-shortcuts-hint')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Home Wrapped/i })).toHaveCount(0);
  // Clock and room in the top bar.
  await expect(page.getByTestId('tablet-clock')).toBeVisible();
  for (const viewport of TABLET_VIEWPORTS) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(300);
    const overflow = await page.getByTestId('tablet-main').evaluate((main) => main.scrollHeight - main.clientHeight);
    expect(overflow, `no scroll on the resting view at ${viewport.width}x${viewport.height}`).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(1);
    // 48 px touch targets on the rail, the Add button and the top bar.
    for (const id of ['tablet-rail-home', 'tablet-rail-chores', 'tablet-rail-more', 'tablet-add', 'tablet-settings-button', 'tablet-notices-button', 'brief-ai-rewrite']) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box, id).not.toBeNull();
      expect(Math.min(box!.width, box!.height), `${id} hit area`).toBeGreaterThanOrEqual(48);
    }
  }
  await page.setViewportSize(TABLET_VIEWPORTS[0]);
});

test("the brief's AI rewrite runs as the face chosen, from household facts, and is charged to them and the tablet cap (SH3-24, OD-5)", async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const day = new Date().toISOString().slice(0, 10);
  const usage = householdRef.firestore.collection('aiUsage');
  const count = async (id: string) => ((await usage.doc(id).get()).get('count') as number | undefined) ?? 0;
  const before = { tablet: await count(`tablet_${householdRef.id}_${day}`), owner: await count(`user_e2e-owner-uid_${day}`) };
  await page.getByTestId('brief-ai-rewrite').click();
  await expect(page.getByTestId('who-is-here')).toBeVisible();
  await promptReady(page, 'who-is-here');
  await page.getByTestId('who-person-e2e-owner-uid').click();
  await expect(page.getByTestId('brief-ai-marker')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('morning-brief')).toHaveAttribute('data-brief-source', 'ai');
  await expect.poll(() => count(`tablet_${householdRef.id}_${day}`)).toBeGreaterThan(before.tablet);
  expect(await count(`user_e2e-owner-uid_${day}`)).toBeGreaterThan(before.owner);
  await page.getByTestId('brief-ai-plain').click();
  await expect(page.getByTestId('morning-brief')).toHaveAttribute('data-brief-source', 'plain');
  // Asked again, then the person is forgotten (Done): the plain brief comes back on its own.
  await page.getByTestId('brief-ai-rewrite').click();
  await expect(page.getByTestId('morning-brief')).toHaveAttribute('data-brief-source', 'ai', { timeout: 20_000 });
  await page.getByTestId('tablet-done').click();
  await expect(page.getByTestId('morning-brief')).toHaveAttribute('data-brief-source', 'plain');
  await expect(page.getByTestId('brief-ai-marker')).toHaveCount(0);
  // Done while a rewrite is still on its way (Codex #376): the server actions are held until
  // the person is forgotten, and the late answer then leaves the plain brief alone.
  // Released before the route is removed: removing a route with a request still held lets
  // Playwright continue it itself, and the handler's own continue then fails.
  const held: Array<{ request: Request; release: () => void }> = [];
  let holding = true;
  await page.route('**/*', async (route) => {
    const request = route.request();
    if (holding && request.method() === 'POST' && request.headers()['next-action']) await new Promise<void>((release) => held.push({ request, release }));
    await route.continue();
  });
  const charged = await count(`tablet_${householdRef.id}_${day}`);
  await page.getByTestId('brief-ai-rewrite').click();
  await promptReady(page, 'who-is-here');
  await page.getByTestId('who-person-e2e-owner-uid').click();
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await page.getByTestId('tablet-done').click();
  // Nothing has reached the server yet: the rewrite is the request being held.
  expect(await count(`tablet_${householdRef.id}_${day}`)).toBe(charged);
  holding = false;
  const answers = held.map(({ request }) => request.response());
  for (const { release } of held) release();
  await Promise.all(answers);
  await page.unroute('**/*');
  await expect.poll(() => count(`tablet_${householdRef.id}_${day}`)).toBeGreaterThan(charged);
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId('morning-brief')).toHaveAttribute('data-brief-source', 'plain');
  await expect(page.getByTestId('brief-ai-marker')).toHaveCount(0);
  // The answered request credits the person again: forget them for the next journey.
  if (await page.getByTestId('tablet-done').isVisible()) await page.getByTestId('tablet-done').click();
});

test('sections: a switched-off section leaves the rail and its deep link lands on the start page', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await expect(page.getByTestId('tablet-rail-shopping')).toBeVisible();
  await householdRef.collection('devices').doc(deviceId).update({ 'sections.shopping': false });
  await expect(page.getByTestId('tablet-rail-shopping')).toHaveCount(0);
  await page.goto('/shopping?list=anything');
  await expect(page.getByTestId('tablet-view-home')).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/$/);
  // Pages a tablet never shows land on the start page too.
  await page.goto('/profile');
  await expect(page.getByTestId('tablet-view-home')).toBeVisible({ timeout: 30_000 });
  await householdRef.collection('devices').doc(deviceId).update({ 'sections.shopping': true });
  await expect(page.getByTestId('tablet-rail-shopping')).toBeVisible();
  await page.getByTestId('tablet-rail-pets').click();
  await expect(page.getByTestId('tablet-view-pets')).toBeVisible();
  await expect(page.getByTestId('tablet-pet-maple')).toBeVisible();
});

test('quick add matches locally; a Pets intent asks "Who\'s here?" first and Cancel writes nothing (F4b)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.getByTestId('tablet-add').click();
  await page.getByTestId('tablet-quick-add-input').fill('feed maple');
  const intent = page.getByTestId('tablet-quick-add-intent').filter({ hasText: 'Feed Maple' });
  await expect(intent).toBeVisible();
  await intent.click();
  const who = page.getByTestId('who-is-here');
  await expect(who).toBeVisible();
  await promptReady(page, 'who-is-here');
  await who.getByRole('button', { name: 'Cancel' }).click();
  await expect(who).toHaveCount(0);
  await expect(page.getByText("That isn't available on wall tablets yet. Use your phone.")).toHaveCount(0);
});

test('"Who\'s here?" and the PIN pad: eligible people only, wrong then right PIN, admin settings applied live', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  const page = tabletPage();
  await page.getByTestId('tablet-settings-button').click();
  await page.getByTestId('tablet-admin-settings').click();
  const who = page.getByTestId('who-is-here');
  await expect(who).toBeVisible();
  // Active owners, admins, members and kid profiles; never guests or pending people.
  for (const uid of ['e2e-owner-uid', 'e2e-admin-uid', 'e2e-member-uid', KID.uid]) await expect(page.getByTestId(`who-person-${uid}`)).toBeVisible();
  for (const uid of ['e2e-limited-uid', 'e2e-pending-uid']) await expect(page.getByTestId(`who-person-${uid}`)).toHaveCount(0);
  await expect(who.getByText('Kid profile')).toBeVisible();
  // A member's PIN is never enough for admin settings.
  await promptReady(page, 'who-is-here');
  await page.getByTestId('who-person-e2e-member-uid').click();
  await expect(page.getByTestId('who-note')).toHaveText('An owner or admin PIN is needed.');
  await page.getByTestId('who-person-e2e-owner-uid').click();
  await expect(page.getByTestId('pin-pad')).toBeVisible();
  await enterPin(page, '9137');
  await expect(page.getByTestId('pin-error')).toContainText("That PIN isn't right.");
  await enterPin(page, OWNER_PIN);
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
  await expect(page.getByTestId('tablet-acting')).toContainText('(PIN)');
  const room = page.getByLabel('Room', { exact: true });
  await room.fill('Hallway');
  await page.getByRole('button', { name: /^Save/ }).click();
  // Saving needs a PIN session at most 30 s old: the pad comes back if the unlock is older.
  if (await page.getByTestId('pin-pad').isVisible().catch(() => false)) await enterPin(page, OWNER_PIN);
  await expect(page.getByTestId('tablet-room')).toHaveText('Hallway');
  const record = await deviceRecord(deviceId);
  expect(record?.room).toBe('Hallway');
  expect(record?.updatedVia).toBe('tablet-admin-pin');
  const logged = await householdRef.collection('auditLogs').where('action', '==', 'device.settings_changed').where('deviceId', '==', deviceId).get();
  expect(logged.docs.some((d) => d.get('via') === 'device' && d.get('level') === 'pin')).toBe(true);
  // "Done" ends the unlock.
  await page.getByTestId('tablet-done').click();
  await expect(page.getByTestId('tablet-acting')).toHaveCount(0);
});

test('comfort settings for anyone, no PIN', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.getByTestId('tablet-settings-button').click();
  await page.getByTestId('tablet-text-130').click();
  await expect(page.locator('html')).toHaveAttribute('data-text-scale', '130');
  expect((await deviceRecord(deviceId))?.comfort?.textScale).toBe(130);
  // A save in flight keeps the sheet open (Close, Escape and Back wait for it; the html attribute
  // follows the live record, which can arrive before the save's own answer). CI once pressed
  // Escape in that gap and the sheet stayed open, so the gap is made long here and tested as such.
  const settings = page.getByTestId('tablet-settings');
  // Only the next server action (the comfort save) is held back, by 1.5 s; everything else goes straight through.
  let held = false;
  await page.route('**/*', async (route) => {
    if (!held && route.request().method() === 'POST' && route.request().headers()['next-action']) {
      held = true;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
    await route.fallback();
  });
  try {
    await page.getByTestId('tablet-text-115').click();
    await expect(settings.getByText('Saving…')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settings).toBeVisible();
    // Once the save has answered, the sheet can close.
    await expect(settings.getByText('Saving…')).toHaveCount(0, { timeout: 15_000 });
  } finally {
    // Waits for a handler still running, so no held request outlives this test.
    await page.unrouteAll({ behavior: 'wait' });
  }
  await expect(page.getByTestId('tablet-text-115')).toBeEnabled();
  await expect(page.locator('html')).toHaveAttribute('data-text-scale', '115');
  expect((await deviceRecord(deviceId))?.comfort?.textScale).toBe(115);
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
});

test('idle return to the start page after 2 minutes, then the ambient clock; a tap wakes it and never acts', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await householdRef.collection('devices').doc(deviceId).update({ startPage: { kind: 'pets' } });
  await expect(page.getByTestId('tablet-view-pets')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('tablet-rail-chores').click();
  await expect(page.getByTestId('tablet-view-chores')).toBeVisible();
  await page.clock.fastForward('02:05');
  await expect(page.getByTestId('tablet-view-pets')).toBeVisible();
  await expect(page).toHaveURL(/\/pets$/);
  await page.clock.fastForward('08:05');
  const ambient = page.getByTestId('tablet-ambient');
  await expect(ambient).toBeVisible();
  await expect(page.getByTestId('tablet-ambient-clock')).toBeVisible();
  // SL-23: the house with the household's pets, and never a member's name.
  await expect(page.getByTestId('tablet-ambient-house')).toBeVisible();
  for (const name of ['Sam Member', 'Alex', 'e2e.test']) await expect(ambient).not.toContainText(name);
  const nextUp = page.getByTestId('tablet-ambient-next-up');
  if (await nextUp.count()) await expect(nextUp).toHaveText(/^Next up: /);
  // WT-14 kiosk behaviour (SL-9): no text selection or double-tap zoom on the shell.
  expect(await page.evaluate(() => {
    const style = getComputedStyle(document.body);
    return [style.userSelect, style.touchAction];
  })).toEqual(['none', 'manipulation']);
  await ambient.click();
  await expect(ambient).toHaveCount(0);
  await expect(page.getByTestId('tablet-view-pets')).toBeVisible();
  await householdRef.collection('devices').doc(deviceId).update({ startPage: { kind: 'home' } });
});

test('night dimming follows household quiet hours', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await householdRef.update({ quietHours: { start: '00:00', end: '23:59' } });
  // The shell's clock turns over on the minute boundary (HP3-1): past the next one.
  await page.clock.fastForward('01:05');
  await expect(page.getByTestId('tablet-night-dim')).toBeVisible();
  await householdRef.update({ quietHours: null });
  await page.clock.fastForward('01:05');
  await expect(page.getByTestId('tablet-night-dim')).toHaveCount(0);
});

test('protected exit: "Use a different code" needs a fresh owner PIN, ends the credential and keeps the record', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(60_000);
  const page = tabletPage();
  await page.getByTestId('tablet-settings-button').click();
  await page.getByTestId('tablet-exit-new-code').click();
  await page.getByTestId('tablet-exit-continue').click();
  await promptReady(page, 'who-is-here');
  await page.getByTestId('who-person-e2e-owner-uid').click();
  await enterPin(page, OWNER_PIN);
  await expect(page.getByText('This tablet was signed out. Enter a new code to set it up again.')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel('Tablet code')).toBeVisible();
  const record = await deviceRecord(deviceId);
  expect(record?.status).toBe('unpaired');
  expect(record?.endedReason).toBe('new-code');
  const exited = await householdRef.collection('auditLogs').where('action', '==', 'device.exited').where('deviceId', '==', deviceId).get();
  expect(exited.size).toBe(1);
});

test('PIN lockout copy, then a removal from the Devices list is observed and everything is cleared', async ({ page: owner }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  const code = await createDeviceCode(owner, 'Kitchen tablet B', 'Kitchen');
  const page = tabletPage();
  deviceId = await pairWithCode(page, code);
  await page.getByTestId('tablet-settings-button').click();
  await page.getByTestId('tablet-admin-settings').click();
  await promptReady(page, 'who-is-here');
  await page.getByTestId('who-person-e2e-owner-uid').click();
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await enterPin(page, '9137');
    await expect(page.getByTestId('pin-error')).toContainText("That PIN isn't right.");
  }
  await enterPin(page, '9137');
  await expect(page.getByTestId('pin-error')).toHaveText('Too many tries. Try again in 1 min.');
  await page.getByRole('button', { name: 'Cancel' }).click();
  // The owner removes the tablet from the Devices list.
  await owner.goto('/household?tab=devices');
  await owner.getByRole('button', { name: 'Remove Kitchen tablet B' }).click();
  await owner.getByRole('button', { name: 'Remove tablet' }).click();
  await expect(page.getByText('This tablet was removed.')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel('Tablet code')).toBeVisible();
  // Protected local state is gone: the tablet database and the Firestore cache.
  const databases = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  expect(databases).not.toContain('homehub-device');
  expect((await deviceRecord(deviceId))?.status).toBe('removed');
});
