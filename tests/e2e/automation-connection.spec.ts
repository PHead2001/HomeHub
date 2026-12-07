import { expect, test } from '@playwright/test';
import { fixedNow } from './test-helpers';

// AU3-3: the connect form explains a local or http address as it is typed, before Test and
// connect. Advice only: the server repeats its own checks on Test and connect.

test.describe('Home Assistant connection', () => {
  test('the connect form names a local or http address as it is typed (AU3-3)', async ({ page }) => {
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/automation');
    const address = page.getByPlaceholder('https://your-home.ui.nabu.casa');
    await expect(address).toBeVisible();

    await address.fill('http://192.168.1.10:8123');
    await expect(page.getByText(/This is a local address: it only works inside your home network/)).toBeVisible();
    await expect(page.getByText(/needs the address that works away from home/)).toBeVisible();
    // Nothing was sent: no failed test, and the token field is not blamed.
    await expect(page.getByText('Could not connect')).toHaveCount(0);
    await expect(page.getByText('Paste the full long-lived access token.')).toHaveCount(0);

    await address.fill('http://ha.example.com');
    await expect(page.getByText(/Use the https:\/\/ address/)).toBeVisible();
    await expect(page.getByText(/This is a local address/)).toHaveCount(0);

    await address.fill('ftp://ha.example.com');
    await expect(page.getByText('Home Assistant addresses start with https://')).toBeVisible();

    await address.fill('https://abc.ui.nabu.casa');
    await expect(page.getByText('Home Assistant addresses start with https://')).toHaveCount(0);
    await expect(page.getByText(/Use the https:\/\/ address/)).toHaveCount(0);
  });

});
