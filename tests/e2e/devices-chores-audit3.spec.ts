import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { FieldValue } from 'firebase-admin/firestore';
import {
  KID,
  TABLET_VIEWPORTS,
  createDeviceCode,
  householdRef,
  openTabletContext,
  pairWithCode,
  prepareHousehold,
  promptReady,
  removeEveryTablet,
  restoreHousehold,
  setOwnerPin,
} from './devices-helpers';

// Audit 3 chores on a wall tablet in the Kitchen, against the emulators (docs/modules/devices/README.md,
// "Tablet shell"; docs/modules/chores/README.md): CH3-6 this room first, "Elsewhere in the house"
// collapsed with overdue chores still shown, and a Tomorrow count; CH3-1 and CH3-8 a row's step
// progress and its sheet (notes, big tick boxes with Undo, the last step completing the chore
// through chores.complete, who did it last); photo proof is never bypassed; CH3-5 the "This week"
// strip and the "+N for <name>" moment; at 1263x722 nothing scrolls sideways and Done is reachable.

const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'tablet journeys run once, in their own tablet-sized browser');
const OWNER_UID = 'e2e-owner-uid';
const STEPS = ['Wipe the counters', 'Load the dishwasher', 'Sweep the floor'];

test.describe.configure({ mode: 'serial' });

let tablet: { context: BrowserContext; page: Page } | null = null;
const tabletPage = () => tablet!.page;
const chore = (id: string) => householdRef.collection('chores').doc(id);
const template = (id: string) => householdRef.collection('chore-templates').doc(id);
const seeded: string[] = [];
const seededTemplates: string[] = [];

