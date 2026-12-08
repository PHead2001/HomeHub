import { expect, test } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

const projectId = 'demo-homehub-e2e';
const householdId = 'the-foxy-residence-e2e';
const adminApp = getApps().find((app) => app.name === 'pwa-share-e2e')
  || initializeApp({ projectId }, 'pwa-share-e2e');
const groceryItems = getFirestore(adminApp)
  .collection('households').doc(householdId)
  .collection('shopping-lists').doc('weekly-groceries')
  .collection('items');

async function deleteItemsNamed(name: string) {
  const snapshot = await groceryItems.where('name', '==', name).get();
  await Promise.all(snapshot.docs.map((document) => document.ref.delete()));
}

const sharePath = (title: string, url: string) =>
  `/share?${new URLSearchParams({ title, text: `${title} ${url}`, url }).toString()}`;

test.describe('installable app manifest', () => {
  test('manifest declares icons, shortcuts and the share target', async ({ request }) => {
    const response = await request.get('/manifest.webmanifest');
    expect(response.ok()).toBe(true);
    const manifest = await response.json();

    expect(manifest).toMatchObject({
      name: 'HomeHub',
      short_name: 'HomeHub',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      share_target: {
        action: '/share',
        method: 'GET',
        params: { title: 'title', text: 'text', url: 'url' },
      },
    });
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);

    const icons = manifest.icons as { src: string; sizes: string; purpose?: string }[];
    expect(icons).toEqual(expect.arrayContaining([
      expect.objectContaining({ src: '/icons/icon-192.png', sizes: '192x192' }),
      expect.objectContaining({ src: '/icons/icon-512.png', sizes: '512x512' }),
      expect.objectContaining({ src: '/icons/maskable-512.png', sizes: '512x512', purpose: 'maskable' }),
    ]));
    for (const icon of icons) {
      const iconResponse = await request.get(icon.src);
      expect(iconResponse.ok(), `${icon.src} should be served`).toBe(true);
    }

    const shortcuts = manifest.shortcuts as { name: string; url: string }[];
    expect(shortcuts.map(({ name, url }) => ({ name, url }))).toEqual([
      { name: 'Add to shopping', url: '/shopping?quickAdd=1' },
      { name: 'Log feeding', url: '/pets?feed=1' },
      { name: 'My chores', url: '/chores' },
    ]);
    // SL-19: each shortcut has its own icon, and the manifest colour matches the page's theme-color.
    const shortcutIcons = (manifest.shortcuts as { icons: { src: string }[] }[]).map((shortcut) => shortcut.icons[0].src);
    expect(new Set(shortcutIcons).size).toBe(3);
    for (const src of shortcutIcons) expect((await request.get(src)).ok(), `${src} should be served`).toBe(true);
    const page = await (await request.get('/offline')).text();
    const metaColor = /<meta name="theme-color" content="(#[0-9a-f]{6})"/i.exec(page)?.[1];
    expect(metaColor?.toLowerCase()).toBe(String(manifest.theme_color).toLowerCase());
  });
});

test.describe('share target signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('asks the visitor to sign in and offers no save action', async ({ page }) => {
    await page.goto(sharePath('E2E shared signed-out item', 'https://example.com/signed-out'));
    await expect(page.getByRole('heading', { name: 'Add to a shopping list', exact: true })).toBeVisible();
    await expect(page.getByText('Sign in to save this', { exact: true })).toBeVisible();
    await expect(page.getByText('E2E shared signed-out item', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add to list' })).toHaveCount(0);
  });
});

