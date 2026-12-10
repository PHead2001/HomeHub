import { chromium } from 'playwright';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { BASE, save, stats, newContext, newPage, READY_FN, login, launchOptions } from './lib.mjs';

// Components rendered per interaction (audit 3 EH-8): how far an update spreads below the Auth
// provider and the tablet shell. React commits alone can't show it (one toast is one commit
// whether three components render or three hundred). Desktop: dashboard idle and shopping ticks
// with their Undo toast. Tablet: idle, a plain tap, the minute turnover, a section switch and a
// shopping tick with its Undo toast. Usage: node scripts/perf/phase-renders.mjs
const db = getFirestore(getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' }));
const HH = 'the-foxy-residence-e2e';
const OWNER_UID = 'e2e-owner-uid';
const ITEMS = ['bananas', 'spinach', 'avocados', 'onions', 'cheddar', 'eggs'];
const item = (id) => db.doc(`households/${HH}/shopping-lists/weekly-groceries/items/${id}`);
const browser = await chromium.launch(launchOptions());
const R = { desktop: { idle: null, shopTick: [] }, tablet: { idle: null, tap: [], minute: [], section: [], shopTick: [] }, errors: [] };
const zero = (page) => page.evaluate(() => Object.assign(window.__perf, { commits: 0, renders: 0, authRenders: 0, tabletRenders: 0 }));
const read = (page) => page.evaluate(() => ({ commits: window.__perf.commits, renders: window.__perf.renders, auth: window.__perf.authRenders, tablet: window.__perf.tabletRenders }));
const sum = (rows) => rows.length ? { n: rows.length, commits: stats(rows.map(r => r.commits)), renders: stats(rows.map(r => r.renders)), auth: stats(rows.map(r => r.auth)), tablet: stats(rows.map(r => r.tablet)) } : null;
const toastGone = (page) => page.waitForFunction(() => !document.querySelector('[data-testid="tablet-undo"], li[role="status"], ol[tabindex] > li'), null, { timeout: 20000 }).catch(() => undefined);

try {
  // Desktop: dashboard, then the shopping list.
  const state = await login(browser, 'desktop');
  const ctx = await newContext(browser, 'desktop', { storageState: state });
  const { page } = await newPage(ctx, 'desktop', { throttle: false });
  await page.goto(BASE + '/'); await page.evaluate(READY_FN, { path: '/', minText: 300 }); await page.waitForTimeout(3000);
  await zero(page); await page.waitForTimeout(30000); R.desktop.idle = { seconds: 30, ...(await read(page)) };
  await page.goto(BASE + '/shopping?list=weekly-groceries'); await page.locator('[data-testid="shopping-item-bananas"]').waitFor({ timeout: 30000 }); await page.waitForTimeout(2000);
  for (const id of ITEMS) {
    try {
      await zero(page);
      await page.locator(`[data-testid="shopping-item-${id}"] [role=checkbox]`).first().click({ timeout: 8000 });
      await page.waitForTimeout(1500); const tap = await read(page);
      // The Undo toast's whole life: shown, dismissed after the Undo window, removed.
      await page.waitForTimeout(10000); await toastGone(page); await page.waitForTimeout(1500);
      R.desktop.shopTick.push({ id, tap, withToast: await read(page) });
    } catch (e) { R.errors.push('desktop tick ' + id + ': ' + String(e).slice(0, 160)); }
  }
  await ctx.close();
  for (const id of ITEMS) await item(id).update({ status: 'needed' }).catch(() => {});

  // Tablet: pair a device the way phase-tablet.mjs does.
  const octx = await newContext(browser, 'desktop', { storageState: state }); const op = await octx.newPage();
  await op.goto(BASE + '/household?tab=devices'); await op.getByRole('button', { name: 'Add a wall tablet' }).click({ timeout: 60000 });
  await op.getByLabel('Tablet name').fill('Renders tablet'); await op.getByLabel('Room').fill('Kitchen'); await op.getByRole('button', { name: 'Create code' }).click();
  const codeEl = op.getByTestId('device-code-value'); await codeEl.waitFor({ timeout: 30000 }); await op.waitForTimeout(500);
  const code = (await codeEl.textContent()).trim(); await octx.close();
  const tctx = await newContext(browser, 'tablet');
  const t = await newPage(tctx, 'tablet', { throttle: false }); const pg = t.page;
  await pg.goto(BASE + '/setup'); await pg.getByLabel('Tablet code').fill(code); await pg.getByRole('button', { name: 'Set up this tablet' }).click();
  await pg.getByTestId('tablet-view-home').waitFor({ timeout: 60000 }); await pg.waitForTimeout(5000);
  // Idle on Home, away from a minute turnover.
  const toBoundary = () => pg.evaluate(() => 60000 - (Date.now() % 60000));
  if (await toBoundary() < 25000) await pg.waitForTimeout(await toBoundary() + 1500);
  await zero(pg); await pg.waitForTimeout(20000); R.tablet.idle = { seconds: 20, ...(await read(pg)) };
  // A plain tap on the top bar (wakes nothing, acts on nothing).
  for (let i = 0; i < 5; i++) {
    if (await toBoundary() < 3000) await pg.waitForTimeout(await toBoundary() + 1500);
    await zero(pg); await pg.mouse.click(640, 12); await pg.waitForTimeout(1000); R.tablet.tap.push(await read(pg));
  }
  // The minute turnover: 1 s before the boundary to 2 s after it.
  for (let i = 0; i < 2; i++) {
    await pg.waitForTimeout(Math.max(0, (await toBoundary()) - 1000));
    await zero(pg); await pg.waitForTimeout(3000); R.tablet.minute.push(await read(pg));
  }
  // Home to Shopping and back.
  for (let i = 0; i < 3; i++) {
    await zero(pg); await pg.getByTestId('tablet-rail-shopping').click(); await pg.getByTestId('tablet-view-shopping').waitFor({ timeout: 15000 }); await pg.waitForTimeout(1500); R.tablet.section.push(await read(pg));
    await pg.getByTestId('tablet-rail-home').click(); await pg.getByTestId('tablet-view-home').waitFor({ timeout: 15000 }); await pg.waitForTimeout(1500);
  }
  // A shopping tick for the owner, with its Undo toast.
  await pg.getByTestId('tablet-rail-shopping').click(); await pg.getByTestId('tablet-view-shopping').waitFor({ timeout: 15000 }); await pg.waitForTimeout(2000);
  for (const id of ITEMS.slice(0, 3)) {
    try {
      const done = pg.getByTestId('tablet-done'); if (await done.isVisible().catch(() => false)) { await done.click(); await pg.waitForTimeout(800); }
      await zero(pg);
      await pg.getByTestId('tablet-shopping-item-' + id).click({ timeout: 8000 });
      await pg.getByTestId('who-is-here').waitFor({ timeout: 8000 }); await pg.waitForTimeout(700);
      await pg.getByTestId('who-person-' + OWNER_UID).click();
      await pg.getByTestId('tablet-undo').first().waitFor({ timeout: 15000 }); await pg.waitForTimeout(1500);
      const tap = await read(pg);
      // Tablet toasts stay until replaced or dismissed: close it as a person would.
      await pg.keyboard.press('Escape').catch(() => {}); await pg.waitForTimeout(1500);
      R.tablet.shopTick.push({ id, tap, withToast: await read(pg) });
    } catch (e) { R.errors.push('tablet tick ' + id + ': ' + String(e).slice(0, 160)); }
  }
} catch (e) { R.errors.push(String(e).slice(0, 300)); }
await browser.close();
for (const id of ITEMS) await item(id).update({ status: 'needed' }).catch(() => {});
save('renders-raw', R);
const S = {
  desktop: { idle30s: R.desktop.idle, shopTickTap: sum(R.desktop.shopTick.map(x => x.tap)), shopTickWithToast: sum(R.desktop.shopTick.map(x => x.withToast)) },
  tablet: { idle20s: R.tablet.idle, tap: sum(R.tablet.tap), minuteTurnover: sum(R.tablet.minute), sectionSwitch: sum(R.tablet.section), shopTickTap: sum(R.tablet.shopTick.map(x => x.tap)), shopTickWithToast: sum(R.tablet.shopTick.map(x => x.withToast)) },
  errors: R.errors,
};
save('renders-summary', S);
console.log(JSON.stringify(S, null, 1));

// A phase that could not complete must fail the run (its JSON keeps the diagnostics).
process.exit(R.errors.length > 0 ? 1 : 0);
