import { expect, test, type TestInfo } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

// Audit section 7 in the browser: the bell is a real list reachable with Tab and has
// Mark all read (NO-14, NO-20); the center has a Household filter (NO-13) and renders a
// notification without a link as a button that marks it read (NO-11, NO-20). Audit 3: the
// center's filter chips wrap instead of being cut off at 1440 px (NO3-1), a phone opens the
// bell as a full-screen sheet (NO3-2) and a card never repeats its title as a footer tag (NO3-3).
const projectId = 'demo-homehub-e2e';
const householdId = 'the-foxy-residence-e2e';
const ownerUid = 'e2e-owner-uid';
const adminApp = getApps().find((app) => app.name === 'notifications-section7')
  || initializeApp({ projectId }, 'notifications-section7');
const notifications = getFirestore(adminApp).collection('households').doc(householdId).collection('notifications');
const MESSAGE = 'A notification for the section 7 test.';

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium');

async function seed(testInfo: TestInfo, label: string, fields: Record<string, unknown> = {}, createdAt = new Date(fixedNow.getTime() - 30 * 60 * 1000)) {
  const id = `e2e-no7-${label}-${testInfo.project.name}`;
  const title = `Section seven ${label} ${testInfo.project.name}`;
  await notifications.doc(id).set({
    householdId, category: 'general', title, message: MESSAGE,
    createdAt: Timestamp.fromDate(createdAt),
    expiresAt: Timestamp.fromDate(new Date(fixedNow.getTime() + 6 * 24 * 60 * 60 * 1000)),
    audience: ['*'], readBy: {}, dismissedBy: {}, ...fields,
  });
  return { id, title };
}

const readByOwner = async (id: string) => Boolean((await notifications.doc(id).get()).data()?.readBy?.[ownerUid]);

