import { chromium } from 'playwright';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { BASE, save, stats, newContext, newPage, READY_FN, login, launchOptions } from './lib.mjs';

// Tap-to-feedback vs commit, measured apart (OD-10): shopping ticks (direct writes) and chore
// completions (server action). Usage: node scripts/perf/phase-taps.mjs <desktop|phone>
const db = getFirestore(getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' }));
const kind = process.argv[2] || 'desktop';
const browser = await chromium.launch(launchOptions());
const R = { kind, shop: [], chore: [], errors: [] };
const state = await login(browser, kind);
const ctx = await newContext(browser, kind, { storageState: state }); const s = await newPage(ctx, kind); const page = s.page;
const mutationWait = () => page.evaluate(() => new Promise(res => { const mo = new MutationObserver(() => { mo.disconnect(); res(performance.now()); }); mo.observe(document.querySelector('main'), { subtree: true, attributes: true, childList: true, characterData: true }); setTimeout(() => res(null), 5000); }));
try {
  await page.goto(BASE + '/shopping?list=weekly-groceries'); await page.locator('[data-testid="shopping-item-bananas"]').waitFor({ timeout: 30000 }); await page.waitForTimeout(2000);
  const ITEMS = ['bananas','spinach','avocados','onions','cheddar','eggs','butter','bread','pasta','oil','tp','dish-soap'];
  for (let i = 0; i < ITEMS.length; i++) { const id = ITEMS[i]; const ref = db.doc('households/the-foxy-residence-e2e/shopping-lists/weekly-groceries/items/' + id);
    const before = (await ref.get()).data()?.status; let changedAt = 0; const unsub = ref.onSnapshot(d => { if (d.data()?.status !== before && !changedAt) changedAt = Date.now(); });
    const fb = mutationWait(); s.resetNet();
    await page.locator('[data-testid="shopping-item-' + id + '"] [role=checkbox]').first().click({ timeout: 8000 });
    const fbAt = await fb; const [down, downEpoch] = await page.evaluate(() => [window.__perf.lastDown, window.__perf.lastDownEpoch]);
    for (let k = 0; k < 100 && !changedAt; k++) await new Promise(r => setTimeout(r, 50)); unsub();
    // A write that never commits is a failed measurement, not a missing sample.
    if (!changedAt) R.errors.push('shop ' + id + ': commit not observed within 5 s');
    const ev = await page.evaluate(d => window.__perf.events.filter(e => e.start >= d - 5).map(e => e.dur), down);
    R.shop.push({ feedback: fbAt && Math.round(fbAt - down), committed: changedAt ? changedAt - downEpoch : null, inp: Math.round(Math.max(0, ...ev)), actions: s.net.actions.map(a => a.ms), fsWrites: s.net.fsWrite });
    await page.waitForTimeout(1500);
  }
} catch (e) { R.errors.push('shop: ' + String(e).slice(0, 200)); }
try {
  const choresCol = db.collection('households/the-foxy-residence-e2e/chores'); const tpl = (await choresCol.doc('chore-kitchen').get()).data(); const today = new Date().toISOString().slice(0, 10); for (let i = 0; i < 8; i++) await choresCol.doc('perf-today-' + i).set({ ...tpl, task: 'Perf chore ' + i, dueDate: today, isCompleted: false });
  await page.goto(BASE + '/chores'); await page.evaluate(READY_FN, { path: '/chores', minText: 150 }); await page.waitForTimeout(2000);
  const col = db.collection('households/the-foxy-residence-e2e/chores');
  for (let i = 0; i < 8; i++) {
    const cb = page.locator('main [role=checkbox]:not([data-state=checked])').first(); if (!(await cb.count())) { R.errors.push('no chore checkbox'); break; }
    let changedAt = 0, first = true; const unsub = col.onSnapshot(q => { if (first) { first = false; return; } if (!changedAt && q.docChanges().length) changedAt = Date.now(); });
    await new Promise(r => setTimeout(r, 500));
    const fb = mutationWait(); s.resetNet(); await cb.click({ timeout: 8000 });
    const fbAt = await fb; const [down, downEpoch] = await page.evaluate(() => [window.__perf.lastDown, window.__perf.lastDownEpoch]);
    for (let k = 0; k < 100 && !changedAt; k++) await new Promise(r => setTimeout(r, 50)); unsub();
    if (!changedAt) R.errors.push('chore ' + i + ': commit not observed within 5 s');
    const ev = await page.evaluate(d => window.__perf.events.filter(e => e.start >= d - 5).map(e => e.dur), down);
    R.chore.push({ feedback: fbAt && Math.round(fbAt - down), committed: changedAt ? changedAt - downEpoch : null, inp: Math.round(Math.max(0, ...ev)), actions: s.net.actions.map(a => a.ms + 'ms ' + a.path), fsWrites: s.net.fsWrite });
    await page.keyboard.press('Escape'); await page.waitForTimeout(2500);
  }
} catch (e) { R.errors.push('chore: ' + String(e).slice(0, 200)); }
await browser.close();
for (const id of ['bananas','spinach','avocados','onions','cheddar','eggs','butter','bread','pasta','oil','tp','dish-soap']) await db.doc('households/the-foxy-residence-e2e/shopping-lists/weekly-groceries/items/' + id).update({ status: 'needed' }).catch(() => {});
for (let i = 0; i < 8; i++) await db.doc('households/the-foxy-residence-e2e/chores/perf-today-' + i).delete().catch(() => {});
save('Tap-' + kind, R);
console.log(JSON.stringify({ kind, shop: { feedback: stats(R.shop.map(x => x.feedback)), committed: stats(R.shop.map(x => x.committed)), inp: stats(R.shop.map(x => x.inp)), actions: R.shop.flatMap(x => x.actions), fsWrites: R.shop.map(x => x.fsWrites) }, chore: { feedback: stats(R.chore.map(x => x.feedback)), committed: stats(R.chore.map(x => x.committed)), inp: stats(R.chore.map(x => x.inp)), actions: R.chore.flatMap(x => x.actions).slice(0, 8) }, errors: R.errors }));

// A phase that could not complete must fail the run (its JSON keeps the diagnostics).
process.exit(R.errors.length > 0 ? 1 : 0);
