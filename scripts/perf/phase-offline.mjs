import { chromium } from 'playwright';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { BASE, save, stats, newContext, newPage, READY_FN, login, launchOptions } from './lib.mjs';

// Offline: relaunch while offline (PF-8) and an in-session offline tick with replay on reconnect.
const db = getFirestore(getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' }));
const kind = process.argv[2] || 'phone';
const browser = await chromium.launch(launchOptions());
const R = { kind, coldOffline: [], inSession: [], errors: [] };
const state = await login(browser, kind);
// relaunch while offline, waiting up to 60 s
{ const ctx = await newContext(browser, kind, { storageState: state }); const s = await newPage(ctx, kind); await s.page.goto(BASE + '/shopping?list=weekly-groceries'); await s.page.evaluate(READY_FN, { path: '/shopping', minText: 150 }); await s.page.waitForTimeout(4000);
  // The persistent cache must be in use, or this measures the emulator's memory cache (PF-8).
  R.persistentCache = await s.page.evaluate(() => indexedDB.databases().then((dbs) => dbs.some((d) => /firestore/i.test(d.name || ''))));
  await s.page.close(); await ctx.setOffline(true);
  const o = await newPage(ctx, kind, { network: false }); await o.page.goto(BASE + '/shopping?list=weekly-groceries', { waitUntil: 'commit' }).catch(() => {});
  const t = await o.page.evaluate(() => new Promise(res => { const f = () => { const has = document.querySelector('[data-testid^="shopping-item-"]'); if (has) return res(performance.now()); if (performance.now() > 60000) return res(null); requestAnimationFrame(f); }; f(); }));
  if (!t) R.errors.push('offline relaunch did not show cached list items within 60 s');
  R.coldOffline.push({ listItemsVisibleMs: t && Math.round(t), text: (await o.page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 200) }); await ctx.close(); }
// in-session: loaded online, then offline tick and reconnect
for (let i = 0; i < 5; i++) {
  const rec = {};
  try {
    const ctx = await newContext(browser, kind, { storageState: state }); const s = await newPage(ctx, kind, { network: false });
    await s.page.goto(BASE + '/shopping?list=weekly-groceries'); await s.page.locator('[data-testid="shopping-item-eggs"]').waitFor({ timeout: 30000 }); await s.page.waitForTimeout(2000);
    await ctx.setOffline(true); await s.page.waitForTimeout(1500);
    const ref = db.doc('households/the-foxy-residence-e2e/shopping-lists/weekly-groceries/items/eggs'); const before = (await ref.get()).data()?.status;
    const cb = s.page.locator('[data-testid="shopping-item-eggs"] [role=checkbox]').first();
    const fb = s.page.evaluate(() => new Promise(res => { const mo = new MutationObserver(() => { mo.disconnect(); res(performance.now()); }); mo.observe(document.querySelector('main'), { subtree: true, attributes: true, childList: true }); setTimeout(() => res(null), 5000); }));
    await cb.click({ timeout: 8000 }); const fbAt = await fb; const down = await s.page.evaluate(() => window.__perf.lastDown);
    rec.feedback = fbAt && Math.round(fbAt - down); await s.page.waitForTimeout(1500);
    rec.pendingUi = (await s.page.locator('main').innerText()).replace(/\s+/g, ' ').match(/.{0,50}(offline|sync|saving|waiting|pending|queued|not saved).{0,50}/i)?.[0] || null;
    let changedAt = 0; const unsub = ref.onSnapshot(d => { if (d.data()?.status !== before && !changedAt) changedAt = Date.now(); });
    const on = Date.now(); await ctx.setOffline(false);
    for (let k = 0; k < 300 && !changedAt; k++) await new Promise(r => setTimeout(r, 100));
    unsub(); rec.replayMs = changedAt ? changedAt - on : null;
    // A replay that never commits is a failed measurement, not a missing sample.
    if (rec.replayMs === null) rec.err = 'the offline tick did not reach Firestore within 30 s of reconnecting';
    await ref.update({ status: before }); await ctx.close();
  } catch (e) { rec.err = String(e).slice(0, 200); }
  R.inSession.push(rec);
}
await browser.close();
save('O2-' + kind, R); console.log(JSON.stringify({ coldOffline: R.coldOffline, feedback: stats(R.inSession.map(x => x.feedback)), replay: stats(R.inSession.map(x => x.replayMs)), replayTimeouts: R.inSession.filter(x => x.replayMs === null).length, pendingUi: R.inSession.map(x => x.pendingUi), errs: R.inSession.map(x => x.err).filter(Boolean) }));

// A phase that could not complete must fail the run (its JSON keeps the diagnostics).
process.exit(R.inSession.some((x) => x.err) || R.errors.length > 0 ? 1 : 0);
