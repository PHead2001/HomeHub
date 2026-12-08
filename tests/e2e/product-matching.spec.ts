import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { fixedNow } from './test-helpers';

/*
 * SH3-4: one product-matching service. While typing, an item already needed on
 * the list is pointed at ("Whole milk is already on the list · +1"); a name that
 * only resembles it ("milk" for "Whole milk") is asked about once on submit:
 * "Increase quantity" raises the existing item, "Add as a new item" keeps them
 * apart. Nothing is merged without an answer. Covers the open list's quick add,
 * the Add Item dialog and the command palette.
 */
const projectId = 'demo-homehub-e2e';
const householdId = 'the-foxy-residence-e2e';
const adminApp = getApps().find((app) => app.name === 'product-matching-e2e')
  || initializeApp({ projectId }, 'product-matching-e2e');
const firestore = getFirestore(adminApp);
const lists = firestore.collection('households').doc(householdId).collection('shopping-lists');
const desktopOnly = (testInfo: TestInfo) => test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser is enough for data flows');

const LIST_ID = 'e2e-product-match';
const LIST_NAME = 'E2E Match';
const listRef = lists.doc(LIST_ID);
const items = listRef.collection('items');
// SH3-4: the household's aliases, learned by "Increase quantity" (cleared around every test).
const aliases = firestore.collection('households').doc(householdId).collection('product-aliases');

async function seedList() {
  await firestore.recursiveDelete(listRef);
  await listRef.set({ name: LIST_NAME, description: '', icon: 'ShoppingCart', type: 'Custom', color: 'tint-3' });
  await listRef.collection('config').doc('categories').set({ list: ['Dairy', 'Other'] });
  await items.doc('whole-milk').set({ name: 'Whole milk', nameKey: 'whole milk', quantity: 1, size: 1, sizeUnit: 'gallon', category: 'Dairy', status: 'needed', createdAt: fixedNow });
  await items.doc('large-eggs').set({ name: 'Large eggs (dozen)', nameKey: 'large eggs (dozen)', quantity: 1, category: 'Dairy', status: 'needed', createdAt: fixedNow });
  await items.doc('almond-milk').set({ name: 'Almond milk', nameKey: 'almond milk', quantity: 1, category: 'Dairy', status: 'needed', createdAt: fixedNow });
}

const quantityOf = async (id: string) => (await items.doc(id).get()).data()?.quantity;
const named = async (name: string) => (await items.where('name', '==', name).get()).size;

async function openList(page: Page) {
  await page.clock.setFixedTime(fixedNow);
  await page.goto(`/shopping?list=${LIST_ID}`);
  await expect(page.getByRole('heading', { name: 'Shopping Center', exact: true })).toBeVisible();
  await expect(page.locator('#item-needed-whole-milk')).toBeVisible();
}