test.describe('notifications (audit section 7)', () => {
  test.afterAll(async () => {
    const seeded = await notifications.where('message', '==', MESSAGE).get();
    await Promise.all(seeded.docs.map((doc) => doc.ref.delete()));
  });

  test('the bell: Tab reaches each dismiss button, and Mark all read clears the badge', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    // The bell lists the newest 10. Other specs write notifications with the emulator's
    // real clock (months after fixedNow), so this one is dated after all of them.
    const { id, title } = await seed(testInfo, 'bell', { deepLink: '/chores' }, new Date(Date.now() + 24 * 60 * 60 * 1000));
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/');
    await page.getByTestId('notification-bell').click();
    const panel = page.getByTestId('notification-bell-panel');
    await expect(panel.getByRole('link', { name: new RegExp(title) })).toBeVisible();
    await panel.getByRole('link', { name: new RegExp(title) }).focus();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('button', { name: `Dismiss ${title}` })).toBeFocused();
    // Mark all read marks every unread notice in the owner's seven-day window (NO-14),
    // including seeded ones other specs expect unread (tablet-pages waits for one in the
    // center's Unread filter): put the owner's unread state back afterwards.
    const unreadBefore = (await notifications.get()).docs
      .filter((doc) => doc.id !== id && !doc.data().readBy?.[ownerUid])
      .map((doc) => doc.ref);
    try {
      await panel.getByRole('button', { name: 'Mark all read' }).click();
      await expect.poll(() => readByOwner(id)).toBe(true);
    } finally {
      await Promise.all(unreadBefore.map((ref) => ref.update({ [`readBy.${ownerUid}`]: FieldValue.delete() })));
    }
  });

  test('the center: a Household filter, and a notice without a link is a button that marks it read', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    const { id, title } = await seed(testInfo, 'linkless');
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/notifications');
    await expect(page.getByRole('heading', { name: 'Notification Center', exact: true })).toBeVisible();
    const filters = page.getByTestId('notification-filters');
    await filters.getByRole('button', { name: 'Household', exact: true }).click();
    const wrapper = page.getByTestId('notification-card').filter({ hasText: title });
    // The card's own button comes first; the dismiss button sits after it.
    const card = wrapper.getByRole('button').first();
    await expect(card).toBeVisible();
    await expect(card).not.toHaveAccessibleName(/^Dismiss/);
    await expect(wrapper.getByRole('link')).toHaveCount(0);
    await card.click();
    await expect.poll(() => readByOwner(id)).toBe(true);
  });

  test('NO3-1: at 1440 px every filter chip is shown whole', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/notifications');
    const filters = page.getByTestId('notification-filters');
    // The category chips appear once the member's permissions have loaded; Automation is
    // the last one, the chip the audit saw cut off.
    const last = filters.getByRole('button', { name: 'Automation', exact: true });
    await expect(last).toBeVisible();
    const box = (await filters.boundingBox())!;
    const chips = filters.getByRole('button');
    const count = await chips.count();
    expect(count).toBeGreaterThan(5);
    for (let index = 0; index < count; index += 1) {
      const chip = (await chips.nth(index).boundingBox())!;
      // Inside the row on both sides: nothing hidden behind a sideways scroll.
      expect(chip.x).toBeGreaterThanOrEqual(box.x - 1);
      expect(chip.x + chip.width).toBeLessThanOrEqual(box.x + box.width + 1);
    }
    expect(await filters.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(last).toBeInViewport({ ratio: 1 });
  });

  test('NO3-3: a card does not repeat its title as a footer tag', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await seed(testInfo, 'repeat', { category: 'maintenance', title: 'Vehicle inspection', sourceType: 'maintenance_vehicle_inspection' });
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/notifications');
    await page.getByTestId('notification-filters').getByRole('button', { name: 'All', exact: true }).click();
    const card = page.getByTestId('notification-card').filter({ hasText: MESSAGE }).filter({ hasText: 'Vehicle inspection' }).first();
    await expect(card).toBeVisible();
    await expect(card.getByText('Vehicle inspection', { exact: true })).toHaveCount(1);
  });

  test('NO3-2: on a 390 px phone the bell opens a full-screen sheet with its newest item in view, and Undo works inside it', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await page.setViewportSize({ width: 390, height: 844 });
    // Newer than anything other specs write, so it heads the list.
    const { title } = await seed(testInfo, 'phone-sheet', { deepLink: '/chores' }, new Date(Date.now() + 24 * 60 * 60 * 1000));
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/');
    await page.getByTestId('notification-bell').click();
    const panel = page.getByTestId('notification-bell-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('heading', { name: 'Notifications' })).toBeVisible();
    const box = (await panel.boundingBox())!;
    // As wide as anything fixed to both edges can be: the page keeps a stable scrollbar
    // gutter (globals.css), which desktop Chromium draws 15 px wide while a dialog is open;
    // phones' overlay scrollbars take no width. A fixed probe measures that span.
    const fixedWidth = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;left:0;right:0;top:0;height:1px;pointer-events:none';
      document.body.appendChild(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      return width;
    });
    expect(fixedWidth).toBeGreaterThanOrEqual(370);
    expect(box.x).toBeLessThanOrEqual(1);
    expect(box.width).toBeGreaterThanOrEqual(fixedWidth - 1);
    expect(box.height).toBeGreaterThanOrEqual(800);
    // Every group heading has its first item on screen; nothing ends at a bare heading.
    await expect(panel.getByRole('link', { name: new RegExp(title) })).toBeInViewport();
    await expect(panel.getByRole('link', { name: 'See notification center' })).toBeInViewport({ ratio: 1 });
    // The modal sheet makes the Undo toast behind it unreachable, so the sheet offers the
    // dismissal's Undo itself, announced as a status, and it restores the notice.
    await panel.getByRole('button', { name: `Dismiss ${title}` }).click();
    await expect(panel.getByRole('link', { name: new RegExp(title) })).toHaveCount(0);
    await expect(panel.getByRole('status').filter({ hasText: 'Notification dismissed' })).toBeVisible();
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(panel.getByTestId('bell-sheet-undo')).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('link', { name: new RegExp(title) })).toBeVisible();
    // Following a link closes the sheet.
    await panel.getByRole('link', { name: 'See notification center' }).click();
    await expect(page).toHaveURL(/\/notifications$/);
    await expect(panel).toBeHidden();
  });
});
