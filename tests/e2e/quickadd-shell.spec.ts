import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

/*
 * Quick add and the signed-out shell (step 2):
 * - QA3-1: a question is answered, never turned into a chore; a request prepares its
 *   add; a negation prepares nothing.
 * - QA3-2: a plain search shows existing records first, the add last (a pantry match
 *   by its own name); an explicit add stays first.
 * - SL3-1: the phone "+" opens a bottom sheet of large labelled actions above the search.
 * - SL3-2: a signed-out deep link shows one Sign in, no in-app navigation, and signing
 *   in keeps the visitor on the page they asked for.
 */

const projectId = 'demo-homehub-e2e';
const adminApp = getApps().find((app) => app.name === 'quickadd-shell')
  || initializeApp({ projectId }, 'quickadd-shell');
const household = getFirestore(adminApp).collection('households').doc('the-foxy-residence-e2e');

const mobileOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'mobile-chromium');
const PHONE = { width: 390, height: 844 };

async function openPalette(page: Page) {
  await page.clock.setFixedTime(fixedNow);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome Home', exact: true })).toBeVisible();
  await page.getByTestId('header-search').click();
  const palette = page.getByRole('dialog', { name: 'Search or quick add' });
  await expect(palette).toBeVisible();
  await expect(palette.getByTestId('palette-announcement')).not.toHaveText('Loading…');
  return { palette, input: palette.getByRole('combobox', { name: 'Search or quick add' }) };
}

test.describe('QA3-4: everyday sentences without AI', () => {
  test('"walked Maple" logs a walk after Confirm, through the care operation', async ({ page }) => {
    const logs = household.collection('pets').doc('maple').collection('care-logs');
    const before = new Set((await logs.get()).docs.map((entry) => entry.id));
    const { palette, input } = await openPalette(page);
    await input.fill('walked Maple');
    const row = palette.getByRole('option', { name: /Log a walk for Maple/ });
    await expect(row).toBeVisible();
    await expect(palette.getByRole('option').first()).toHaveText(/Log a walk for Maple/);
    // Read without AI: no "Read with AI" row and no grocery guess.
    await expect(palette.getByRole('option', { name: /with AI/ })).toHaveCount(0);
    await expect(palette.getByRole('option', { name: /^Add / })).toHaveCount(0);
    await input.press('Enter');
    const preview = palette.getByTestId('everyday-preview');
    await expect(preview).toContainText('Log a walk for Maple');
    // Nothing is written before Confirm.
    expect((await logs.get()).docs.filter((entry) => !before.has(entry.id))).toHaveLength(0);
    await preview.getByTestId('everyday-confirm').click();
    await expect(palette).toBeHidden();
    await expect.poll(async () => (await logs.get()).docs.filter((entry) => !before.has(entry.id)).map((entry) => entry.data().activity)).toEqual(['Walk']);
    for (const entry of (await logs.get()).docs) if (!before.has(entry.id)) await entry.ref.delete();
  });

  test('a schedule, an earlier feeding, a unit and a pantry question are read without AI', async ({ page }) => {
    const { palette, input } = await openPalette(page);
    await input.fill('Replaced the air filter');
    await expect(palette.getByRole('option').first()).toHaveText(/Log service: Replace air filter.*Main HVAC System/);
    await expect(palette.getByRole('option', { name: /with AI/ })).toHaveCount(0);
    await input.press('Enter');
    await expect(palette.getByTestId('everyday-detail')).toContainText('moves the reminder to its next due date');
    await palette.getByRole('button', { name: 'Back' }).click();

    // Two schedules fit "filter": the preview asks which.
    await input.fill('replaced the filter');
    await input.press('Enter');
    await expect(palette.getByTestId('everyday-choices').getByRole('radio')).toHaveCount(2);
    await palette.getByRole('button', { name: 'Back' }).click();

    await input.fill('Fed Pixel 20 minutes ago');
    await expect(palette.getByTestId('palette-quick-add')).toContainText('20 min ago');

    await input.fill('Add two gallons of milk');
    await expect(palette.getByTestId('palette-quick-add')).toContainText('Add 2 × Milk (1 gallon)');

    await input.fill("What's expiring this week?");
    const answer = palette.getByRole('group', { name: 'Answer' }).getByRole('option');
    await expect(answer).toHaveCount(1);
    await expect(answer).toContainText('1 item expiring this week');
    await expect(answer).toContainText('Greek yogurt in 3 days');

    // A dose with no course to match prepares nothing: it is left to search and the AI reader.
    await input.fill('gave Pixel his ear drops');
    await expect(palette.getByRole('option', { name: /^Give / })).toHaveCount(0);
    await expect(palette.getByTestId('everyday-preview')).toHaveCount(0);
  });
});

