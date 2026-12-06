import { expect, test, type Page } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { authenticatedRoutes } from './routes';

// Audit 3 AU3-2 (with AU3-1, HO3-1 to HO3-3): no page is ever wider than a 390 px phone, even with
// very long household names, member names, emails, product names, notes and addresses. A page
// that grows past the screen lets the browser zoom out and shifts everything sideways. Wide
// content (a table) may scroll sideways inside its own box; nothing else may pass the right edge.
const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? 'demo-homehub-e2e';
const adminApp = getApps().find((app) => app.name === 'overflow-e2e') || initializeApp({ projectId }, 'overflow-e2e');
const db = getFirestore(adminApp);
const HOUSE = 'the-foxy-residence-e2e';
const house = db.collection('households').doc(HOUSE);
const OWNER = 'e2e-owner-uid';

// Unbroken runs longer than a phone is wide, as people really paste them.
const WORD = 'Supercalifragilisticexpialidocious';
const LONG = {
  household: `The ${WORD}${WORD} Residence E2E`,
  member: `Alexandria${WORD}`,
  email: `alexandria.${WORD.toLowerCase()}.${WORD.toLowerCase()}@example.test`,
  product: `Organic${WORD}GranolaWithExtraLongDescription`,
  url: 'https://abcdefghijklmnopqrstuvwxyz0123456789abcdefgh.ui.nabu.casa',
};

let original: { household?: string; member?: string; contact?: string } = {};

