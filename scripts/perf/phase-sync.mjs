import { chromium } from 'playwright';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { BASE, save, stats, newContext, newPage, READY_FN, login, launchOptions } from './lib.mjs';

// Cross-device sync: an Admin write's time to appear on desktop, phone and a paired tablet.
const db = getFirestore(getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' }));
const browser = await chromium.launch(launchOptions());
const R = { samples: [], errors: [] };
const state = await login(browser, 'desktop');
const pages = {};
for (const kind of ['desktop', 'phone']) { const ctx = await newContext(browser, kind, { storageState: state }); const s = await newPage(ctx, kind); await s.page.goto(BASE + '/shopping?list=weekly-groceries'); await s.page.evaluate(READY_FN, { path: '/shopping', minText: 150 }); await s.page.waitForTimeout(2500); pages[kind] = s.page; }
// tablet
try {
  const octx = await newContext(browser, 'desktop', { storageState: state }); const op = await octx.newPage();
  await op.goto(BASE + '/household?tab=devices'); await op.getByRole('button', { name: 'Add a wall tablet' }).click({ timeout: 60000 });
  await op.getByLabel('Tablet name').fill('Sync tablet'); await op.getByLabel('Room').fill('Kitchen'); await op.getByRole('button', { name: 'Create code' }).click();
  const codeEl = op.getByTestId('device-code-value'); await codeEl.waitFor({ timeout: 30000 }); await op.waitForTimeout(500); const code = (await codeEl.textContent()).trim(); await octx.close();
  const tctx = await newContext(browser, 'tablet'); const t = await newPage(tctx, 'tablet');
  await t.page.goto(BASE + '/setup'); await t.page.getByLabel('Tablet code').fill(code); await t.page.getByRole('button', { name: 'Set up this tablet' }).click();
  await t.page.getByTestId('tablet-shell').waitFor({ timeout: 60000 }); await t.page.getByTestId('tablet-rail-shopping').click().catch(() => {}); await t.page.waitForTimeout(3000);
  const wg = t.page.getByText('Weekly Groceries').first(); if (await wg.count()) { await wg.click().catch(() => {}); await t.page.waitForTimeout(2000); }
  pages.tablet = t.page;
} catch (e) { R.errors.push('tablet: ' + String(e).slice(0, 200)); }
const ref = db.doc('households/the-foxy-residence-e2e/shopping-lists/weekly-groceries/items/butter');
const orig = (await ref.get()).data().name;
for (let i = 0; i < 10; i++) {
  const token = 'Butter sync ' + i + '-' + Math.random().toString(36).slice(2, 6);
  const waits = Object.entries(pages).map(([k, p]) => p.waitForFunction(tok => document.body.innerText.includes(tok), token, { timeout: 15000, polling: 'raf' }).then(() => [k, Date.now()]).catch(() => { R.errors.push(`sample ${i}: ${k} did not show the update within 15 s`); return [k, null]; }));
  const t0 = Date.now(); await ref.update({ name: token });
  const res = await Promise.all(waits);
  R.samples.push(Object.fromEntries(res.map(([k, t]) => [k, t ? t - t0 : null])));
  await new Promise(r => setTimeout(r, 800));
}
await ref.update({ name: orig });
await browser.close();
// Timeouts are failures, counted per device, never dropped from the picture (stats() skips nulls).
const S = Object.fromEntries(Object.keys(pages).map(k => [k, { ...stats(R.samples.map(x => x[k])), timeouts: R.samples.filter(x => x[k] === null).length }]));
save('M-sync', { R, S }); console.log(JSON.stringify({ S, errors: R.errors }));

// A phase that could not complete must fail the run (its JSON keeps the diagnostics).
process.exit(R.errors.length > 0 ? 1 : 0);
