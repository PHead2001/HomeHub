import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { barcodeModules, drawFrame, fakeCameraArgs, FAKE_CAMERA_FPS, writeY4m, type FakeBarcodeFormat } from './fake-camera';
import { CAMERA_CODES } from './fake-camera-codes';

// Audit 3 EH-7: the scanner with a camera. Chromium's fake camera plays a video of real
// barcodes (tests/e2e/fake-camera.ts), so these run the real decoder (`@zxing/library`, loaded
// when the scanner opens) on real frames: the camera starts, every format the scanner decodes is
// read, a barcode held in view counts once and the same barcode shown again counts again, and a
// scanner opened a second time starts the camera again. Not covered: a real camera on the wall
// tablet or a phone (focus, glare, a curved package), which is a manual test.
//
// The video loops: each barcode for 2 s, then 1 s of blank paper.
const SHOW_S = 2;
const BLANK_S = 1;
// One fixed file, rewritten by each process that loads this spec (the same bytes every time).
const VIDEO = join(tmpdir(), 'homehub-e2e-fake-camera-barcodes.y4m');
{
  const frames: Uint8Array[] = [];
  for (const { format, text } of CAMERA_CODES) {
    const code = drawFrame(barcodeModules(format as FakeBarcodeFormat, text));
    const blank = drawFrame(null);
    for (let i = 0; i < SHOW_S * FAKE_CAMERA_FPS; i += 1) frames.push(code);
    for (let i = 0; i < BLANK_S * FAKE_CAMERA_FPS; i += 1) frames.push(blank);
  }
  writeY4m(VIDEO, frames);
}
const LOOP_MS = CAMERA_CODES.length * (SHOW_S + BLANK_S) * 1000;

test.use({ launchOptions: { args: fakeCameraArgs(VIDEO) } });

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser is enough for the camera');

/**
 * @zxing/library's UPC-E reader never returns a result (0.20 to 0.23: it drops the number
 * system and check digit it decodes), so a UPC-E is typed. The video still shows one, to
 * notice the day the library reads it.
 */
const READABLE = CAMERA_CODES.filter((entry) => entry.format !== 'UPC_E').map((entry) => entry.reads);

/** Every scan the scanner accepts, with when: its check mark is drawn afresh for each one. */
async function recordScans(page: Page) {
  await page.addInitScript(() => {
    const scans: { code: string; at: number }[] = [];
    (window as unknown as { __scans: typeof scans }).__scans = scans;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement) || node.dataset.testid !== 'scanner-scanned') continue;
          const status = document.querySelector('[data-testid="scanner-status"]')?.textContent ?? '';
          scans.push({ code: status.replace(/^Scanned /, ''), at: performance.now() });
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
}
const scansOf = (page: Page) => page.evaluate(() => (window as unknown as { __scans: { code: string; at: number }[] }).__scans);

