import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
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

// Room controls on a registered wall tablet at 1263x818 and 1263x722 (audit 3 AU3-6; owner
// decision OD-9e; docs/modules/devices/README.md, "Room controls"). Home Assistant is the
// emulator-only deterministic fake (src/lib/server/home-assistant-e2e.ts) at its one address; its
// states live in the dev server's process, so each check reads the state it starts from.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');

test.describe.configure({ mode: 'serial' });

const OWNER_UID = 'e2e-owner-uid';
const E2E_HOME_ASSISTANT_URL = 'https://e2e-home-assistant.example.com';
const automation = householdRef.collection('home-automation');

let tablet: { context: BrowserContext; page: Page } | null = null;
let deviceId = '';
const tabletPage = () => tablet!.page;
const card = (page: Page, id: string) => page.getByTestId(`tablet-control-${id}`);

/** Taps a control and answers "Who's here?" with the owner when it asks (face level: no PIN). */
const tap = async (page: Page, id: string) => {
  await page.getByTestId(`tablet-control-toggle-${id}`).click();
  const who = page.getByTestId('who-is-here');
  if (await who.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await promptReady(page, 'who-is-here');
    await page.getByTestId(`who-person-${OWNER_UID}`).click();
  }
  await expect(page.getByTestId('pin-pad')).toHaveCount(0);
};

/** Puts a light or fan in a known state (the fake's state survives earlier runs). */
const ensure = async (page: Page, id: string, state: 'on' | 'off') => {
  await expect(card(page, id)).toHaveAttribute('data-phase', 'settled', { timeout: 20_000 });
  if ((await card(page, id).getAttribute('data-state')) !== state) {
    await tap(page, id);
    await expect(card(page, id)).toHaveAttribute('data-state', state);
    await expect(card(page, id)).toHaveAttribute('data-phase', 'settled', { timeout: 20_000 });
  }
};

test.beforeAll(async () => {
  await prepareHousehold();
  await automation.doc('credentials').set({ url: E2E_HOME_ASSISTANT_URL, accessToken: 'e2e-home-assistant-token-not-a-secret', updatedAt: new Date().toISOString() });
  await automation.doc('config').set({
    favorites: ['light.e2e_hall', 'lock.e2e_front', 'camera.e2e_porch'],
    rooms: {
      'light.e2e_kitchen_main': 'kitchen', 'light.e2e_under_cabinet': 'kitchen', 'fan.e2e_ceiling': 'kitchen', 'fan.e2e_vent': 'kitchen',
      'scene.e2e_cooking': 'kitchen', 'scene.e2e_leaving': 'kitchen', 'cover.e2e_garage': 'kitchen',
    },
    showSensitiveToMembers: true,
    alerts: [],
  });
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await Promise.all(['credentials', 'config', 'alert-check'].map((id) => automation.doc(id).delete().catch(() => undefined)));
  await restoreHousehold();
});

test('setup: the owner pairs a Kitchen tablet; Room controls is off until an owner turns it on', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Kitchen controls tablet', 'Kitchen');
  tablet = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  deviceId = await pairWithCode(tabletPage(), code);
  await expect(tabletPage().getByTestId('tablet-rail-home')).toBeVisible();
  await expect(tabletPage().getByTestId('tablet-rail-controls')).toHaveCount(0);
  // The record's setting (as the Devices list or Tablet settings would save it) reaches the tablet live.
  await householdRef.collection('devices').doc(deviceId).update({ 'sections.controls': true });
  await expect(tabletPage().getByTestId('tablet-rail-controls')).toBeVisible({ timeout: 20_000 });
  await expect(tabletPage().getByTestId('tablet-rail-controls')).toHaveText('Room controls');
});

test('AU3-6: the room\'s lights, fans and safe scene first, then favourites; restricted classes never listed', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.getByTestId('tablet-rail-controls').click();
  const view = page.getByTestId('tablet-view-controls');
  await expect(view).toBeVisible();
  const room = view.getByTestId('tablet-controls-room');
  await expect(room.getByRole('heading', { name: 'Kitchen' })).toBeVisible({ timeout: 20_000 });
  for (const id of ['light.e2e_kitchen_main', 'light.e2e_under_cabinet', 'fan.e2e_ceiling', 'fan.e2e_vent', 'scene.e2e_cooking']) {
    await expect(room.getByTestId(`tablet-control-${id}`)).toBeVisible();
  }
  await expect(view.getByTestId('tablet-controls-favorites').getByTestId('tablet-control-light.e2e_hall')).toBeVisible();
  for (const name of ['Front door lock', 'Garage door', 'Porch camera', 'Alarm', 'Leaving']) await expect(view.getByText(name, { exact: true })).toHaveCount(0);
  await expect(view).toContainText('never switches locks, alarms, garage doors or cameras');
});

