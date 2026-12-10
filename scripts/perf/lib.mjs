// HomeHub performance harness (audit 3 section 19.7, OD-10): shared helpers for the phases in this
// folder. Runs against a production build (`next start`) and the Firebase emulators; see run.mjs
// and docs/testing/performance.md. Measured numbers are lab numbers, never production.
import { chromium, devices } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
export const BASE = 'http://127.0.0.1:9002';
// Results go to PERF_OUT (run.mjs sets it to perf-results/<stamp>/).
export const OUT = (process.env.PERF_OUT || 'perf-results/latest').replace(/\/?$/, '/');
export const save = (name, data) => { mkdirSync(OUT, { recursive: true }); writeFileSync(OUT + name + '.json', JSON.stringify(data, null, 1)); };
// --headed (PERF_HEADED=1) paints at the display's cadence, so Event Timing durations (INP) are
// meaningful; headless Chromium paints every 50-67 ms and inflates them (audit 3 PF-6).
export const launchOptions = () => ({ headless: process.env.PERF_HEADED !== '1' });
export const stats = (arr) => { const a = arr.filter(x => typeof x === 'number' && isFinite(x)).sort((x, y) => x - y); if (!a.length) return null; const q = p => a[Math.min(a.length - 1, Math.floor(p * (a.length - 1) + 0.5))]; return { n: a.length, p50: Math.round(q(0.5)), p90: Math.round(q(0.9)), max: Math.round(a[a.length - 1]), min: Math.round(a[0]) }; };
export const PROFILES = {
  desktop: { ctx: { viewport: { width: 1440, height: 900 }, colorScheme: 'dark' }, cpu: 1, net: { latency: 20, down: 30e6 / 8, up: 15e6 / 8 } },
  phone: { ctx: { ...devices['Pixel 7'], colorScheme: 'dark' }, cpu: 4, net: { latency: 40, down: 10e6 / 8, up: 5e6 / 8 } },
  tablet: { ctx: { viewport: { width: 1263, height: 818 }, hasTouch: true, isMobile: false, userAgent: 'Mozilla/5.0 (Linux; Android 14; HHTablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', colorScheme: 'dark' }, cpu: 2, net: { latency: 20, down: 30e6 / 8, up: 15e6 / 8 } },
};
export const INIT = () => {
  window.__perf = { commits: 0, renders: 0, authRenders: 0, tabletRenders: 0, longTasks: [], events: [], lcp: 0, cls: 0, fcp: 0, lastDown: 0, lastDownEpoch: 0 };
  // Components rendered per commit (audit 3 EH-8), counted the way React DevTools does: a subtree
  // is walked only where its children changed (an untouched subtree keeps its old fibers and their
  // old flags), and a fiber rendered when it mounted or has PerformedWork (1). authRenders and
  // tabletRenders count the rendered components that read the Auth or tablet shell context.
  const COMPONENT = new Set([0, 1, 11, 15]); // function, class, forwardRef, simple memo
  const reads = (fiber, test) => { for (let d = fiber.dependencies && fiber.dependencies.firstContext; d; d = d.next) if (test(d.memoizedValue)) return true; return false; };
  const isAuth = (v) => !!v && typeof v === 'object' && 'signInWithGoogle' in v;
  const isTablet = (v) => !!v && typeof v === 'object' && 'runAction' in v && 'openQuickAdd' in v;
  const countRenders = (root) => {
    const P = window.__perf; const top = root.current; if (!top) return;
    const stack = top.alternate && top.child === top.alternate.child ? [] : [[top.child, !top.alternate]];
    while (stack.length) {
      const [first, mountedAbove] = stack.pop();
      for (let f = first; f; f = f.sibling) {
        const mounted = mountedAbove || !f.alternate;
        if (COMPONENT.has(f.tag) && (mounted || (f.flags & 1))) { P.renders++; if (reads(f, isAuth)) P.authRenders++; if (reads(f, isTablet)) P.tabletRenders++; }
        if (f.child && (mounted || f.child !== f.alternate.child)) stack.push([f.child, mounted]);
      }
    }
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { renderers: new Map(), supportsFiber: true, isDisabled: false, inject(r) { const id = this.renderers.size + 1; this.renderers.set(id, r); return id; }, onCommitFiberRoot(_id, root) { window.__perf.commits++; try { countRenders(root); } catch { /* a React internals change: renders stop counting, commits do not */ } }, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onScheduleFiberRoot() {}, checkDCE() {} };
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__perf.longTasks.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true }); } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__perf.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput) { window.__perf.cls += e.value; (window.__perf.shifts ||= []).push({ v: +e.value.toFixed(3), t: Math.round(e.startTime), src: (e.sources || []).map(s => { const n = s.node; if (!n || !n.tagName) return '?'; return n.tagName.toLowerCase() + (n.getAttribute('data-testid') ? '[' + n.getAttribute('data-testid') + ']' : '') + (n.className && typeof n.className === 'string' ? '.' + n.className.split(' ').slice(0, 3).join('.') : '') + ' ' + JSON.stringify({ y0: Math.round(s.previousRect.y), y1: Math.round(s.currentRect.y), h0: Math.round(s.previousRect.height), h1: Math.round(s.currentRect.height) }); }) }); } }).observe({ type: 'layout-shift', buffered: true }); } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.name === 'first-contentful-paint') window.__perf.fcp = e.startTime; }).observe({ type: 'paint', buffered: true }); } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__perf.events.push({ name: e.name, start: Math.round(e.startTime), dur: e.duration, proc: Math.round(e.processingEnd - e.processingStart), delay: Math.round(e.processingStart - e.startTime), id: e.interactionId }); }).observe({ type: 'event', durationThreshold: 16, buffered: true }); } catch {}
  addEventListener('pointerdown', () => { window.__perf.lastDown = performance.now(); window.__perf.lastDownEpoch = Date.now(); }, true);
  addEventListener('keydown', () => { window.__perf.lastDown = performance.now(); window.__perf.lastDownEpoch = Date.now(); }, true);
};
export async function newContext(browser, kind, extra = {}) {
  const P = PROFILES[kind];
  const ctx = await browser.newContext({ ...P.ctx, ...extra });
  await ctx.addInitScript(INIT);
  return ctx;
}
// throttle: CPU and network emulation; network: false keeps the CPU rate but leaves connectivity
// to the context (the offline phase uses context.setOffline).
export async function newPage(ctx, kind, { throttle = true, network = throttle } = {}) {
  const P = PROFILES[kind];
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Network.enable');
  if (throttle) await cdp.send('Emulation.setCPUThrottlingRate', { rate: P.cpu });
  if (network) await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: P.net.latency, downloadThroughput: P.net.down, uploadThroughput: P.net.up });
  const net = { scripts: 0, scriptBytes: 0, total: 0, bytes: 0, fsListen: 0, fsWrite: 0, fsBytes: 0, addTargets: 0, actions: [] };
  const types = new Map();
  cdp.on('Network.responseReceived', e => types.set(e.requestId, { type: e.type, url: e.response.url }));
  cdp.on('Network.loadingFinished', e => { const t = types.get(e.requestId) || {}; net.total++; net.bytes += e.encodedDataLength; if (t.type === 'Script') { net.scripts++; net.scriptBytes += e.encodedDataLength; } if (/:8080\//.test(t.url || '')) { net.fsBytes += e.encodedDataLength; if (/Listen/.test(t.url)) net.fsListen++; if (/Write/.test(t.url)) net.fsWrite++; } });
  page.on('request', r => { if (/:8080\/.*Listen\/channel/.test(r.url()) && r.method() === 'POST') { const b = r.postData() || ''; net.addTargets += (b.match(/addTarget/g) || []).length; } });
  page.on('requestfinished', r => { const h = r.headers(); if (h['next-action']) { const t = r.timing(); net.actions.push({ path: new URL(r.url()).pathname, ms: Math.round(t.responseEnd - t.requestStart), total: Math.round(t.responseEnd) }); } });
  return { page, cdp, net, resetNet() { Object.assign(net, { scripts: 0, scriptBytes: 0, total: 0, bytes: 0, fsListen: 0, fsWrite: 0, fsBytes: 0, addTargets: 0, actions: [] }); } };
}
export async function metrics(cdp) { const { metrics } = await cdp.send('Performance.getMetrics'); return Object.fromEntries(metrics.map(m => [m.name, m.value])); }
export const diffMetrics = (a, b) => ({ taskMs: Math.round((b.TaskDuration - a.TaskDuration) * 1000), scriptMs: Math.round((b.ScriptDuration - a.ScriptDuration) * 1000), layoutMs: Math.round((b.LayoutDuration - a.LayoutDuration) * 1000), styleMs: Math.round((b.RecalcStyleDuration - a.RecalcStyleDuration) * 1000), layouts: b.LayoutCount - a.LayoutCount, styles: b.RecalcStyleCount - a.RecalcStyleCount, heapMB: +(b.JSHeapUsedSize / 1048576).toFixed(1) });
// in-page: wait until content ready; returns {visible, ready} in performance.now ms
export const READY_FN = ({ path, minText = 120, sel }) => new Promise(resolve => {
  const t0 = performance.now(); let visible = 0, stableSince = 0, lastLen = -1;
  const check = () => {
    const now = performance.now();
    const main = document.querySelector(sel || 'main') || document.body; if (!main) return requestAnimationFrame(check);
    const onPath = !path || location.pathname === path;
    const text = (main.innerText || '').length;
    if (onPath && text > 20 && !visible) visible = now;
    const busy = main.querySelector('.animate-pulse, [aria-busy="true"], [data-skeleton]');
    if (onPath && !busy && text >= minText) { if (text === lastLen) { if (!stableSince) stableSince = now; } else stableSince = 0; lastLen = text; if (stableSince && now - stableSince >= 100) return resolve({ visible, ready: stableSince, timedOut: false }); }
    else { stableSince = 0; lastLen = text; }
    if (now - t0 > 15000) return resolve({ visible, ready: now, timedOut: true, busy: !!busy, onPath, text });
    requestAnimationFrame(check);
  };
  check();
});
export async function frames(page, ms = 5000) { return page.evaluate(ms => new Promise(res => { const d = []; let last = performance.now(); const end = last + ms; const f = (t) => { d.push(t - last); last = t; if (t < end) requestAnimationFrame(f); else { d.sort((a, b) => a - b); res({ frames: d.length, fps: Math.round(d.length / (ms / 1000)), p50: +d[Math.floor(d.length / 2)].toFixed(1), p95: +d[Math.floor(d.length * 0.95)].toFixed(1), over33: d.filter(x => x > 33.4).length }); } }; requestAnimationFrame(f); }), ms); }
export async function login(browser, kind, uid) {
  const ctx = await newContext(browser, kind);
  const page = await ctx.newPage();
  await page.goto(BASE + '/e2e-login' + (uid ? '?uid=' + uid : ''), { timeout: 120000 });
  await page.waitForURL(u => !u.pathname.startsWith('/e2e-login'), { timeout: 120000 });
  await page.waitForTimeout(2500);
  const state = await ctx.storageState({ indexedDB: true });
  await ctx.close();
  return state;
}