test.describe('SH3-4: product matching in the add flows', () => {
  test.beforeEach(async ({}, testInfo) => {
    if (testInfo.project.name === 'desktop-chromium') {
      await seedList();
      await firestore.recursiveDelete(aliases);
    }
  });
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.project.name === 'desktop-chromium') {
      await firestore.recursiveDelete(listRef);
      await firestore.recursiveDelete(aliases);
    }
  });

  test('household alias: "Increase quantity" once teaches "milk" = Whole milk; next time it is asked as that, and Forget removes it', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openList(page);
    const field = page.getByLabel(`Items to add to ${LIST_NAME}`);
    await field.fill('milk');
    await field.press('Enter');
    const choice = page.getByTestId('product-choice');
    await expect(choice).toHaveCount(1);
    await expect(choice).toContainText('Milk: Whole milk is already on the list.');
    // Not an alias yet: nothing to forget.
    await expect(choice.getByTestId('product-choice-forget')).toHaveCount(0);
    await choice.getByRole('button', { name: /^Increase quantity/ }).click();
    await expect.poll(() => quantityOf('whole-milk')).toBe(2);
    expect(await named('Milk')).toBe(0);
    // The server remembered the alias with the merge.
    await expect.poll(async () => (await aliases.doc('milk').get()).get('name')).toBe('Whole milk');
    // Next time: suggested as Whole milk, asked with one tap.
    await field.fill('Milk');
    await expect(page.getByTestId('quick-add-suggestion')).toHaveText('Whole milk is already on the list · +1');
    await field.press('Enter');
    await expect(choice).toHaveCount(1);
    await expect(choice).toContainText('Milk: you chose Whole milk before. It is already on the list.');
    // Forget: the alias goes, the question is dropped and the text stays.
    await choice.getByTestId('product-choice-forget').click();
    await expect(choice).toHaveCount(0);
    await expect(field).toHaveValue('Milk');
    await expect.poll(async () => (await aliases.doc('milk').get()).exists).toBe(false);
    // Asked again without the alias, and nothing was merged meanwhile.
    await field.press('Enter');
    await expect(choice).toHaveCount(1);
    await expect(choice).toContainText('Milk: Whole milk is already on the list.');
    expect(await quantityOf('whole-milk')).toBe(2);
  });

  test('quick add: "milk" points at Whole milk while typing, asks once, and raises it on "Increase quantity"', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openList(page);
    const field = page.getByLabel(`Items to add to ${LIST_NAME}`);
    await field.fill('milk');
    await expect(page.getByTestId('quick-add-suggestion')).toHaveText('Whole milk is already on the list · +1');
    await field.press('Enter');
    const choice = page.getByTestId('product-choice');
    await expect(choice).toHaveCount(1);
    await expect(choice.getByTestId('product-choice-existing')).toHaveText('Whole milk, 1 gallon requested');
    await expect(choice.getByTestId('product-choice-preview')).toHaveText('Increase quantity: Whole milk: 1 → 2');
    // Nothing is saved and the text stays until the member answers.
    await expect(field).toHaveValue('milk');
    expect(await named('Milk')).toBe(0);
    await choice.getByRole('button', { name: /^Increase quantity/ }).click();
    await expect(field).toHaveValue('');
    await expect.poll(() => quantityOf('whole-milk')).toBe(2);
    expect(await named('Milk')).toBe(0);
    expect(await quantityOf('almond-milk'), 'a different product is never touched').toBe(1);
  });

  test('quick add: several similar entries are asked in one panel; "Add as a new item" keeps them apart', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openList(page);
    const field = page.getByLabel(`Items to add to ${LIST_NAME}`);
    await field.fill('milk, eggs, bananas');
    await field.press('Enter');
    const choices = page.getByTestId('product-choice');
    await expect(choices).toHaveCount(2);
    await choices.filter({ hasText: 'Large eggs (dozen)' }).getByRole('button', { name: 'Add Eggs as a new item' }).click();
    // One answer left: still nothing saved.
    await expect(choices).toHaveCount(1);
    expect(await named('Bananas')).toBe(0);
    await choices.getByRole('button', { name: 'Add Milk as a new item' }).click();
    await expect.poll(() => named('Milk')).toBe(1);
    await expect.poll(() => named('Eggs')).toBe(1);
    await expect.poll(() => named('Bananas')).toBe(1);
    expect(await quantityOf('whole-milk')).toBe(1);
    expect(await quantityOf('large-eggs')).toBe(1);
  });

  test('quick add: an exact name merges on its own, as before, and typing again drops a question', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openList(page);
    const field = page.getByLabel(`Items to add to ${LIST_NAME}`);
    await field.fill('milk');
    await field.press('Enter');
    await expect(page.getByTestId('product-choice')).toHaveCount(1);
    await field.fill('whole milks');
    await expect(page.getByTestId('product-choice')).toHaveCount(0);
    await field.press('Enter');
    await expect.poll(() => quantityOf('whole-milk')).toBe(2);
    expect(await named('Whole milks')).toBe(0);
  });

  test('Add Item: the dialog shows the match while typing and asks before saving', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openList(page);
    await page.getByRole('button', { name: 'Add Item' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add Item to List' });
    await dialog.getByLabel('Item Name').fill('eggs');
    await expect(dialog.getByTestId('add-item-suggestion')).toHaveText('Large eggs (dozen) is already on the list · +1');
    await dialog.getByRole('button', { name: 'Add to List' }).click();
    const choice = dialog.getByTestId('product-choice');
    await expect(choice).toBeVisible();
    await expect(choice.getByTestId('product-choice-existing')).toHaveText('Large eggs (dozen), 1 requested');
    await choice.getByRole('button', { name: /^Increase quantity/ }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => quantityOf('large-eggs')).toBe(2);
    expect(await named('Eggs')).toBe(0);
  });

  test('Add Item: editing the quantity while the question is open drops it; nothing stale is saved', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await openList(page);
    await page.getByRole('button', { name: 'Add Item' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add Item to List' });
    await dialog.getByLabel('Item Name').fill('milk');
    await dialog.getByRole('button', { name: 'Add to List' }).click();
    await expect(dialog.getByTestId('product-choice')).toBeVisible();
    await dialog.getByRole('button', { name: 'Increase item quantity' }).click();
    await dialog.getByRole('button', { name: 'Increase item quantity' }).click();
    // The draft changed (1 -> 3): the old question is gone and nothing was saved.
    await expect(dialog.getByTestId('product-choice')).toHaveCount(0);
    expect(await named('Milk')).toBe(0);
    expect(await quantityOf('whole-milk')).toBe(1);
    // Asking again with the current draft: the answer saves quantity 3.
    await dialog.getByRole('button', { name: 'Add to List' }).click();
    await dialog.getByTestId('product-choice').getByRole('button', { name: 'Add Milk as a new item' }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await items.where('name', '==', 'Milk').get()).docs[0]?.data().quantity).toBe(3);
    expect(await quantityOf('whole-milk')).toBe(1);
  });

  test('command palette: the needed item is offered next to the add; the preview asks for a similar name', async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await page.clock.setFixedTime(fixedNow);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Welcome Home', exact: true })).toBeVisible();
    await page.getByTestId('header-search').click();
    const palette = page.getByRole('dialog', { name: 'Search or quick add' });
    await expect(palette.getByTestId('palette-announcement')).not.toHaveText('Loading…');
    const input = palette.getByRole('combobox', { name: 'Search or quick add' });
    await input.fill(`add milk to ${LIST_NAME}`);
    // QA3-2: an explicit add stays first; the needed item it resembles is offered right after it.
    const options = palette.getByRole('option');
    await expect(options.first()).toHaveAttribute('data-testid', 'palette-quick-add');
    await expect(options.nth(1)).toHaveAttribute('data-testid', 'palette-quick-add-match');
    await expect(options.nth(1)).toContainText('Whole milk is already on the list · +1');

    // The plain add opens the preview, which asks: Confirm waits for the answer.
    await palette.getByTestId('palette-quick-add').click();
    const preview = palette.getByTestId('quick-add-preview');
    await expect(preview.getByTestId('product-choice')).toBeVisible();
    await expect(preview.getByTestId('quick-add-confirm')).toBeDisabled();
    await preview.getByRole('button', { name: /^Increase quantity/ }).click();
    await expect(preview.getByTestId('quick-add-merges')).toHaveText('Increase quantity: Whole milk: 1 → 2');
    await preview.getByTestId('quick-add-confirm').click();
    await expect.poll(() => quantityOf('whole-milk')).toBe(2);
    expect(await named('Milk')).toBe(0);
  });
});
