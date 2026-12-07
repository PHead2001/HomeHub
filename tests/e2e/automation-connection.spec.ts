import { expect, test } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

// AU3-3: the connect form explains a local or http address as it is typed, before Test and
// connect. AU3-10: the connected Automation page says when the server last checked the
// sensors on its own schedule, and tells "no result yet" and "failing" apart from "checked".
const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? 'demo-homehub-e2e';
const adminApp = getApps().find((app) => app.name === 'automation-connection-e2e') || initializeApp({ projectId }, 'automation-connection-e2e');
const house = getFirestore(adminApp).collection('households').doc('the-foxy-residence-e2e');
const automation = house.collection('home-automation');
const minutesBefore = (minutes: number) => new Date(fixedNow.getTime() - minutes * 60_000).toISOString();

test.describe.serial('Home Assistant connection', () => {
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

  test.describe('connected', () => {
    test.beforeAll(async () => {
      await Promise.all([
        house.update({ homeAssistant: { connected: true } }),
        // Unreadable on purpose: the page loads its header without reaching Home Assistant.
        automation.doc('credentials').set({ url: 'https://abc.ui.nabu.casa', accessTokenEnc: 'unreadable-on-purpose', updatedAt: fixedNow.toISOString() }),
      ]);
    });

    test.afterAll(async () => {
      await Promise.all([
        house.update({ homeAssistant: FieldValue.delete() }),
        automation.doc('credentials').delete(),
        automation.doc('alert-check').delete(),
      ]);
    });

    test('the page says when the server last checked the sensors, and when it could not (AU3-10)', async ({ page }) => {
      await page.clock.setFixedTime(fixedNow);
      const line = page.getByTestId('ha-alert-check');

      await automation.doc('alert-check').delete();
      await page.goto('/automation');
      await expect(line).toHaveText(/no background check has finished yet/);
      await expect(line).toHaveAttribute('data-tone', 'pending');

      await automation.doc('alert-check').set({ lastAttemptAt: minutesBefore(3), lastSuccessAt: minutesBefore(3), lastFailure: null, entityCount: 12 });
      await page.reload();
      await expect(line).toHaveText('Sensor alerts: checked 3 min ago in the background, every 5 minutes, even with no screen open.');
      await expect(line).toHaveAttribute('data-tone', 'ok');

      await automation.doc('alert-check').set({ lastAttemptAt: minutesBefore(1), lastFailure: 'Home Assistant did not answer.' }, { merge: true });
      await page.reload();
      await expect(line).toHaveText(/the last background check failed: Home Assistant did not answer\. Last successful check 3 min ago\./);
      await expect(line).toHaveAttribute('data-tone', 'warning');
    });
  });
});
