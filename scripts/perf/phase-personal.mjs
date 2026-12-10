import { chromium } from 'playwright';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { BASE, save, stats, newContext, newPage, metrics, diffMetrics, READY_FN, frames, login, launchOptions } from './lib.mjs';

// Startup (cold and warm), module navigation, dialogs, a shopping tick and idle cost for one
// profile. Usage: node scripts/perf/phase-personal.mjs <desktop|phone> [uid] [tag]
// Navigations without a visible link are direct URL loads (mode "hard") and are reported apart.
const kind = process.argv[2] || 'desktop';
const uid = process.argv[3];
const tag = process.argv[4] || kind;
const HH = uid ? 'the-otter-residence-e2e' : 'the-foxy-residence-e2e';
// The shopping list and item the tick measures (seed-large.mjs gives household B perf-list-* lists).
const SHOP = uid ? { list: 'perf-list-0', item: 'it-1' } : { list: 'weekly-groceries', item: 'bananas' };
const db = getFirestore(getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' }));
const browser = await chromium.launch(launchOptions());
const R = { kind, tag, landing: [], coldLaunch: [], warmLaunch: [], nav: {}, dialogs: {}, taps: {}, idle: null, errors: [] };
const authFn = () => new Promise(res => { const f = () => { const b = [...document.querySelectorAll('header button, nav button')].find(x => /account/i.test(x.getAttribute('aria-label') || '')); if (b) return res(performance.now()); if (performance.now() > 20000) return res(null); requestAnimationFrame(f); }; f(); });
async function launch(ctx, label) {
  const s = await newPage(ctx, kind); const m0 = await metrics(s.cdp).catch(() => null);
  await s.page.goto(BASE + '/', { timeout: 60000, waitUntil: 'commit' });
  const [ready, auth] = await Promise.all([s.page.evaluate(READY_FN, { path: '/', minText: 300 }), s.page.evaluate(authFn)]);
  await s.page.waitForTimeout(1500);
  const p = await s.page.evaluate(() => ({ lcp: window.__perf.lcp, cls: window.__perf.cls, fcp: window.__perf.fcp, commits: window.__perf.commits, lt: window.__perf.longTasks, shifts: window.__perf.shifts }));
  const m1 = await metrics(s.cdp);
  return { s, rec: { label, visible: Math.round(ready.visible), ready: Math.round(ready.ready), timedOut: ready.timedOut, auth: auth && Math.round(auth), fcp: Math.round(p.fcp), lcp: Math.round(p.lcp), cls: +p.cls.toFixed(3), commits: p.commits, longTaskMs: p.lt.reduce((a, x) => a + x[1], 0), longTaskMax: Math.max(0, ...p.lt.map(x => x[1])), scriptKB: Math.round(s.net.scriptBytes / 1024), totalKB: Math.round(s.net.bytes / 1024), requests: s.net.total, listenTargets: s.net.addTargets, fsKB: Math.round(s.net.fsBytes / 1024), shifts: p.shifts, m: m0 && diffMetrics(m0, m1) } };
}
try {
  // 1. signed-out landing, cold
  if (!uid) for (let i = 0; i < 5; i++) { const ctx = await newContext(browser, kind); const s = await newPage(ctx, kind); await s.page.goto(BASE + '/', { waitUntil: 'load', timeout: 60000 }); await s.page.waitForTimeout(2500); const p = await s.page.evaluate(() => ({ lcp: window.__perf.lcp, cls: window.__perf.cls, fcp: window.__perf.fcp, lt: window.__perf.longTasks })); R.landing.push({ fcp: Math.round(p.fcp), lcp: Math.round(p.lcp), cls: +p.cls.toFixed(3), longTaskMs: p.lt.reduce((a, x) => a + x[1], 0), scriptKB: Math.round(s.net.scriptBytes / 1024), totalKB: Math.round(s.net.bytes / 1024) }); await ctx.close(); }
  const state = await login(browser, kind, uid);
  // 2. cold signed-in launch and warm launches
  let keep = null;
  for (let i = 0; i < 5; i++) {
    const ctx = await newContext(browser, kind, { storageState: state });
    const c = await launch(ctx, 'cold'); R.coldLaunch.push(c.rec); await c.s.page.close(); await new Promise(r => setTimeout(r, 2000));
    for (let j = 0; j < 2; j++) { const w = await launch(ctx, 'warm'); R.warmLaunch.push(w.rec); if (i === 4 && j === 1) keep = { ctx, s: w.s }; else await w.s.page.close(); }
    if (i < 4) await ctx.close();
  }
  const { ctx, s } = keep; const page = s.page;
  // 3. navigation
  const mods = ['/shopping', '/pets', '/maintenance', '/chores', '/calendar', '/automation', '/notifications', '/household', '/profile', '/'];
  for (let round = 0; round < (kind === 'phone' ? 4 : 6); round++) for (const path of mods) {
    try {
      s.resetNet(); await page.evaluate(() => { window.__perf.commits = 0; window.__perf.longTasks = []; });
      const m0 = await metrics(s.cdp);
      let link = page.locator('a[href="' + path + '"]:visible').first();
      let mode = 'client';
      if (await link.count() === 0) { mode = 'hard'; await page.evaluate(() => { window.__perf.lastDown = performance.now(); }); await page.goto(BASE + path, { waitUntil: 'commit' }); }
      else await link.click({ timeout: 5000 });
      const r = await page.evaluate(READY_FN, { path, minText: 150 });
      const down = await page.evaluate(() => window.__perf.lastDown);
      const p = await page.evaluate(() => ({ commits: window.__perf.commits, lt: window.__perf.longTasks }));
      const m1 = await metrics(s.cdp);
      (R.nav[path] ||= []).push({ round, mode, visible: Math.round(r.visible - down), ready: Math.round(r.ready - down), timedOut: r.timedOut, busy: r.busy, onPath: r.onPath, text: r.text, at: Date.now(), commits: p.commits, longTaskMs: p.lt.reduce((a, x) => a + x[1], 0), scriptKB: Math.round(s.net.scriptBytes / 1024), listenTargets: s.net.addTargets, fsKB: Math.round(s.net.fsBytes / 1024), m: diffMetrics(m0, m1) });
      await page.waitForTimeout(400);
    } catch (e) { R.errors.push('nav ' + path + ': ' + String(e).slice(0, 160)); }
  }
  // PF-5: Home return. A client navigation away (Shopping) and back to Home by its link, five
  // times: what a return to Home costs inside one page load (the nav loop above reaches Home
  // after /profile's direct URL load, a fresh page).
  R.homeReturn = [];
  for (let round = 0; round < 5; round++) {
    try {
      await page.locator('a[href="/shopping"]:visible').first().click({ timeout: 5000 });
      await page.evaluate(READY_FN, { path: '/shopping', minText: 150 });
      await page.waitForTimeout(400);
      s.resetNet(); await page.evaluate(() => { window.__perf.commits = 0; window.__perf.longTasks = []; });
      await page.locator('a[href="/"]:visible').first().click({ timeout: 5000 });
      const r = await page.evaluate(READY_FN, { path: '/', minText: 150 });
      const down = await page.evaluate(() => window.__perf.lastDown);
      const p = await page.evaluate(() => ({ commits: window.__perf.commits, lt: window.__perf.longTasks }));
      R.homeReturn.push({ round, visible: Math.round(r.visible - down), ready: Math.round(r.ready - down), timedOut: r.timedOut, commits: p.commits, longTaskMs: p.lt.reduce((a, x) => a + x[1], 0), listenTargets: s.net.addTargets });
      await page.waitForTimeout(400);
    } catch (e) { R.errors.push('home return: ' + String(e).slice(0, 160)); }
  }
  // 4. dialogs
  const dialogTime = async (name, open) => { const out = []; for (let i = 0; i < 8; i++) { try { await open(); const t = await page.evaluate(() => new Promise(res => { const f = () => { const d = document.querySelector('[role=dialog]'); if (d && d.getBoundingClientRect().height > 0) return res(performance.now() - window.__perf.lastDown); requestAnimationFrame(f); }; f(); })); out.push(Math.round(t)); await page.keyboard.press('Escape'); await page.waitForTimeout(500); } catch (e) { R.errors.push('dialog ' + name + ': ' + String(e).slice(0, 120)); break; } } R.dialogs[name] = out; };
  await page.goto(BASE + '/'); await page.evaluate(READY_FN, { path: '/', minText: 300 });
  await dialogTime('palette', async () => { const b = page.getByRole('button', { name: /search or quick add/i }).first(); await b.click({ timeout: 5000 }); });
  for (const [path, names] of [['/pets', [/add pet/i]], ['/shopping', [/new list/i, /add item/i]], ['/maintenance', [/log maintenance/i, /add/i]], ['/chores', [/add chore/i, /new chore/i]]]) {
    await page.goto(BASE + path); await page.evaluate(READY_FN, { path, minText: 150 });
    for (const n of names) { const b = page.getByRole('button', { name: n }).first(); if (await b.count()) { await dialogTime(path + ' ' + n.source, () => b.click({ timeout: 5000 })); break; } }
  }
  // 5. tap feedback: shopping tick
  try {
    await page.goto(BASE + '/shopping?list=' + SHOP.list); await page.locator('[data-testid="shopping-item-' + SHOP.item + '"]').waitFor({ timeout: 30000 }); await page.waitForTimeout(2000);
    const itemRef = db.doc('households/' + HH + '/shopping-lists/' + SHOP.list + '/items/' + SHOP.item);
    const out = [];
    for (let i = 0; i < 10; i++) {
      const before = (await itemRef.get()).data()?.status;
      let changedAt = 0; const unsub = itemRef.onSnapshot(d => { if (d.data()?.status !== before && !changedAt) changedAt = Date.now(); });
      const cb = page.locator('[data-testid="shopping-item-' + SHOP.item + '"] [role=checkbox]').first();
      const fb = page.evaluate(() => new Promise(res => { const t0 = performance.now(); const mo = new MutationObserver(() => { mo.disconnect(); res(performance.now()); }); mo.observe(document.querySelector('main'), { subtree: true, attributes: true, childList: true, characterData: true }); setTimeout(() => res(null), 5000); }));
      s.resetNet(); await cb.click({ timeout: 5000 });
      const fbAt = await fb; const down = await page.evaluate(() => [window.__perf.lastDown, window.__perf.lastDownEpoch]);
      for (let k = 0; k < 100 && !changedAt; k++) await new Promise(r => setTimeout(r, 50));
      unsub();
      const ev = await page.evaluate((d) => window.__perf.events.filter((e) => e.start >= d - 5), down[0]);
      out.push({ feedback: fbAt && Math.round(fbAt - down[0]), committed: changedAt ? changedAt - down[1] : null, eventMax: Math.round(Math.max(0, ...ev.map(e => e.dur))), actions: s.net.actions.map(a => a.ms) });
      R.taps.shoppingTick = out;
      // A ticked item moves into the collapsed Purchased section: put it back and wait for its
      // row, so every sample ticks the same visible checkbox.
      await itemRef.update({ status: before });
      await cb.waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForTimeout(800);
    }
    R.taps.shoppingTick = out;
  } catch (e) { R.errors.push('tap shopping: ' + String(e).slice(0, 200)); }
  // 6. idle on dashboard
  await page.goto(BASE + '/'); await page.evaluate(READY_FN, { path: '/', minText: 300 }); await page.waitForTimeout(3000);
  await page.evaluate(() => { window.__perf.commits = 0; window.__perf.longTasks = []; });
  const i0 = await metrics(s.cdp); await page.waitForTimeout(60000); const i1 = await metrics(s.cdp);
  R.idle = { seconds: 60, commits: await page.evaluate(() => window.__perf.commits), longTaskMs: await page.evaluate(() => window.__perf.longTasks.reduce((a, x) => a + x[1], 0)), m: diffMetrics(i0, i1), frames: await frames(page, 5000) };
  await ctx.close();
} catch (e) { R.errors.push('fatal: ' + String(e).slice(0, 300)); }
await browser.close();
const summary = { kind: R.kind, tag: R.tag, landing: { lcp: stats(R.landing.map(x => x.lcp)), fcp: stats(R.landing.map(x => x.fcp)), cls: R.landing.map(x => x.cls), scriptKB: stats(R.landing.map(x => x.scriptKB)) }, cold: { ready: stats(R.coldLaunch.map(x => x.ready)), auth: stats(R.coldLaunch.map(x => x.auth)), lcp: stats(R.coldLaunch.map(x => x.lcp)), scriptKB: stats(R.coldLaunch.map(x => x.scriptKB)), longTaskMs: stats(R.coldLaunch.map(x => x.longTaskMs)), listen: stats(R.coldLaunch.map(x => x.listenTargets)), commits: stats(R.coldLaunch.map(x => x.commits)), timedOut: R.coldLaunch.filter(x => x.timedOut).length }, warm: { ready: stats(R.warmLaunch.map(x => x.ready)), auth: stats(R.warmLaunch.map(x => x.auth)), lcp: stats(R.warmLaunch.map(x => x.lcp)), cls: stats(R.warmLaunch.map(x => x.cls * 1000)), scriptKB: stats(R.warmLaunch.map(x => x.scriptKB)), timedOut: R.warmLaunch.filter(x => x.timedOut).length }, nav: Object.fromEntries(Object.entries(R.nav).map(([k, v]) => [k, { mode: v[0]?.mode, first: v[0] && { ready: v[0].ready, visible: v[0].visible, scriptKB: v[0].scriptKB, timedOut: v[0].timedOut }, warm: stats(v.slice(1).map(x => x.ready)), warmVisible: stats(v.slice(1).map(x => x.visible)), commits: stats(v.slice(1).map(x => x.commits)), longTaskMs: stats(v.slice(1).map(x => x.longTaskMs)), listen: stats(v.slice(1).map(x => x.listenTargets)), timeouts: v.filter(x => x.timedOut).length }])), homeReturn: R.homeReturn && { ready: stats(R.homeReturn.map(x => x.ready)), visible: stats(R.homeReturn.map(x => x.visible)), listen: stats(R.homeReturn.map(x => x.listenTargets)), commits: stats(R.homeReturn.map(x => x.commits)), longTaskMs: stats(R.homeReturn.map(x => x.longTaskMs)), timeouts: R.homeReturn.filter(x => x.timedOut).length }, dialogs: Object.fromEntries(Object.entries(R.dialogs).map(([k, v]) => [k, stats(v)])), taps: R.taps.shoppingTick && { feedback: stats(R.taps.shoppingTick.map(x => x.feedback)), committed: stats(R.taps.shoppingTick.map(x => x.committed)), eventMax: stats(R.taps.shoppingTick.map(x => x.eventMax)), actions: R.taps.shoppingTick.flatMap(x => x.actions) }, idle: R.idle, errors: R.errors };
save('A-' + tag, R); save('A-' + tag + '-summary', summary);
console.log(JSON.stringify(summary));

// A phase that could not complete must fail the run (its JSON keeps the diagnostics).
process.exit(R.errors.some((e) => e.startsWith('fatal')) ? 1 : 0);