test.describe('QA3-5: search results you can act on', () => {
  test('a pet offers Feed, Log a walk, its last feeding and its profile', async ({ page }) => {
    const { palette, input } = await openPalette(page);
    await input.fill('pixel');
    const actions = palette.getByRole('group', { name: 'Actions for Pixel' }).getByRole('option');
    await expect(actions.first()).toHaveText(/^Feed Pixel/);
    await expect(palette.getByRole('option', { name: /Log a walk for Pixel/ })).toBeVisible();
    await expect(palette.getByRole('option', { name: /Open Pixel's profile/ })).toBeVisible();
    // The pet's own row stays first; its actions come right under it.
    await expect(palette.getByRole('option').first()).toHaveText(/Pixel/);
    // Log a walk opens the same preview as "walked Pixel": nothing is written before Confirm.
    await palette.getByRole('option', { name: /Log a walk for Pixel/ }).click();
    await expect(palette.getByTestId('everyday-preview')).toContainText('Log a walk for Pixel');
    await palette.getByRole('button', { name: 'Back' }).click();
    // "When was Pixel last fed?" asks the palette's own feeding question.
    await palette.getByRole('option', { name: /When was Pixel last fed\?/ }).click();
    await expect(input).toHaveValue('When was Pixel last fed?');
    await expect(palette.getByRole('group', { name: 'Answer' }).getByRole('option')).toHaveText(/^Pixel: /);
  });

  test('an asset offers its schedule and its specs; a pantry product its stock', async ({ page }) => {
    // Its own records, so other specs' changes to the seeded ones never decide it.
    const assetRef = household.collection('home-assets').doc('qa35-water-heater');
    const batchRef = household.collection('pantry-inventory').doc('qa35-oat-yogurt');
    await assetRef.set({
      householdId: 'the-foxy-residence-e2e', name: 'Basement Water Heater', category: 'Plumbing', location: 'Basement', brand: 'Rheem', model: 'Performance 50',
      status: 'active', notes: 'Drain valve takes a garden hose.',
      schedules: [{ id: 'qa35-flush', mode: 'scheduled', scheduleName: 'Flush the tank', frequencyType: 'months', intervalValue: 12, nextDueDate: '2026-08-20' }],
      createdAt: '2026-07-01T12:00:00.000Z', updatedAt: '2026-07-01T12:00:00.000Z',
    });
    await batchRef.set({ name: 'Oat yogurt', nameKey: 'oat yogurt', quantity: 2, packages: 2, packageSize: null, unit: 'items', location: 'Fridge', expiryDate: '2026-08-04' });
    try {
      const { palette, input } = await openPalette(page);
      await input.fill('water heater');
      const asset = palette.getByRole('group', { name: 'Actions for Basement Water Heater' });
      await expect(asset.getByRole('option', { name: /Mark done: Flush the tank/ })).toBeVisible();
      await expect(asset.getByRole('option', { name: /Service history and specs/ })).toContainText('Rheem Performance 50');
      await asset.getByRole('option', { name: /Mark done: Flush the tank/ }).click();
      await expect(palette.getByTestId('everyday-detail')).toContainText('moves the reminder to its next due date');
      await palette.getByRole('button', { name: 'Back' }).click();

      await input.fill('oat yogurt');
      const product = palette.getByRole('group', { name: 'Actions for Oat yogurt' });
      await expect(product.getByRole('option', { name: /Used one Oat yogurt/ })).toContainText('2 in the fridge');
    } finally {
      await Promise.all([assetRef.delete(), batchRef.delete()]);
    }
  });
});

test.describe('QA3-1: questions, requests and negations in quick add', () => {
  test('"whats due today" answers from the chores and never offers a chore', async ({ page }) => {
    const { palette, input } = await openPalette(page);
    await input.fill('whats due today');
    const answer = palette.getByRole('group', { name: 'Answer' }).getByRole('option');
    await expect(answer).toHaveCount(1);
    await expect(answer).toHaveText(/(\d+ chores? due today|Nothing due today)/);
    await expect(palette.getByTestId('palette-quick-add')).toHaveCount(0);
    await expect(palette.getByRole('option', { name: /Whats/ })).toHaveCount(0);
    await expect(palette.getByRole('option', { name: /with AI/ })).toHaveCount(0);
    // Enter takes the answer: it opens Chores, and nothing was created.
    await input.press('Enter');
    await expect(page).toHaveURL(/\/chores/);
    expect((await household.collection('chores').where('task', '==', 'Whats').get()).size).toBe(0);
    expect((await household.collection('chore-templates').where('task', '==', 'Whats').get()).size).toBe(0);
  });

  test('"Did anyone feed the dogs?" looks up the dogs\' last feeding', async ({ page }) => {
    const { palette, input } = await openPalette(page);
    await input.fill('Did anyone feed the dogs?');
    const answer = palette.getByRole('group', { name: 'Answer' }).getByRole('option');
    // Maple is the seeded dog; Pixel (a cat) is not asked about.
    await expect(answer).toHaveCount(1);
    await expect(answer).toHaveText(/^Maple: /);
    await expect(answer).not.toHaveText(/Checking the last feeding/);
    await expect(palette.getByTestId('palette-quick-add')).toHaveCount(0);
    await expect(palette.getByRole('option', { name: /Log a meal/ })).toHaveCount(0);
  });

  test('"Can you add milk to groceries?" prepares the add; "Don\'t add milk" prepares nothing', async ({ page }) => {
    const { palette, input } = await openPalette(page);
    await input.fill('Can you add milk to groceries?');
    const add = palette.getByTestId('palette-quick-add');
    await expect(add).toContainText('Add Milk');
    await expect(add).toContainText('Weekly Groceries');
    // An explicit add stays first (QA3-2); an item already needed (SH3-4) is offered after it.
    await expect(palette.getByRole('option').first()).toHaveAttribute('data-testid', 'palette-quick-add');
    await input.fill("Don't add milk");
    await expect(palette.getByTestId('palette-reading-note')).toHaveText('Nothing will be added.');
    await expect(palette.getByTestId('palette-quick-add')).toHaveCount(0);
    await expect(palette.getByRole('option', { name: /^Add / })).toHaveCount(0);
    await expect(palette.getByRole('option', { name: /with AI/ })).toHaveCount(0);
  });
});

test.describe('QA3-2: a plain search shows existing records before the add', () => {
  test('"dishwasher" lists the asset first and the shopping add last; Enter opens the asset', async ({ page }) => {
    const { palette, input } = await openPalette(page);
    await input.fill('dishwasher');
    const options = palette.getByRole('option');
    await expect(options.first()).toContainText('Kitchen Dishwasher');
    await expect(options.last()).toContainText('Add Dishwasher');
    await expect(palette.getByRole('group', { name: 'Add to list' })).toBeVisible();
    await input.press('Enter');
    await expect(page).toHaveURL(/\/maintenance\?asset=dishwasher/);
  });

  test('"yogurt" offers the pantry\'s own name, last', async ({ page }) => {
    const { palette, input } = await openPalette(page);
    await input.fill('yogurt');
    const options = palette.getByRole('option');
    await expect(options.first()).toContainText('Greek yogurt');
    await expect(options.last()).toContainText('Add Greek yogurt');
    await expect(palette.getByRole('option', { name: /^Add Yogurt/ })).toHaveCount(0);
  });

  test('an explicit add keeps the add first', async ({ page }) => {
    const { palette, input } = await openPalette(page);
    await input.fill('add dishwasher tablets to groceries');
    await expect(palette.getByRole('option').first()).toHaveAttribute('data-testid', 'palette-quick-add');
    await expect(palette.getByTestId('palette-quick-add')).toContainText('Add Dishwasher tablets');
  });
});

test.describe('SL3-1: the phone quick-add sheet', () => {
  test('the "+" opens a bottom sheet of large labelled actions above the search field', async ({ page }, testInfo) => {
    mobileOnly(testInfo);
    await page.setViewportSize(PHONE);
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Welcome Home', exact: true })).toBeVisible();
    await page.getByRole('navigation', { name: 'Primary' }).getByTestId('tabbar-quick-add').click();
    const palette = page.getByRole('dialog', { name: 'Search or quick add' });
    await expect(palette).toBeVisible();
    const actions = palette.getByRole('navigation', { name: 'Quick actions' });
    for (const name of ['Add chore', 'Add groceries', 'Feed pets', 'Log maintenance', 'Scan barcode', 'Message house']) {
      const button = actions.getByRole('button', { name, exact: true });
      await expect(button, name).toBeVisible();
      const box = (await button.boundingBox())!;
      expect(box.width, `${name} width`).toBeGreaterThanOrEqual(48);
      expect(box.height, `${name} height`).toBeGreaterThanOrEqual(48);
    }
    // A bottom sheet: it reaches the bottom of the screen, with the search field below the actions.
    const sheet = (await palette.boundingBox())!;
    expect(Math.round(sheet.y + sheet.height)).toBeGreaterThanOrEqual(PHONE.height - 2);
    const field = palette.getByRole('combobox', { name: 'Search or quick add' });
    const fieldBox = (await field.boundingBox())!;
    const actionsBox = (await actions.boundingBox())!;
    expect(fieldBox.y).toBeGreaterThan(actionsBox.y + actionsBox.height - 1);
    // No keyboard is raised until the field is tapped.
    await expect(field).not.toBeFocused();

    await actions.getByRole('button', { name: 'Add groceries' }).click();
    await expect(palette.getByTestId('palette-mode-item')).toBeVisible();
  });
});

test.describe('SL3-2: signed-out deep links', () => {
  test('a pet link shows one Sign in and no in-app navigation, and sign-in stays on the page', async ({ browser }, testInfo) => {
    mobileOnly(testInfo);
    const context = await browser.newContext({ baseURL: 'http://127.0.0.1:9002', viewport: PHONE, hasTouch: true, isMobile: true, storageState: { cookies: [], origins: [] } });
    const page = await context.newPage();
    // The app reads the Google profile after sign-in; answer for Google, never the network.
    await context.route(/people\.googleapis\.com/, (route) => route.fulfill({ json: { names: [{ displayName: 'Deep Link Tester' }], photos: [] } }));
    await page.goto('/pets/maple?tab=feeding');
    await expect(page.getByRole('heading', { name: 'Sign in to see your pets' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Back to All Pets/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(Sign in|Login)$/ })).toHaveCount(1);
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const signIn = page.getByRole('button', { name: 'Sign in with Google' });
    const [popup] = await Promise.all([page.waitForEvent('popup'), signIn.click()]);
    await popup.waitForLoadState();
    await popup.getByRole('button', { name: /add new account/i }).click();
    await popup.getByRole('button', { name: /auto-generate user information/i }).click();
    await popup.getByRole('button', { name: /sign in with google\.com/i }).click();
    await popup.waitForEvent('close');
    // A new account has no household yet: the page asks to create or join one, at the same address.
    await expect(page.getByText('Welcome to HomeHub!', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/pets\/maple\?tab=feeding$/);
    await context.close();
  });

  test('a notification link shows the sign-in prompt, not an empty list', async ({ browser }, testInfo) => {
    mobileOnly(testInfo);
    const context = await browser.newContext({ baseURL: 'http://127.0.0.1:9002', viewport: PHONE, storageState: { cookies: [], origins: [] } });
    const page = await context.newPage();
    await page.goto('/notifications');
    await expect(page.getByRole('heading', { name: 'Sign in to see your notifications' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Sign in|Login)$/ })).toHaveCount(1);
    await expect(page.getByText('All caught up')).toHaveCount(0);
    await page.goto('/library');
    await expect(page.getByRole('heading', { name: 'Sign in to manage your barcode library' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Sign in|Login)$/ })).toHaveCount(1);
    await expect(page.getByRole('link', { name: 'Shopping' })).toHaveCount(0);
    await context.close();
  });
});