test.describe('no page is wider than a phone (AU3-2)', () => {
  test.skip(({ isMobile }) => !isMobile, 'Phones only');

  test.beforeAll(async () => {
    const [h, m, c] = await Promise.all([
      house.get(),
      house.collection('members').doc(OWNER).get(),
      house.collection('members').doc(OWNER).collection('private').doc('contact').get(),
    ]);
    original = { household: h.get('name'), member: m.get('displayName'), contact: c.get('email') };
    const now = Timestamp.fromDate(new Date('2026-08-01T12:00:00.000Z'));
    await Promise.all([
      house.update({ name: LONG.household, homeAssistant: { connected: true } }),
      house.collection('members').doc(OWNER).update({ displayName: LONG.member }),
      house.collection('members').doc(OWNER).collection('private').doc('contact').set({ email: LONG.email }, { merge: true }),
      house.collection('home-automation').doc('credentials').set({ url: LONG.url, accessTokenEnc: 'unreadable-on-purpose', updatedAt: now.toDate().toISOString() }),
      house.collection('shopping-lists').doc('weekly-groceries').collection('items').doc('overflow-long').set({ name: LONG.product, quantity: 1, category: 'Pantry', status: 'needed', createdAt: now }),
      house.collection('barcode-library').doc('000000000017').set({ name: LONG.product, brand: WORD, createdAt: now }),
      house.collection('pets').doc('overflow-long').set({ name: `Sir${WORD}`, type: 'Dog', foodSchedule: `${WORD}${WORD} twice daily` }),
      house.collection('home-assets').doc('overflow-long').set({ name: `${WORD}DehumidifierPro`, category: 'Appliance', location: WORD, createdAt: now }),
    ]);
  });

  test.afterAll(async () => {
    await Promise.all([
      house.update({ name: original.household ?? 'The Foxy Residence E2E', homeAssistant: FieldValue.delete() }),
      house.collection('members').doc(OWNER).update({ displayName: original.member ?? 'Alex E2E' }),
      house.collection('members').doc(OWNER).collection('private').doc('contact')
        .set({ email: original.contact ?? FieldValue.delete() }, { merge: true }),
      house.collection('home-automation').doc('credentials').delete(),
      house.collection('shopping-lists').doc('weekly-groceries').collection('items').doc('overflow-long').delete(),
      house.collection('barcode-library').doc('000000000017').delete(),
      house.collection('pets').doc('overflow-long').delete(),
      house.collection('home-assets').doc('overflow-long').delete(),
    ]);
  });

  /** The page's width, and every visible element whose right edge passes the screen outside a scroll box of its own. */
  const overflow = (page: Page) => page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const contained = (element: Element) => {
      for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
        const style = getComputedStyle(node);
        // A box that scrolls or clips sideways holds its content, as long as the box itself fits.
        if (style.overflowX !== 'visible' && style.overflowX !== 'clip' && node.getBoundingClientRect().right <= width + 1) return true;
      }
      return false;
    };
    // Fixed bars (the bottom navigation, sheets) span the layout viewport, so they only follow
    // the widest element; the elements that make the page wide are the ones reported.
    const fixedWithin = (element: Element) => {
      for (let node: Element | null = element; node && node !== document.body; node = node.parentElement) {
        if (getComputedStyle(node).position === 'fixed') return true;
      }
      return false;
    };
    const offenders: string[] = [];
    const depthOf = (element: Element) => { let depth = 0; for (let node: Element | null = element; node; node = node.parentElement) depth += 1; return depth; };
    for (const element of document.body.querySelectorAll('*')) {
      const rect = element.getBoundingClientRect();
      if (rect.right <= width + 1) continue;
      const style = getComputedStyle(element);
      if (style.visibility === 'hidden' || element.closest('[data-overflow-fixed], nav, [role="dialog"]') || fixedWithin(element)) continue;
      if (contained(element)) continue;
      const text = (element.textContent ?? '').trim().slice(0, 40);
      offenders.push(`${String(depthOf(element)).padStart(3, '0')} ${element.tagName.toLowerCase()}${element.className && typeof element.className === 'string' ? '.' + element.className.split(' ').slice(0, 3).join('.') : ''} right=${Math.round(rect.right)} "${text}"`);
    }
    // Text that runs past its box (an unbroken address or name) is not an element of its own.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || !node.textContent?.trim() || parent.closest('nav, [role="dialog"]') || fixedWithin(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 || rect.right <= width + 1) continue;
      if (getComputedStyle(parent).visibility === 'hidden') continue;
      if (contained(node as unknown as Element) || (getComputedStyle(parent).overflowX !== 'visible' && getComputedStyle(parent).overflowX !== 'clip')) continue;
      offenders.push(`${String(depthOf(parent) + 1).padStart(3, '0')} text in ${parent.tagName.toLowerCase()} right=${Math.round(rect.right)} "${node.textContent.trim().slice(0, 40)}"`);
    }
    return { scrollWidth: document.documentElement.scrollWidth, width, offenders: offenders.sort().slice(0, 12) };
  });

  const routes = [
    ...authenticatedRoutes.map(({ path, content }) => ({ path, content: path === '/household' ? LONG.household : path === '/automation' ? 'Devices' : path === '/notifications' ? 'Notification Center' : content })),
    { path: '/household?tab=members', content: LONG.email },
    { path: '/household?tab=roles', content: 'Permission' },
  ];
  for (const { path, content } of routes) {
    test(`${path} fits a 390 px phone`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(path);
      // The page's own data (the long names among it) has arrived.
      await expect(page.getByText(content, { exact: false }).first()).toBeVisible({ timeout: 20_000 });
      await page.waitForTimeout(800);
      const result = await overflow(page);
      expect(result.offenders, `${path}: elements past the right edge`).toEqual([]);
      expect(result.scrollWidth, `${path}: page width`).toBeLessThanOrEqual(result.width);
    });
  }

  test('Roles on a phone: one person, a switch per permission, nothing saved until Save (HO3-1 to HO3-3)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const members = house.collection('members');
    const before = (await members.get()).docs.map((d) => JSON.stringify([d.id, d.get('permissions') ?? null]));
    await page.goto('/household?tab=roles');
    await expect(page.getByRole('radio', { name: 'Member' })).toBeVisible();

    // The Show list open does not widen or shift the page (HO3-2).
    await page.getByLabel('Show').click();
    await expect(page.getByRole('listbox')).toBeVisible();
    const open = await overflow(page);
    expect(open.scrollWidth).toBeLessThanOrEqual(open.width);
    await page.getByRole('option', { name: 'Sam Member (Member)' }).click();
    await expect(page.getByRole('listbox')).toHaveCount(0);

    // A switch per permission at the right edge, inside the screen, with the default under it (HO3-3).
    const toggle = page.getByRole('switch', { name: 'Delete shopping for Sam Member' });
    await expect(toggle).toBeVisible();
    const box = (await toggle.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.x + box.width).toBeGreaterThan(390 - 60);
    const row = page.locator('[data-permission-row="shopping.delete"]');
    await expect(row).toContainText('Default: off');
    // Locked rows say why.
    await expect(page.locator('[data-permission-row="household.delete"]')).toContainText('Only the owner can do this');

    // A tap changes the draft only: marked, counted, and the save bar stays in view.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(row).toHaveAttribute('data-unsaved', 'true');
    await expect(page.getByText('1 unsaved change.')).toBeVisible();
    // Save takes a tap at its centre: not under the tab bar or the quick-add button.
    const save = page.getByRole('button', { name: 'Save permissions' });
    await expect(save).toBeInViewport();
    expect(await save.evaluate((button) => {
      const r = button.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit !== null && button.contains(hit);
    })).toBe(true);
    await page.waitForTimeout(500);
    expect((await members.get()).docs.map((d) => JSON.stringify([d.id, d.get('permissions') ?? null]))).toEqual(before);
    const after = await overflow(page);
    expect(after.offenders).toEqual([]);
    expect(after.scrollWidth).toBeLessThanOrEqual(after.width);

    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(row).not.toHaveAttribute('data-unsaved', 'true');
  });

  test('the connected Automation page shows a long Home Assistant address without widening the page (AU3-1)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/automation');
    await expect(page.getByText(LONG.url.replace('https://', ''), { exact: false })).toBeVisible();
    const result = await overflow(page);
    expect(result.offenders).toEqual([]);
    expect(result.scrollWidth).toBeLessThanOrEqual(result.width);
  });
});
