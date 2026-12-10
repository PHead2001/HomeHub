import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type TestInfo } from '@playwright/test';
import { qrModules } from '../../src/lib/qr-code';
import { drawFrame, drawQrFrame, fakeCameraArgs, FAKE_CAMERA_FPS, writeY4m } from './fake-camera';

// Audit 3 EH-7: the wall tablet setup screen's QR scanner with a camera. It shares the barcode
// scanner's decoder hook (`useZxing`, every format, `@zxing/library` loaded when Scan opens).
// Chromium's fake camera shows a setup link's QR (tests/e2e/fake-camera.ts); the code in it was
// never made, so redemption answers "not found": the QR was read from the camera and its code
// sent. Signed out, as the setup screen is. A real tablet camera is a manual test.
const CODE = 'ZZZZ-ZZZZ-ZZ';
const SETUP_LINK = `http://127.0.0.1:9002/setup#code=${CODE}`;
const VIDEO = join(tmpdir(), `homehub-e2e-fake-camera-qr-${process.pid}.y4m`);
{
  const qr = drawQrFrame(qrModules(SETUP_LINK));
  const blank = drawFrame(null);
  writeY4m(VIDEO, [...Array(2 * FAKE_CAMERA_FPS).fill(qr), ...Array(FAKE_CAMERA_FPS).fill(blank)]);
}

test.use({ launchOptions: { args: fakeCameraArgs(VIDEO) }, storageState: { cookies: [], origins: [] } });

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser is enough for the camera');

test('the setup screen reads a setup QR code from the camera and tries its code', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  await page.goto('/setup');
  await page.getByRole('button', { name: 'Scan the QR code' }).click();
  await expect(page.getByLabel('Camera view for the setup QR code')).toBeVisible();
  // The code from the QR is in the field and was sent: nobody made it.
  await expect(page.getByText("That code wasn't found. Check it and try again.")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByLabel('Camera view for the setup QR code')).toHaveCount(0);
  await expect(page.getByLabel('Tablet code')).toHaveValue(CODE);
  expect(problems).toEqual([]);
});