test('AU3-6: a light switches at face level, pending first, then confirmed; an on/off bulb has no slider', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const id = 'light.e2e_under_cabinet';
  await ensure(page, id, 'off');
  await tap(page, id);
  // The asked-for state at once, then confirmed by a read taken after the command.
  await expect(card(page, id)).toHaveAttribute('data-state', 'on');
  await expect(card(page, id)).toHaveAttribute('data-phase', 'settled', { timeout: 20_000 });
  await expect(page.getByTestId(`tablet-control-state-${id}`)).toHaveText('On');
  await expect(page.getByTestId(`tablet-control-brightness-${id}`)).toHaveCount(0);
  await tap(page, id);
  await expect(card(page, id)).toHaveAttribute('data-state', 'off');
  await expect(card(page, id)).toHaveAttribute('data-phase', 'settled', { timeout: 20_000 });
});

test('AU3-6: a dimmable bulb\'s brightness and warmth are sent when the slider settles; a fan\'s speed only with speeds', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  const main = 'light.e2e_kitchen_main';
  await ensure(page, main, 'on');
  const brightness = page.getByTestId(`tablet-control-brightness-${main}`);
  await expect(brightness).toBeVisible();
  await expect(page.getByTestId(`tablet-control-warmth-${main}`)).toBeVisible();
  await brightness.fill('40');
  await expect(page.getByTestId(`tablet-control-state-${main}`)).toHaveText('On · 40 %', { timeout: 20_000 });
  await expect(card(page, main)).toHaveAttribute('data-phase', 'settled', { timeout: 20_000 });
  // The read after the command agrees (the fake stores 40 % as 102/255).
  await expect(page.getByTestId(`tablet-control-state-${main}`)).toHaveText('On · 40 %');

  await ensure(page, 'fan.e2e_ceiling', 'on');
  await expect(page.getByTestId('tablet-control-speed-fan.e2e_ceiling')).toBeVisible();
  await ensure(page, 'fan.e2e_vent', 'on');
  await expect(page.getByTestId('tablet-control-speed-fan.e2e_vent')).toHaveCount(0);
  await ensure(page, 'fan.e2e_vent', 'off');
});

test('AU3-6: a scene of lights only is activated after Home Assistant confirms what it sets', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await ensure(page, 'light.e2e_under_cabinet', 'off');
  await tap(page, 'scene.e2e_cooking');
  await expect(page.getByText('Cooking is on.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(card(page, 'light.e2e_under_cabinet')).toHaveAttribute('data-state', 'on', { timeout: 40_000 });
});

test('AU3-6: Home\'s house shows the kitchen light on; the view fits at 1263x722', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await page.getByTestId('tablet-rail-home').click();
  await expect(page.getByTestId('living-house')).toContainText(/Kitchen: \d+ lights? on/, { timeout: 40_000 });

  // The shorter viewport (browser URL bar shown): the controls stay reachable and nothing overflows sideways.
  await page.setViewportSize(TABLET_VIEWPORTS[1]);
  await page.getByTestId('tablet-rail-controls').click();
  await expect(page.getByTestId('tablet-view-controls')).toBeVisible();
  await expect(page.getByTestId('tablet-rail-controls')).toBeInViewport();
  await expect(page.getByTestId('tablet-add')).toBeInViewport();
  const fan = page.getByTestId('tablet-control-toggle-fan.e2e_vent');
  await fan.scrollIntoViewIfNeeded();
  await expect(fan).toBeInViewport();
  const box = await fan.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(56);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('AU3-6: switched off again, the section leaves the rail and its view closes', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await householdRef.collection('devices').doc(deviceId).update({ 'sections.controls': false });
  await expect(page.getByTestId('tablet-rail-controls')).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByTestId('tablet-view-controls')).toHaveCount(0);
});
