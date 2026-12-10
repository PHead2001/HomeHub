import { chromium } from 'playwright';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { BASE, save, stats, newContext, newPage, metrics, diffMetrics, READY_FN, frames, login, launchOptions } from './lib.mjs';

// A paired wall tablet (headless, 1263x818, touch): relaunch, sections, quick add, idle and
// ambient cost, ambient wake, and heap and event-listener counts across ambient cycles (PF-9).
// Usage: node scripts/perf/phase-tablet.mjs [ownerUid] [tag]; with household B's owner uid it pairs
// a tablet to the large household (seed-large.mjs, PF-5).
const db = getFirestore(getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' }));
const ownerUid = process.argv[2];
const tag = process.argv[3] || 'tablet';
const HH = ownerUid ? 'the-otter-residence-e2e' : 'the-foxy-residence-e2e';
const browser = await chromium.launch(launchOptions());
const R = { pair: null, relaunch: [], relaunchNoCache: [], sections: {}, more: {}, quickAdd: [], morePopover: [], idleHome: null, ambient: [], idleAmbient: null, heap: [], errors: [] };
const SHELL = '[data-testid="tablet-shell"]';
const waitChange = (prev) => new Promise(res => { const t0 = performance.now(); let stable = 0, last = ''; const f = () => { const el = document.querySelector('[data-testid="tablet-shell"]'); const txt = el ? el.innerText : ''; const now = performance.now(); const busy = el && el.querySelector('.animate-pulse,[aria-busy="true"]'); if (txt !== prev && !busy && txt.length > 50) { if (txt === last) { if (!stable) stable = now; if (now - stable >= 100) return res({ ready: stable, t: now }); } else stable = 0; } last = txt; if (now - t0 > 15000) return res({ ready: now, timedOut: true }); requestAnimationFrame(f); }; f(); });
try {
  const owner = await login(browser, 'desktop', ownerUid);
  const octx = await newContext(browser, 'desktop', { storageState: owner }); const op = await octx.newPage();
  await op.goto(BASE + '/household?tab=devices'); await op.getByRole('button', { name: 'Add a wall tablet' }).click({ timeout: 60000 });
  await op.getByLabel('Tablet name').fill('Perf tablet'); await op.locator('#new-device-room').fill('Kitchen'); await op.getByRole('button', { name: 'Create code' }).click();
  const codeEl = op.getByTestId('device-code-value'); await codeEl.waitFor({ timeout: 30000 }); await op.waitForTimeout(500);
  const code = (await codeEl.textContent()).trim(); await octx.close();
  const tctx = await newContext(browser, 'tablet');
  const s = await newPage(tctx, 'tablet'); const page = s.page;
  await page.goto(BASE + '/setup'); await page.getByLabel('Tablet code').fill(code);
  const tp = Date.now(); await page.getByRole('button', { name: 'Set up this tablet' }).click();
  await page.getByTestId('tablet-shell').waitFor({ timeout: 60000 }); R.pair = { shellMs: Date.now() - tp };
  const deviceId = (await db.collection('deviceCodes').doc(code).get()).get('usedByDeviceId'); R.deviceId = deviceId;
  await page.waitForTimeout(5000);
  let heapCdp = s.cdp; const heap = async (label) => { const m = await metrics(heapCdp); R.heap.push({ label, t: Date.now(), mb: +(m.JSHeapUsedSize / 1048576).toFixed(1), nodes: m.Nodes, listeners: m.JSEventListeners }); };
  await heap('paired');
  // relaunch (warm cache), and uncached: HTTP cache plus the service worker's Cache Storage and
  // registration cleared (the /api/sw worker serves hashed assets cache-first), pairing kept.
  const relaunch = async (clear) => { const p2 = await newPage(tctx, 'tablet'); if (clear) { await p2.cdp.send('Network.clearBrowserCache'); await p2.cdp.send('Storage.clearDataForOrigin', { origin: new URL(BASE).origin, storageTypes: 'cache_storage,service_workers' }); } await p2.page.goto(BASE + '/', { waitUntil: 'commit' }); const r = await p2.page.evaluate(({}) => new Promise(res => { const f = () => { const v = document.querySelector('[data-testid="tablet-view-home"]'); if (v && v.innerText.length > 50 && !v.querySelector('.animate-pulse')) return res(performance.now()); if (performance.now() > 20000) return res(null); requestAnimationFrame(f); }; f(); }), {}); await p2.page.waitForTimeout(1000); const p = await p2.page.evaluate(() => ({ lcp: window.__perf.lcp, cls: window.__perf.cls, commits: window.__perf.commits, lt: window.__perf.longTasks.reduce((a, x) => a + x[1], 0), shifts: window.__perf.shifts })); if (r == null) R.errors.push((clear ? 'uncached' : 'warm') + ' relaunch: home view not ready within 20 s'); const rec = { homeReady: r && Math.round(r), timedOut: r == null, lcp: Math.round(p.lcp), cls: +p.cls.toFixed(3), commits: p.commits, longTaskMs: p.lt, scriptKB: Math.round(p2.net.scriptBytes / 1024), listen: p2.net.addTargets, shifts: p.shifts }; await p2.page.close(); return rec; };
  await page.close();
  for (let i = 0; i < 5; i++) R.relaunch.push(await relaunch(false));
  for (let i = 0; i < 3; i++) R.relaunchNoCache.push(await relaunch(true));
  const t2 = await newPage(tctx, 'tablet'); const pg = t2.page; heapCdp = t2.cdp;
  await pg.goto(BASE + '/'); await pg.getByTestId('tablet-view-home').waitFor({ timeout: 30000 }); await pg.waitForTimeout(3000);
  const keys = await pg.$$eval('[data-testid^="tablet-rail-"]', els => els.map(e => e.getAttribute('data-testid')).filter(k => k !== 'tablet-rail-more'));
  const visit = async (bucket, key, opener) => { for (let round = 0; round < 6; round++) { try { const home = pg.getByTestId('tablet-rail-home'); if (round > 0 || key !== 'tablet-rail-home') { /* go home first so every switch changes view */ if (key !== 'tablet-rail-home') { await home.click(); await pg.waitForTimeout(600); } } const prev = await pg.$eval(SHELL, e => e.innerText); t2.resetNet(); await pg.evaluate(() => { window.__perf.commits = 0; window.__perf.longTasks = []; }); const m0 = await metrics(t2.cdp); const wait = pg.evaluate(waitChange, prev); await opener(); const r = await wait; const down = await pg.evaluate(() => window.__perf.lastDown); const p = await pg.evaluate(() => ({ c: window.__perf.commits, lt: window.__perf.longTasks.reduce((a, x) => a + x[1], 0) })); const m1 = await metrics(t2.cdp); (bucket[key] ||= []).push({ round, ms: Math.round(r.ready - down), timedOut: !!r.timedOut, commits: p.c, longTaskMs: p.lt, scriptKB: Math.round(t2.net.scriptBytes / 1024), listen: t2.net.addTargets, m: diffMetrics(m0, m1) }); await pg.waitForTimeout(500); } catch (e) { R.errors.push(key + ': ' + String(e).slice(0, 150)); break; } } };
  for (const k of keys) { if (k === 'tablet-rail-home') continue; await visit(R.sections, k, () => pg.getByTestId(k).click()); }
  // More popover items
  await pg.getByTestId('tablet-rail-home').click(); await pg.waitForTimeout(600);
  for (let i = 0; i < 6; i++) { await pg.getByTestId('tablet-rail-more').click(); const t = await pg.evaluate(() => new Promise(res => { const f = () => { const d = document.querySelector('[data-testid^="tablet-more-"]'); if (d && d.getBoundingClientRect().height > 0) return res(performance.now() - window.__perf.lastDown); requestAnimationFrame(f); }; f(); })); R.morePopover.push(Math.round(t)); await pg.keyboard.press('Escape'); await pg.waitForTimeout(400); }
  await pg.getByTestId('tablet-rail-more').click(); await pg.waitForTimeout(400);
  const moreKeys = await pg.$$eval('[data-testid^="tablet-more-"]', els => els.map(e => e.getAttribute('data-testid')).filter(k => k !== 'tablet-more-settings')); await pg.keyboard.press('Escape');
  for (const k of moreKeys) await visit(R.more, k, async () => { await pg.getByTestId('tablet-rail-more').click(); await pg.getByTestId(k).click(); });
  // quick add
  await pg.getByTestId('tablet-rail-home').click(); await pg.waitForTimeout(600);
  for (let i = 0; i < 8; i++) { try { await pg.getByTestId('tablet-add').click(); const t = await pg.evaluate(() => new Promise(res => { const f = () => { const d = document.querySelector('[role=dialog]'); if (d && d.getBoundingClientRect().height > 0) return res(performance.now() - window.__perf.lastDown); if (performance.now() - window.__perf.lastDown > 5000) return res(null); requestAnimationFrame(f); }; f(); })); R.quickAdd.push(t && Math.round(t)); await pg.keyboard.press('Escape'); await pg.waitForTimeout(500); } catch (e) { R.errors.push('quickadd ' + String(e).slice(0, 120)); break; } }
  await heap('after-sections');
  // idle on home 90 s
  await pg.getByTestId('tablet-rail-home').click(); await pg.waitForTimeout(2000);
  await pg.evaluate(() => { window.__perf.commits = 0; window.__perf.longTasks = []; }); let m0 = await metrics(t2.cdp); await pg.waitForTimeout(90000); let m1 = await metrics(t2.cdp);
  R.idleHome = { seconds: 90, commits: await pg.evaluate(() => window.__perf.commits), m: diffMetrics(m0, m1), frames: await frames(pg, 5000) };
  await heap('after-idle-home');
  // ambient: shorten idle via the device settings doc
  const dref = db.doc('households/' + HH + '/devices/' + deviceId);
  const before = (await dref.get()).data();
  await dref.set({ idle: { homeAfterSec: 30, ambientAfterSec: 30 } }, { merge: true });
  for (let c = 0; c < 3; c++) {
    const amb = await pg.getByTestId('tablet-ambient').waitFor({ timeout: 120000 }).then(() => true).catch(() => false);
    if (!amb) { R.errors.push('ambient never appeared'); break; }
    if (c === 0) { await pg.waitForTimeout(2000); await pg.evaluate(() => { window.__perf.commits = 0; }); m0 = await metrics(t2.cdp); await pg.waitForTimeout(60000); m1 = await metrics(t2.cdp); R.idleAmbient = { seconds: 60, commits: await pg.evaluate(() => window.__perf.commits), m: diffMetrics(m0, m1), frames: await frames(pg, 5000) }; }
    const w = pg.evaluate(() => new Promise(res => { const t0 = performance.now(); let gone = 0; const f = () => { const a = document.querySelector('[data-testid="tablet-ambient"]'); const now = performance.now(); if (!a && !gone) gone = now; const v = document.querySelector('[data-testid="tablet-view-home"]'); if (gone && v && v.innerText.length > 50) return res({ gone, home: now }); if (now - t0 > 10000) return res({ gone, home: null }); requestAnimationFrame(f); }; f(); }));
    await pg.touchscreen.tap(630, 400);
    const r = await w; const down = await pg.evaluate(() => window.__perf.lastDown);
    R.ambient.push({ dismissMs: r.gone ? Math.round(r.gone - down) : null, homeMs: r.home ? Math.round(r.home - down) : null });
    await heap('ambient-cycle-' + c);
  }
  await dref.set({ idle: before.idle ?? { homeAfterSec: 120, ambientAfterSec: 600 } }, { merge: true });
  await tctx.close();
} catch (e) { R.errors.push('fatal: ' + String(e).slice(0, 300)); }
await browser.close();
const S = { pair: R.pair, relaunch: { home: stats(R.relaunch.map(x => x.homeReady)), lcp: stats(R.relaunch.map(x => x.lcp)), cls: R.relaunch.map(x => x.cls), scriptKB: stats(R.relaunch.map(x => x.scriptKB)), listen: stats(R.relaunch.map(x => x.listen)), commits: stats(R.relaunch.map(x => x.commits)), timeouts: R.relaunch.filter(x => x.timedOut).length }, relaunchNoCache: { home: stats(R.relaunchNoCache.map(x => x.homeReady)), timeouts: R.relaunchNoCache.filter(x => x.timedOut).length, scriptKB: stats(R.relaunchNoCache.map(x => x.scriptKB)), longTaskMs: stats(R.relaunchNoCache.map(x => x.longTaskMs)) }, sections: Object.fromEntries(Object.entries({ ...R.sections, ...R.more }).map(([k, v]) => [k, { firstMs: v[0]?.ms, firstScriptKB: v[0]?.scriptKB, warm: stats(v.slice(1).map(x => x.ms)), commits: stats(v.slice(1).map(x => x.commits)), longTaskMs: stats(v.map(x => x.longTaskMs)), listen: stats(v.slice(1).map(x => x.listen)), timeouts: v.filter(x => x.timedOut).length }])), morePopover: stats(R.morePopover), quickAdd: stats(R.quickAdd), idleHome: R.idleHome, idleAmbient: R.idleAmbient, ambient: R.ambient, heap: R.heap, errors: R.errors };
save('T-' + tag, R); save('T-' + tag + '-summary', S); console.log(JSON.stringify(S));

// A phase that could not complete, or a relaunch whose home view never became ready, fails the run
// (its JSON keeps the diagnostics and the timed-out samples).
const relaunchTimedOut = [...R.relaunch, ...R.relaunchNoCache].some((x) => x.timedOut);
process.exit(R.errors.some((e) => e.startsWith('fatal')) || relaunchTimedOut ? 1 : 0);