/** Noon of a household day (America/Chicago) as an ISO instant, `offset` days from today. */
const householdNoonIso = (offset = 0) => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const day = new Date(`${today}T18:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString();
};

const seedChore = async (id: string, fields: Record<string, unknown> = {}) => {
  seeded.push(id);
  await chore(id).set({
    task: `Audit chore ${id}`, dueDate: householdNoonIso(), isCompleted: false, subTasks: [], completedSubTasks: [], roomIds: [],
    assignedToUid: '', assignedToDisplayName: 'Unassigned', ...fields,
  });
};

const openChores = async (page: Page) => {
  await page.getByTestId('tablet-rail-chores').click();
  await expect(page.getByTestId('tablet-view-chores')).toBeVisible();
  await expect(page.getByTestId('tablet-chores-here')).toBeVisible({ timeout: 20_000 });
};

/** Chooses a person when the tablet asks who is here (it does not while one is remembered). */
const pickIfAsked = async (page: Page, uid: string) => {
  const who = page.getByTestId('who-is-here');
  if (await who.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await promptReady(page, 'who-is-here');
    await page.getByTestId(`who-person-${uid}`).click();
  }
};

/** Forgets the remembered person, so the next action asks again. */
const forget = async (page: Page) => {
  await page.getByTestId('tablet-done').click({ timeout: 2_000 }).catch(() => undefined);
};

test.beforeAll(async () => {
  await prepareHousehold();
  await householdRef.update({ devicePolicy: { pointsPin: 'off' } });
});

test.afterAll(async () => {
  await tablet?.context.close();
  await removeEveryTablet();
  await Promise.all(seeded.map((id) => chore(id).delete().catch(() => undefined)));
  await Promise.all(seededTemplates.map((id) => template(id).delete().catch(() => undefined)));
  await householdRef.update({ devicePolicy: FieldValue.delete() }).catch(() => undefined);
  await restoreHousehold();
});

test('setup: the owner pairs a Kitchen tablet at 1263x818', async ({ page, browser }, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await setOwnerPin(page);
  const code = await createDeviceCode(page, 'Kitchen chores tablet', 'Kitchen');
  tablet = await openTabletContext(browser, TABLET_VIEWPORTS[0]);
  await pairWithCode(tabletPage(), code);
});

test('CH3-6: this room first, Elsewhere collapsed with overdue chores shown, then Tomorrow', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedChore('a3-here', { task: 'Audit kitchen chore', roomIds: ['kitchen'] });
  await seedChore('a3-away', { task: 'Audit living room chore', roomIds: ['living-room'] });
  await seedChore('a3-late', { task: 'Audit overdue garage chore', roomIds: ['garage'], dueDate: householdNoonIso(-2) });
  await seedChore('a3-tomorrow', { task: 'Audit chore for tomorrow', roomIds: ['kitchen'], dueDate: householdNoonIso(1) });
  const page = tabletPage();
  await openChores(page);
  const here = page.getByTestId('tablet-chores-here');
  await expect(here).toContainText(/This room · \d+ remaining/);
  await expect(here).toContainText('Kitchen');
  await expect(here.getByTestId('tablet-chore-a3-here')).toBeVisible({ timeout: 15_000 });
  const elsewhere = page.getByTestId('tablet-chores-elsewhere');
  const toggle = page.getByTestId('tablet-chores-elsewhere-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('Elsewhere in the house');
  // Collapsed: the overdue garage chore is still shown; the living room one is not.
  await expect(elsewhere.getByTestId('tablet-chore-a3-late')).toBeVisible();
  await expect(page.getByTestId('tablet-chore-a3-away')).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(elsewhere.getByTestId('tablet-chore-a3-away')).toBeVisible();
  // Tomorrow is a count, not a list.
  await expect(page.getByTestId('tablet-chores-tomorrow')).toContainText(/Tomorrow · \d+ chores?/);
  await expect(page.getByTestId('tablet-chore-a3-tomorrow')).toHaveCount(0);
  // The section lands below the room: "This room" comes before "Elsewhere".
  const [hereBox, elsewhereBox] = await Promise.all([here.boundingBox(), elsewhere.boundingBox()]);
  expect(hereBox!.y).toBeLessThan(elsewhereBox!.y);
});

test('CH3-5: the This week strip shows today\'s progress and each member\'s points', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const page = tabletPage();
  await openChores(page);
  const strip = page.getByTestId('tablet-week-strip');
  await expect(strip).toBeVisible();
  await expect(page.getByTestId('tablet-week-progress')).toContainText(/\d+ of \d+ done today/);
  await expect(page.getByTestId(`tablet-week-member-${OWNER_UID}`)).toBeVisible();
  await expect(page.getByTestId(`tablet-week-points-${OWNER_UID}`)).toContainText(/\d+ (pts|stickers?)/);
  // Read-only: nothing in it is a button.
  await expect(strip.getByRole('button')).toHaveCount(0);
});

test('CH3-1 and CH3-8: the sheet shows notes, steps tick with Undo, the last step completes it, and who did it last', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  seededTemplates.push('a3-tpl-steps');
  await template('a3-tpl-steps').set({ task: 'Audit kitchen reset', subTasks: STEPS });
  // Done yesterday by the owner: the sheet says who did it last and when.
  await seedChore('a3-steps-before', {
    task: 'Audit kitchen reset', templateId: 'a3-tpl-steps', roomIds: ['kitchen'], dueDate: householdNoonIso(-1),
    isCompleted: true, completedAt: householdNoonIso(-1), completedByUid: OWNER_UID, completedByName: 'Alex E2E', subTasks: STEPS, completedSubTasks: STEPS,
  });
  await seedChore('a3-steps', { task: 'Audit kitchen reset', templateId: 'a3-tpl-steps', roomIds: ['kitchen'], subTasks: STEPS, notes: 'Use the blue cloth.' });
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await expect(page.getByTestId('tablet-chore-steps-a3-steps')).toHaveText('0/3 steps', { timeout: 15_000 });
  await page.getByTestId('tablet-chore-open-a3-steps').click();
  const sheet = page.getByTestId('tablet-chore-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('tablet-chore-notes')).toHaveText('Use the blue cloth.');
  await expect(sheet.getByTestId('tablet-chore-last-done')).toContainText(/Last done: Alex.* · yesterday/);
  await expect(sheet.getByTestId('tablet-chore-sheet-progress')).toHaveText('0/3 steps');

  // One step at face level, then Undo.
  await sheet.getByTestId('tablet-chore-step-0').click();
  await pickIfAsked(page, KID.uid);
  await expect.poll(async () => (await chore('a3-steps').get()).get('completedSubTasks'), { timeout: 15_000 }).toEqual([STEPS[0]]);
  await expect(sheet.getByTestId('tablet-chore-step-0')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('tablet-undo').first().click();
  await expect.poll(async () => (await chore('a3-steps').get()).get('completedSubTasks'), { timeout: 15_000 }).toEqual([]);
  await expect(sheet.getByTestId('tablet-chore-step-0')).toHaveAttribute('aria-checked', 'false');

  // A step ticked on a phone (another device) shows here.
  await chore('a3-steps').update({ completedSubTasks: FieldValue.arrayUnion(STEPS[1]) });
  await expect(sheet.getByTestId('tablet-chore-step-1')).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
  await expect(sheet.getByTestId('tablet-chore-sheet-progress')).toHaveText('1/3 steps');

  await sheet.getByTestId('tablet-chore-step-0').click();
  await pickIfAsked(page, KID.uid);
  await expect.poll(async () => ((await chore('a3-steps').get()).get('completedSubTasks') as string[]).length, { timeout: 15_000 }).toBe(2);
  // The last open step completes the chore (chores.complete: points once, credited to the kid).
  await sheet.getByTestId('tablet-chore-step-2').click();
  await pickIfAsked(page, KID.uid);
  await expect.poll(async () => (await chore('a3-steps').get()).get('isCompleted'), { timeout: 15_000 }).toBe(true);
  const stored = (await chore('a3-steps').get()).data()!;
  expect(stored.completedByUid).toBe(KID.uid);
  expect([...stored.completedSubTasks].sort()).toEqual([...STEPS].sort());
  expect(stored.deviceAttribution?.level).toBe('face');
  // The sheet closes and the moment names the kid.
  await expect(sheet).toBeHidden({ timeout: 15_000 });
  // What it earned the kid (stickers for a child account, else points), never the plain fallback.
  await expect(page.getByTestId('tablet-chore-reward')).toContainText(new RegExp(`(A sticker|\\+\\d+) for ${KID.name.split(' ')[0]}`));
  await expect(page.getByTestId('tablet-chore-a3-steps')).toHaveCount(0);
});

test('a step ticked here and then unticked on a phone shows unticked, and the next tap ticks it again (Codex 4844315017)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedChore('a3-sync', { task: 'Audit synced steps', roomIds: ['kitchen'], subTasks: ['One', 'Two', 'Three'] });
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await page.getByTestId('tablet-chore-open-a3-sync').click();
  const sheet = page.getByTestId('tablet-chore-sheet');
  const box = sheet.getByTestId('tablet-chore-step-0');
  await box.click();
  await pickIfAsked(page, KID.uid);
  await expect.poll(async () => (await chore('a3-sync').get()).get('completedSubTasks'), { timeout: 15_000 }).toEqual(['One']);
  await expect(box).toHaveAttribute('aria-checked', 'true');
  // A phone unticks it: the tablet follows the live chore.
  await chore('a3-sync').update({ completedSubTasks: FieldValue.arrayRemove('One') });
  await expect(box).toHaveAttribute('aria-checked', 'false', { timeout: 15_000 });
  await expect(sheet.getByTestId('tablet-chore-sheet-progress')).toHaveText('0/3 steps');
  // The next tap ticks it (not an untick from a stale state).
  await box.click();
  await pickIfAsked(page, KID.uid);
  await expect.poll(async () => (await chore('a3-sync').get()).get('completedSubTasks'), { timeout: 15_000 }).toEqual(['One']);
  await sheet.getByTestId('tablet-chore-sheet-close').click();
});

test('offline: ticking every step queues the completion, which syncs once with the credit (Codex 4844315037)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await seedChore('a3-offline', { task: 'Audit offline steps', roomIds: ['kitchen'], subTasks: ['One', 'Two'] });
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await page.getByTestId('tablet-chore-open-a3-offline').click();
  const sheet = page.getByTestId('tablet-chore-sheet');
  await expect(sheet).toBeVisible();
  await tablet!.context.setOffline(true);
  try {
    await sheet.getByTestId('tablet-chore-step-0').click();
    await pickIfAsked(page, KID.uid);
    await expect(sheet.getByTestId('tablet-chore-step-0')).toHaveAttribute('aria-checked', 'true');
    await expect(sheet.getByTestId('tablet-chore-step-0')).toBeEnabled();
    // The second open step is the last one as shown: it is queued as the completion.
    await sheet.getByTestId('tablet-chore-step-1').click();
    await pickIfAsked(page, KID.uid);
    await expect(sheet.getByTestId('tablet-chore-step-1')).toHaveAttribute('aria-checked', 'true');
    expect((await chore('a3-offline').get()).get('isCompleted')).toBe(false);
  } finally {
    await tablet!.context.setOffline(false);
  }
  await expect.poll(async () => (await chore('a3-offline').get()).get('isCompleted'), { timeout: 45_000 }).toBe(true);
  const stored = (await chore('a3-offline').get()).data()!;
  expect(stored.completedByUid).toBe(KID.uid);
  expect([...stored.completedSubTasks].sort()).toEqual(['One', 'Two']);
});

test('offline: Undo of the queued completion clears the last step, and only the first step syncs (Codex 4844468366)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  test.setTimeout(90_000);
  await seedChore('a3-offline-undo', { task: 'Audit offline undo', roomIds: ['kitchen'], subTasks: ['One', 'Two'] });
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await page.getByTestId('tablet-chore-open-a3-offline-undo').click();
  const sheet = page.getByTestId('tablet-chore-sheet');
  await expect(sheet).toBeVisible();
  await tablet!.context.setOffline(true);
  try {
    await sheet.getByTestId('tablet-chore-step-0').click();
    await pickIfAsked(page, KID.uid);
    await expect(sheet.getByTestId('tablet-chore-step-0')).toHaveAttribute('aria-checked', 'true');
    await expect(sheet.getByTestId('tablet-chore-step-1')).toBeEnabled();
    // The last open step queues the completion; its Undo removes it from the queue.
    await sheet.getByTestId('tablet-chore-step-1').click();
    await pickIfAsked(page, KID.uid);
    await expect(sheet.getByTestId('tablet-chore-step-1')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('tablet-undo').last().click();
    await expect(sheet.getByTestId('tablet-chore-step-1')).toHaveAttribute('aria-checked', 'false', { timeout: 15_000 });
    await expect(sheet.getByTestId('tablet-chore-sheet-progress')).toHaveText('1/2 steps');
  } finally {
    await tablet!.context.setOffline(false);
  }
  await expect.poll(async () => (await chore('a3-offline-undo').get()).get('completedSubTasks'), { timeout: 45_000 }).toEqual(['One']);
  expect((await chore('a3-offline-undo').get()).get('isCompleted')).toBe(false);
  await expect(sheet.getByTestId('tablet-chore-step-1')).toHaveAttribute('aria-checked', 'false');
  await sheet.getByTestId('tablet-chore-sheet-close').click();
});

test('a room view opens the sheet of an undated chore, with its steps (Codex 4844315047)', async ({}, testInfo) => {
  desktopOnly(testInfo);
  await seedChore('a3-undated', { task: 'Audit undated garage chore', roomIds: ['garage'], dueDate: '', subTasks: ['Sweep', 'Tidy'], notes: 'Whenever there is time.' });
  const page = tabletPage();
  await forget(page);
  await page.goto('/chores?room=garage');
  await expect(page.getByTestId('tablet-view-chores')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('tablet-chore-steps-a3-undated')).toHaveText('0/2 steps', { timeout: 15_000 });
  await page.getByTestId('tablet-chore-open-a3-undated').click();
  const sheet = page.getByTestId('tablet-chore-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('tablet-chore-notes')).toHaveText('Whenever there is time.');
  // Not due: no Done, and a step is only recorded.
  await expect(sheet.getByTestId('tablet-chore-sheet-done')).toHaveCount(0);
  await sheet.getByTestId('tablet-chore-step-0').click();
  await pickIfAsked(page, KID.uid);
  await expect.poll(async () => (await chore('a3-undated').get()).get('completedSubTasks'), { timeout: 15_000 }).toEqual(['Sweep']);
  expect((await chore('a3-undated').get()).get('isCompleted')).toBe(false);
  await sheet.getByTestId('tablet-chore-sheet-close').click();
  await page.getByTestId('tablet-rail-chores').click();
});

test('photo proof: a kid finishing on the tablet is refused and the chore stays open', async ({}, testInfo) => {
  desktopOnly(testInfo);
  seededTemplates.push('a3-tpl-photo');
  await template('a3-tpl-photo').set({ task: 'Audit make the bed', requiresPhoto: true, subTasks: ['Pillows'] });
  await seedChore('a3-photo', { task: 'Audit make the bed', templateId: 'a3-tpl-photo', roomIds: ['kitchen'], subTasks: ['Pillows'] });
  const page = tabletPage();
  await forget(page);
  await openChores(page);
  await page.getByTestId('tablet-chore-open-a3-photo').click();
  const sheet = page.getByTestId('tablet-chore-sheet');
  await expect(sheet).toBeVisible();
  // The only step is the last one: it goes through chores.complete, which refuses a kid without a photo.
  await sheet.getByTestId('tablet-chore-step-0').click();
  await pickIfAsked(page, KID.uid);
  await expect(page.getByText('That chore needs a photo. Send it from a phone, or ask a parent.').first()).toBeVisible({ timeout: 15_000 });
  const stored = (await chore('a3-photo').get()).data()!;
  expect(stored.isCompleted).toBe(false);
  expect(stored.completedByUid).toBeUndefined();
  await expect(sheet.getByTestId('tablet-chore-step-0')).toHaveAttribute('aria-checked', 'false');
  await sheet.getByTestId('tablet-chore-sheet-close').click();
  await expect(sheet).toBeHidden();
});

test('at 1263x722 nothing scrolls sideways and the sheet\'s Done is reachable', async ({}, testInfo) => {
  desktopOnly(testInfo);
  const many = Array.from({ length: 8 }, (_, index) => `Audit step ${index + 1}`);
  await seedChore('a3-tall', { task: 'Audit long chore', roomIds: ['kitchen'], subTasks: many, notes: 'Several steps.\nTake your time.' });
  const page = tabletPage();
  await page.setViewportSize({ width: 1263, height: 722 });
  await forget(page);
  await openChores(page);
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(sideways).toBeLessThanOrEqual(0);
  await page.getByTestId('tablet-chore-open-a3-tall').click();
  const sheet = page.getByTestId('tablet-chore-sheet');
  await expect(sheet).toBeVisible();
  const done = sheet.getByTestId('tablet-chore-sheet-done');
  await expect(done).toBeInViewport();
  await sheet.getByTestId(`tablet-chore-step-${many.length - 1}`).scrollIntoViewIfNeeded();
  await expect(sheet.getByTestId(`tablet-chore-step-${many.length - 1}`)).toBeInViewport();
  await expect(done).toBeInViewport();
  await done.click();
  await pickIfAsked(page, OWNER_UID);
  await expect.poll(async () => (await chore('a3-tall').get()).get('completedByUid'), { timeout: 15_000 }).toBe(OWNER_UID);
  await expect(page.getByTestId('tablet-chore-reward')).toContainText(/\+\d+ for Alex/);
});