test.describe('scanner with a camera (fake camera)', () => {
  test('the station camera starts and reads every format; a barcode held in view counts once, shown again it counts again', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    test.setTimeout(LOOP_MS * 3 + 30_000);
    const problems: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /scanner|zxing|camera/i.test(message.text())) problems.push(message.text());
    });
    page.on('pageerror', (error) => problems.push(error.message));
    await recordScans(page);
    // The real clock: repeats are judged by the time between reads.
    await page.goto('/library/scan?mode=list');
    await expect(page.getByRole('heading', { name: 'Kitchen scan station' })).toBeVisible();
    const station = page.getByTestId('scan-station');
    // Camera start-up: the aiming hint shows once the camera plays, and no camera problem.
    await expect(station.getByText('Point the camera at a barcode')).toBeVisible({ timeout: 15_000 });
    await expect(station.getByTestId('scanner-camera-error')).toHaveCount(0);

    // Every readable format, and one of them a second time (the next loop of the video).
    await expect.poll(async () => {
      const codes = (await scansOf(page)).map((scan) => scan.code);
      const all = READABLE.every((code) => codes.includes(code));
      const again = READABLE.some((code) => codes.filter((value) => value === code).length >= 2);
      return all && again;
    }, { timeout: LOOP_MS * 2 + 15_000, intervals: [1_000] }).toBe(true);

    const scans = await scansOf(page);
    // Only what the video shows, as the decoder reads it (no UPC-E, see above).
    expect(scans.every((scan) => READABLE.includes(scan.code as (typeof READABLE)[number]))).toBe(true);
    // A barcode in view for 2 s (several decoded frames) is one scan; the same barcode is next
    // shown a loop later, so two scans of it are always most of a loop apart.
    for (const code of READABLE) {
      const times = scans.filter((scan) => scan.code === code).map((scan) => scan.at);
      for (let i = 1; i < times.length; i += 1) expect(times[i] - times[i - 1], `${code} counted twice in one showing`).toBeGreaterThan(LOOP_MS - 3_000);
    }
    expect(problems).toEqual([]);
  });

  test('a scanner opened, read and opened again starts the camera each time and fills the barcode', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    test.setTimeout(LOOP_MS * 2 + 30_000);
    await page.goto('/library?add=000000000404');
    const dialog = page.getByRole('dialog', { name: 'Add New Library Item' });
    const field = dialog.getByLabel('Barcode (UPC)');
    await expect(field).toHaveValue('000000000404');
    for (const round of [1, 2]) {
      await dialog.getByRole('button', { name: 'Scan product barcode' }).click();
      const scanner = page.getByRole('dialog', { name: 'Scan Barcode' });
      await expect(scanner.getByTestId('scanner-frame')).toBeVisible();
      // A single scan closes the scanner and fills the field with what the camera read.
      await expect(scanner, `round ${round}`).toHaveCount(0, { timeout: LOOP_MS + 10_000 });
      const value = await field.inputValue();
      expect(READABLE, `round ${round}`).toContain(value);
      await expect(dialog.getByLabel('Product Name')).toBeFocused();
      await field.fill('000000000404');
    }
  });

  test('offline at the first open: "Camera did not start" with typed entry, and Retry starts the camera once back online', async ({ page, context }, testInfo) => {
    desktopOnly(testInfo);
    test.setTimeout(LOOP_MS * 2 + 30_000);
    await page.goto('/library?add=000000000404');
    const dialog = page.getByRole('dialog', { name: 'Add New Library Item' });
    const field = dialog.getByLabel('Barcode (UPC)');
    await expect(field).toHaveValue('000000000404');
    // The barcode library has never been fetched in this browser: offline, its download fails.
    await context.setOffline(true);
    await dialog.getByRole('button', { name: 'Scan product barcode' }).click();
    const scanner = page.getByRole('dialog', { name: 'Scan Barcode' });
    const problem = scanner.getByTestId('scanner-camera-error');
    await expect(problem).toContainText('Camera did not start', { timeout: 15_000 });
    await expect(problem).toContainText('type the barcode number instead');
    // Typed entry is offered (focused) and works without the library.
    const typed = scanner.getByLabel('Barcode number');
    await expect(typed).toBeFocused();
    await typed.fill('4006381333931');
    await scanner.getByRole('button', { name: 'Use barcode' }).click();
    await expect(scanner).toHaveCount(0);
    await expect(field).toHaveValue('4006381333931');

    // Still offline, opened again: the same message; back online, Retry downloads and starts the camera.
    await dialog.getByRole('button', { name: 'Scan product barcode' }).click();
    await expect(problem).toContainText('Camera did not start', { timeout: 15_000 });
    await context.setOffline(false);
    await scanner.getByRole('button', { name: 'Retry' }).click();
    await expect(problem).toHaveCount(0);
    await expect(scanner, 'the camera read a code after Retry').toHaveCount(0, { timeout: LOOP_MS + 15_000 });
    expect(READABLE).toContain(await field.inputValue());
  });
});
