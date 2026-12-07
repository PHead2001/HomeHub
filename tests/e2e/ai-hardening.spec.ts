import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

const projectId = 'demo-homehub-e2e';
const householdA = 'the-foxy-residence-e2e';
const householdB = 'the-otter-residence-e2e';
const adminApp = getApps().find(app => app.name === 'ai-hardening-e2e')
  || initializeApp({ projectId }, 'ai-hardening-e2e');
const adminDb = getFirestore(adminApp);

async function emulatorIdToken(request: APIRequestContext, uid: string) {
  const tokenResponse = await request.post('/api/e2e/auth-token', { data: { uid } });
  expect(tokenResponse.ok()).toBe(true);
  const { token } = await tokenResponse.json() as { token: string };
  const exchange = await request.post('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key', {
    data: { token, returnSecureToken: true },
  });
  expect(exchange.ok()).toBe(true);
  return (await exchange.json() as { idToken: string }).idToken;
}

async function probe(request: APIRequestContext, idToken: string, body: Record<string, unknown>) {
  const response = await request.post('/api/e2e/household-probe', {
    headers: { Authorization: `Bearer ${idToken}` },
    data: body,
  });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function openAuthenticated(page: Page, path = '/') {
  await page.clock.setFixedTime(fixedNow);
  await page.goto(path);
  await expect(page.getByText('Sign in with Google', { exact: false })).toHaveCount(0);
}

test.describe('AI isolation, overview, and barcode hardening', () => {
  test('overview stays within 360, 390, and 412 pixel viewports', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'One Chromium project covers the explicit width matrix.');
    await page.setViewportSize({ width: 360, height: 900 });
    await openAuthenticated(page);
    const rewrite = page.getByRole('button', { name: 'Rewrite the brief with AI' });
    await expect(rewrite).toBeEnabled();
    await rewrite.click();
    // This is the first AI action in its shard: in CI the dev server compiles the action's
    // module on this request, which has taken longer than the default 10 s on GitHub's
    // runners (it passes in about 3 s once compiled). The assertion is unchanged.
    await expect(page.getByTestId('home-ai-overview-result')).toBeVisible({ timeout: 30_000 });

    for (const width of [360, 390, 412]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByRole('button', { name: 'Rewrite the brief with AI' })).toBeVisible();
      const bounds = await page.evaluate(() => ({
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      }));
      expect(bounds.scrollWidth, `${width}px viewport overflow`).toBeLessThanOrEqual(bounds.clientWidth);
    }
  });

  test('server actions reject altered Household B context before data or fallback access', async ({ request }) => {
    const ownerToken = await emulatorIdToken(request, 'e2e-owner-uid');
    for (const operation of ['overview', 'categorize', 'recipe', 'maintenance', 'barcode']) {
      const result = await probe(request, ownerToken, {
        operation,
        householdId: householdB,
        barcode: '012345678905',
      });
      expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      expect(JSON.stringify(result)).not.toContain('HOUSEHOLD-B-PRIVATE');
    }

    const householdResult = await probe(request, ownerToken, {
      operation: 'barcode',
      householdId: householdA,
      barcode: '012345678905',
    });
    expect(householdResult).toMatchObject({
      ok: true,
      data: { source: 'household', productName: 'E2E Oat Cereal' },
    });
  });

  test('a memberEmails-only identity has no AI authority and barcode fixtures map only supported quantities', async ({ request }) => {
    // Membership records are the only authority (matches firestore.rules); a legacy
    // email listing without a record is refused, not downgraded to member.
    const legacyToken = await emulatorIdToken(request, 'e2e-legacy-uid');
    const legacyOverview = await probe(request, legacyToken, { operation: 'overview', householdId: householdA });
    expect(legacyOverview).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    const ownerToken = await emulatorIdToken(request, 'e2e-owner-uid');
    const cases = [
      ['008500001280', { source: 'open_food_facts', productName: 'E2E Family Juice', quantity: 128, unit: 'fl oz' }],
      ['009900045000', { source: 'open_food_facts', productName: 'E2E Yogurt Multipack', quantity: 450, unit: 'g' }],
      ['007700000006', { source: 'open_food_facts', productName: 'E2E Odd Measure' }],
      ['000000000404', { source: 'none', productName: null }],
      // BL-9: a lookup that cannot answer is not "not found".
      ['000000000408', { source: 'unavailable', unavailableReason: 'timeout', productName: null }],
      ['000000000429', { source: 'unavailable', unavailableReason: 'rate_limited', productName: null }],
      ['000000000422', { source: 'unavailable', unavailableReason: 'error', productName: null }],
    ] as const;
    for (const [barcode, expected] of cases) {
      const result = await probe(request, ownerToken, { operation: 'barcode', householdId: householdA, barcode });
      expect(result).toMatchObject({ ok: true, data: expected });
      if (barcode === '007700000006') {
        expect(result.data.quantity).toBeUndefined();
        expect(result.data.unit).toBeUndefined();
      }
    }
  });

  test('an exhausted daily AI quota blocks only model calls: barcode scans and overview facts keep working', async ({ request }) => {
    // The quota uses the server's real clock (UTC day), not the browser's fixed clock.
    const day = new Date().toISOString().slice(0, 10);
    const usage = adminDb.collection('aiUsage').doc(`user_e2e-owner-uid_${day}`);
    await usage.set({ scope: 'user', id: 'e2e-owner-uid', day, count: 100_000, byFlow: {}, expiresAt: new Date(Date.now() + 86_400_000) });
    try {
      const ownerToken = await emulatorIdToken(request, 'e2e-owner-uid');
      const barcode = await probe(request, ownerToken, { operation: 'barcode', householdId: householdA, barcode: '008500001280' });
      expect(barcode).toMatchObject({ ok: true, data: { source: 'open_food_facts', productName: 'E2E Family Juice' } });

      const overview = await probe(request, ownerToken, { operation: 'overview', householdId: householdA });
      expect(overview).toMatchObject({ ok: true, data: { aiStatus: 'quota_exceeded', narrative: null } });
      expect(overview.data.facts).toBeTruthy();

      expect((await usage.get()).data()?.count, 'neither call took quota').toBe(100_000);
    } finally {
      await usage.delete();
    }
  });

  // The AI Overview is folded into the morning brief (H04): its sparkle asks the same
  // overview flow, and the result shows HomeHub's exact counts under the AI-written line.
  test('overview is on-demand, exact, transient, and useful through deterministic provider failures', async ({ page }, testInfo) => {
    const choreRef = adminDb.collection('households').doc(householdA).collection('chores').doc('chore-kitchen');
    await openAuthenticated(page);
    await expect(page.getByRole('button', { name: 'Rewrite the brief with AI' })).toBeVisible();
    await expect(page.getByTestId('home-ai-overview-result')).toHaveCount(0);

    // The busy state lasts only as long as the overview request, which the e2e provider
    // answers at once. Server actions POST to the page URL, so hold this page's POSTs
    // until the busy state has been seen, then let them through.
    let releaseOverview!: () => void;
    const overviewHeld = new Promise<void>((resolve) => { releaseOverview = resolve; });
    const holdActions = async (route: Route) => {
      if (route.request().method() === 'POST') await overviewHeld;
      await route.continue();
    };
    const homePage = (url: URL) => url.pathname === '/';
    await page.route(homePage, holdActions);
    try {
      await page.getByRole('button', { name: 'Rewrite the brief with AI' }).click();
      await expect(page.getByRole('button', { name: 'Rewriting the brief with AI' })).toBeDisabled();
    } finally {
      releaseOverview();
    }
    const result = page.getByTestId('home-ai-overview-result');
    await expect(result).toBeVisible();
    await page.unroute(homePage, holdActions);
    const exactSeededMetrics = {
      chores: ['Open this week', '1', '0 overdue'],
      shopping: ['Needed items', '3', '2 lists'],
      pantry: ['Expiring soon', '1', '0 expired'],
      maintenance: ['Maintenance due', '6', '0 overdue'],
      pets: ['Pets', '2', '3 recent care logs'],
      notifications: ['Unread notices', '2'],
      household: ['Pending members', '1', '4 active'],
      barcode: ['Saved products', '1'],
    };
    for (const [section, expected] of Object.entries(exactSeededMetrics)) {
      const metric = result.getByTestId(`overview-metric-${section}`);
      const expectedText = testInfo.project.name === 'desktop-chromium' ? expected : expected.slice(0, 1);
      for (const text of expectedText) {
        await expect(metric.getByText(text, { exact: true })).toBeVisible();
      }
    }
    await expect(page.getByRole('button', { name: 'Rewrite the brief with AI' })).toBeVisible();

    for (const [scenario, message] of [
      ['rate-limit', 'rate limited'],
      ['timeout', 'took too long'],
      ['malformed', 'could not be validated'],
      ['provider-error', 'temporarily unavailable'],
    ] as const) {
      await choreRef.update({ task: `AI-TEST:${scenario} Reset the kitchen` });
      await page.getByRole('button', { name: 'Rewrite the brief with AI' }).click();
      await expect(result.getByText(new RegExp(message, 'i'))).toBeVisible();
      await expect(result.getByText('Open this week')).toBeVisible();
    }
    await choreRef.update({ task: 'Reset the kitchen' });

    await page.reload();
    await expect(page.getByTestId('home-ai-overview-result')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Rewrite the brief with AI' })).toBeVisible();
  });

  test('limited user sees only authorized overview sections', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: 'http://127.0.0.1:9002', colorScheme: 'dark' });
    const page = await context.newPage();
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/e2e-login?uid=e2e-limited-uid');
    await expect(page).toHaveURL('/');
    await page.getByRole('button', { name: 'Rewrite the brief with AI' }).click();
    const result = page.getByTestId('home-ai-overview-result');
    await expect(result.getByText('Pets', { exact: true })).toBeVisible();
    await expect(result.getByText('Needed items')).toHaveCount(0);
    await expect(result.getByText('Unread notices')).toHaveCount(0);
    await expect(result.getByText('Pending members')).toHaveCount(0);
    await context.close();
  });

  test('the pantry form scanner shows the scan card with Put in pantry, keeping one package of the scanned size (SH3-22, BL-1)', async ({ page }) => {
    const pantry = adminDb.collection('households').doc(householdA).collection('pantry-inventory');
    const codes = ['008500001280', '0008500001280', '007700000006', '0007700000006'];
    const batchesOf = async () => (await pantry.where('barcode', 'in', codes).get()).docs.map((entry) => entry.data());
    const library = adminDb.collection('households').doc(householdA).collection('barcode-library');
    const cleanUp = async () => {
      for (const entry of (await pantry.where('barcode', 'in', codes).get()).docs) await entry.ref.delete();
      for (const name of ['E2E Family Juice', 'E2E Odd Measure']) for (const entry of (await library.where('name', '==', name).get()).docs) await entry.ref.delete();
    };
    await cleanUp();
    try {
      await openAuthenticated(page, '/shopping');
      await page.getByRole('tab', { name: 'Inventory' }).click();
      await page.getByRole('button', { name: 'Add Item' }).click();
      const itemDialog = page.getByRole('dialog', { name: 'Add New Item' });
      await itemDialog.getByRole('button', { name: 'Scan Barcode' }).click();
      const scanner = page.getByRole('dialog', { name: 'Scan Barcode' });
      await scanner.getByLabel('Barcode number').fill('008500001280');
      await scanner.getByRole('button', { name: 'Use barcode' }).click();
      // The card, not a prefilled form: Put in pantry is the primary button, and "Remember this
      // barcode" replaces the old separate Save to library step (BL3-3).
      await expect(scanner.getByTestId('scan-card-name')).toHaveValue('E2E Family Juice');
      await expect(scanner.getByTestId('scan-card-pantry')).toHaveClass(/bg-primary/);
      await expect(page.getByText(/Save to (your )?library/)).toHaveCount(0);
      const remember = scanner.getByTestId('scan-card-remember');
      if ((await remember.count()) > 0 && (await remember.getAttribute('aria-checked')) === 'true') await remember.click();
      await scanner.getByTestId('scan-card-pantry').click();
      await expect(scanner.getByTestId('scan-card')).toHaveCount(0);
      // Pantry v2 (BL-1): a scanned volume is ONE package of that size, never 128 packages.
      await expect.poll(async () => (await batchesOf()).map((batch) => [batch.name, batch.packages, batch.packageSize, batch.unit]), { timeout: 15_000 })
        .toEqual([['E2E Family Juice', 1, 128, 'fl oz']]);
      await expect(scanner.getByTestId('scan-card-line')).toContainText('E2E Family Juice');

      // The scanner keeps scanning: no supported amount is one item, the counted default. With
      // "Remember this barcode" on, the product is saved with the Put in pantry itself.
      await scanner.getByLabel('Barcode number').fill('007700000006');
      await scanner.getByRole('button', { name: 'Use barcode' }).click();
      await expect(scanner.getByTestId('scan-card-name')).toHaveValue('E2E Odd Measure');
      await expect(remember).toHaveAttribute('aria-checked', 'true');
      await scanner.getByTestId('scan-card-pantry').click();
      await expect.poll(async () => (await batchesOf()).filter((batch) => batch.name === 'E2E Odd Measure').map((batch) => [batch.packages, batch.unit]), { timeout: 15_000 })
        .toEqual([[1, 'items']]);
      // 007700000006 has no valid check digit, so the product is saved under the code as scanned.
      await expect.poll(async () => (await library.where('name', '==', 'E2E Odd Measure').get()).docs.map((entry) => entry.id), { timeout: 15_000 }).toEqual(['007700000006']);
      await expect(scanner.getByTestId('scan-card-line')).toContainText('Remembered in the library');
      // No separate step offered after the action, in the scanner or the form behind it.
      await expect(page.getByText(/Save to (your )?library/)).toHaveCount(0);
      expect((await library.where('name', '==', 'E2E Family Juice').get()).size).toBe(0);
    } finally {
      await cleanUp();
    }
  });
});