test.describe('share target signed in', () => {
  test('writes nothing until the member picks a list and confirms', async ({ page }, testInfo) => {
    const itemName = `E2E shared oat milk ${testInfo.project.name}`;
    const sourceUrl = 'https://example.com/oat-milk';
    await deleteItemsNamed(itemName);

    try {
      await page.clock.setFixedTime(fixedNow);
      await page.goto(sharePath(itemName, sourceUrl));
      await expect(page.getByRole('heading', { name: 'Add to a shopping list', exact: true })).toBeVisible();
      await expect(page.getByText('Nothing is saved until you tap Add to list.')).toBeVisible();
      await expect(page.getByLabel('Item name')).toHaveValue(itemName);

      const confirm = page.getByRole('button', { name: 'Add to list' });
      await expect(confirm).toBeDisabled();
      expect((await groceryItems.where('name', '==', itemName).get()).size).toBe(0);

      await page.getByRole('radio', { name: /Weekly Groceries/ }).click();
      await expect(confirm).toBeEnabled();
      expect((await groceryItems.where('name', '==', itemName).get()).size).toBe(0);

      await confirm.click();
      await expect(page.getByText('Added to your list', { exact: true })).toBeVisible();

      const saved = await groceryItems.where('name', '==', itemName).get();
      expect(saved.size).toBe(1);
      expect(saved.docs[0].data()).toMatchObject({ status: 'needed', quantity: 1, sourceUrl });
    } finally {
      await deleteItemsNamed(itemName);
    }
  });
});

test.describe('offline shopping', () => {
  test('an item ticked offline shows as bought at once and syncs when the connection returns', async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser is enough for the sync contract');
    const apples = groceryItems.doc('apples');
    await apples.update({ status: 'needed' });
    try {
      await page.clock.setFixedTime(fixedNow);
      await page.goto('/shopping');
      await page.getByRole('button', { name: 'Open List: Weekly Groceries' }).click();
      const needed = page.locator('#item-needed-apples');
      await expect(needed).toBeVisible();

      await context.setOffline(true);
      await needed.click();
      // Shown as bought at once, before any server confirmation (Purchased is collapsed by default).
      await expect(needed).toHaveCount(0);
      await expect(page.getByText(/^Purchased \(2\)/)).toBeVisible();
      expect((await apples.get()).data()?.status, 'nothing reached the server while offline').toBe('needed');

      await context.setOffline(false);
      await expect.poll(async () => (await apples.get()).data()?.status, { timeout: 20_000 }).toBe('purchased');
    } finally {
      await context.setOffline(false);
      await apples.update({ status: 'needed' });
    }
  });

  // EH-23: a phone's tick is the server's `shopping.tick`, queued on the device until it can be
  // sent. Taking back a tick that never left the device sends nothing; a queued tick whose item
  // was removed meanwhile changes nothing on the server and says so.
  test('ticks queued offline: one taken back is never sent, one whose item was removed leaves the confirmed state and says so', async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser is enough for the sync contract');
    const itemId = 'e2e-offline-reject';
    const item = groceryItems.doc(itemId);
    await item.set({ name: 'E2E offline reject', quantity: 1, category: 'Produce', status: 'needed', createdAt: new Date('2026-07-31T15:00:00.000Z') });
    try {
      await page.clock.setFixedTime(fixedNow);
      await page.goto('/shopping');
      await page.getByRole('button', { name: 'Open List: Weekly Groceries' }).click();
      const needed = page.locator(`#item-needed-${itemId}`);
      const purchased = page.locator(`#item-purchased-${itemId}`);
      await expect(needed).toBeVisible();

      // Offline: tick, then untick. The untick takes back the tick still on this device.
      await context.setOffline(true);
      await needed.click();
      await expect(needed).toHaveCount(0);
      await page.getByText(/^Purchased \(\d+\)/).click();
      await expect(page.getByTestId(`shopping-item-${itemId}`).getByTestId('item-pending-sync')).toBeVisible();
      await purchased.click();
      await expect(needed).toBeVisible();

      // Ticked again, then the item is removed on the server meanwhile: the queued tick finds it gone.
      await needed.click();
      await expect(needed).toHaveCount(0);
      await item.delete();
      await context.setOffline(false);

      // The screen settles on the confirmed state (no item), not on the tick's guess.
      await expect(page.getByText('Your tick of E2E offline reject was not applied: it was removed from the list before it synced.').first()).toBeVisible({ timeout: 30_000 });
      await expect(needed).toHaveCount(0, { timeout: 20_000 });
      await expect(purchased).toHaveCount(0);
      expect((await item.get()).exists, 'nothing re-created it').toBe(false);
    } finally {
      await context.setOffline(false);
      await item.delete();
    }
  });
});
