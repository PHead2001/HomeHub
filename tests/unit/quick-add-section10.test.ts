import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseQuickAddClauses } from '../../src/lib/dashboard/quick-add';
import { scanLookupErrorMessage, scanLookupOutcome, scannedShoppingIntent } from '../../src/lib/dashboard/quick-add-scan';
import { batchBlocker } from '../../src/lib/dashboard/quick-add-preview';
import { matchLocalIntents } from '../../src/lib/devices/quick-add-local';
import { parseQuickAdd, splitItems, looksLikeItems, namedPets, foodFromText, type QuickAddContext } from '../../src/lib/dashboard/quick-add';
import { canSplitChip, describeIntent, joinChips, removeChip, splitChip } from '../../src/lib/dashboard/quick-add-preview';
import { mileageInText, portionInText, readMileage } from '../../src/lib/dashboard/quick-add-numbers';
import { householdWallClock } from '../../src/lib/household-zone';
import { forgetPaletteHistory, exactResultHidesGuess, groupContiguous, resultsAnnouncement, indexCacheKey, recentUse, searchScore, withinOneEdit } from '../../src/lib/dashboard/command-search';
import { redactPersonal } from '../../src/ai/redact';
import { batchUndoOffer, batchUndoToast, choreUndoPlan, chunkItemUndos, editStampOf, mergeStampOf, shoppingSavedCopy, itemUndoPlan, maintenanceUndoToast, MAX_ITEM_UNDOS, parseItemUndos, QUICK_ADD_UNDO_GRACE_MS, undoKeptToast } from '../../src/lib/dashboard/quick-add-undo';
import { intentFromAiParse, mentionsDay, buildAiParseRequest } from '../../src/lib/dashboard/quick-add-ai';
import { recognitionLanguage, voiceAutoPreview, voiceErrorMessage } from '../../src/lib/dashboard/voice';

// Saturday, 1 August 2026, local noon.
const now = new Date(2026, 7, 1, 12, 0, 0);
const context: QuickAddContext = {
  now,
  viewer: { uid: 'owner', email: 'alex@example.test' },
  members: [
    { uid: 'owner', name: 'Alex Owner' },
    { uid: 'sam', name: 'Sam Member' },
    { uid: 'phillip', name: 'Phillip Head' },
    { uid: 'jose', name: 'José Díaz' },
  ],
  pets: [{ id: 'rex', name: 'Audit Rex' }, { id: 'maple', name: 'Maple' }, { id: 'oreo', name: 'Oreo' }],
  lists: [{ id: 'groceries', name: 'Groceries', type: 'Grocery' }, { id: 'hardware', name: 'Hardware Run', type: 'Hardware' }],
  rooms: [{ id: 'garage', name: 'Garage' }, { id: 'kitchen', name: 'Kitchen' }],
  vehicles: [{ id: 'civic', name: 'Civic' }],
  assets: [],
};
const parse = (text: string) => parseQuickAdd(text, context);

describe('section 10.1: the sentences that already worked stay right', () => {
  it('shopping', () => {
    for (const [text, names] of [
      ['milk', ['Milk']], ['milk and eggs', ['Milk', 'Eggs']], ['milk, eggs and bread', ['Milk', 'Eggs', 'Bread']],
    ] as const) {
      const intent = parse(text);
      assert.equal(intent?.kind, 'shopping', text);
      if (intent?.kind === 'shopping') assert.deepEqual(intent.items.map((item) => item.name), names);
    }
    const x2 = parse('milk x2');
    assert.deepEqual(x2?.kind === 'shopping' && x2.items, [{ name: 'Milk', quantity: 2 }]);
  });
  it('chores, feedings and maintenance', () => {
    const trash = parse('trash every Tuesday for Phillip');
    assert.ok(trash?.kind === 'chore' && trash.repeat?.frequency === 'weekly' && trash.assignee?.uid === 'phillip');
    const vacuum = parse('vacuum the stairs tomorrow');
    assert.ok(vacuum?.kind === 'chore' && vacuum.dueDate === '2026-08-02' && vacuum.task === 'Vacuum the stairs');
    const mow = parse('mow the lawn every other Saturday');
    assert.ok(mow?.kind === 'chore' && mow.repeat?.frequency === 'biweekly');
    for (const text of ['fed audit rex', 'audit rex ate']) {
      const fed = parse(text);
      assert.ok(fed?.kind === 'feeding' && fed.pet.id === 'rex', text);
    }
    const oil = parse('oil change 48,200 miles');
    assert.ok(oil?.kind === 'maintenance' && oil.mileage === 48_200 && oil.title === 'Oil change');
  });
});

describe('QA-2: no silent grocery fallback', () => {
  it('never guesses a sentence, a room or a member as a grocery item', () => {
    for (const text of ['gave Rex his pill', 'replaced furnace filter', 'need to call the dentist', 'garage', 'xyzzy nothing matches', 'sam']) {
      assert.equal(parse(text), null, text);
    }
  });
  it('keeps short noun phrases as a guess', () => {
    assert.equal(looksLikeItems('paper towels', [{ name: 'Paper towels' }]), true);
    assert.equal(looksLikeItems('we are out of the big blue paper towels', [{ name: 'We are out of the big blue paper towels' }]), false);
    assert.equal(looksLikeItems('one two three four five', [{ name: 'One two three four five' }]), false);
  });
});

describe('QA-3: misparses that wrote wrong data', () => {
  it('reads "k" mileages as thousands', () => {
    const big = parse('oil change 120k miles');
    assert.ok(big?.kind === 'maintenance' && big.mileage === 120_000);
    const bare = parse('oil change 48k');
    assert.ok(bare?.kind === 'maintenance' && bare.mileage === 48_000);
    assert.equal(readMileage('replace 2 filters at 5'), null);
    assert.equal(readMileage('48.2k mi')?.value, 48_200);
  });
  it('turns future-dated maintenance into a chore, never a log done today', () => {
    const intent = parse('oil change tomorrow');
    assert.equal(intent?.kind, 'chore');
    assert.ok(intent?.kind === 'chore' && intent.dueDate === '2026-08-02' && intent.task === 'Oil change');
  });
  it('reads fractions and words that start like months as text, not dates', () => {
    const half = parse('1/2 gallon milk');
    assert.ok(half?.kind === 'shopping' && half.items[0].name === '1/2 gallon milk');
    for (const text of ['decorate 2 cakes', 'marshmallows 2']) assert.notEqual(parse(text)?.kind, 'chore', text);
    const march = parse('vacuum on march 3');
    assert.ok(march?.kind === 'chore' && march.dueDate === '2027-03-03');
  });
  it('lets a date, repeat or person make a shopping verb a chore', () => {
    const intent = parse('pick up dry cleaning for Sam tomorrow');
    assert.ok(intent?.kind === 'chore' && intent.task === 'Pick up dry cleaning' && intent.assignee?.uid === 'sam' && intent.dueDate === '2026-08-02');
    const listed = parse('add milk to the hardware list');
    assert.ok(listed?.kind === 'shopping' && listed.list?.id === 'hardware');
  });
  it('drops "to the list" from the name', () => {
    for (const text of ['add milk to the list', 'add milk to my shopping list']) {
      const intent = parse(text);
      assert.ok(intent?.kind === 'shopping' && intent.items.length === 1 && intent.items[0].name === 'Milk' && intent.list?.id === 'groceries', text);
    }
  });
  it('splits on "and" only between single words or with commas, keeping compound names', () => {
    assert.deepEqual(splitItems('mac and cheese'), [{ name: 'Mac and cheese', quantity: 1 }]);
    assert.deepEqual(splitItems('half and half'), [{ name: 'Half and half', quantity: 1 }]);
    assert.deepEqual(splitItems('mac and cheese, milk and eggs').map((item) => item.name), ['Mac and cheese', 'Milk', 'Eggs']);
    assert.deepEqual(splitItems('dry cleaning and milk').map((item) => item.name), ['Dry cleaning and milk']);
    assert.deepEqual(splitItems('2 milk and eggs'), [{ name: 'Milk', quantity: 2 }, { name: 'Eggs', quantity: 1 }]);
    const add = parse('add mac and cheese');
    assert.ok(add?.kind === 'shopping' && add.items.length === 1);
  });
});

describe('shared numbers for the parser and the AI check (QA-3, QA-7)', () => {
  it('finds mileages the sentence states', () => {
    assert.equal(mileageInText(48_000, 'oil change 48k'), true);
    assert.equal(mileageInText(48_200, 'oil change 48,200 miles'), true);
    assert.equal(mileageInText(120, 'oil change 120k miles'), false);
    assert.equal(mileageInText(50_000, 'oil change'), false);
  });
  it('finds portions the sentence states', () => {
    assert.equal(portionInText(0.5, 'fed rex 1/2 cup'), true);
    assert.equal(portionInText(0.5, 'fed rex 0.5 cups'), true);
    assert.equal(portionInText(1, 'fed rex one can'), true);
    assert.equal(portionInText(2, 'fed rex'), false);
    assert.equal(portionInText(5, 'fed rex 0.5 cups'), false);
  });
});

describe('D-6: the parser reads the household day', () => {
  it('gives the household wall clock, not the device one', () => {
    // 03:30 UTC on 2 August is still 1 August in Los Angeles and already 2 August in Tokyo.
    const instant = new Date(Date.UTC(2026, 7, 2, 3, 30));
    const la = householdWallClock('America/Los_Angeles', instant);
    const tokyo = householdWallClock('Asia/Tokyo', instant);
    assert.deepEqual([la.getMonth(), la.getDate(), la.getHours()], [7, 1, 20]);
    assert.deepEqual([tokyo.getMonth(), tokyo.getDate(), tokyo.getHours()], [7, 2, 12]);
  });
});

describe('QA-16, QA-22: voice', () => {
  it('asks recognition for English, the language the parser reads', () => {
    assert.equal(recognitionLanguage('en-GB'), 'en-GB');
    assert.equal(recognitionLanguage('en'), 'en');
    assert.equal(recognitionLanguage('de-DE'), 'en-US');
    assert.equal(recognitionLanguage(undefined), 'en-US');
  });
  it('explains errors plainly', () => {
    assert.match(voiceErrorMessage('not-allowed'), /blocked/);
    assert.match(voiceErrorMessage('no-speech'), /Did not catch/);
  });
  it('opens the preview at once only for an explicit intent', () => {
    assert.equal(voiceAutoPreview(parse('vacuum the stairs tomorrow')), true);
    assert.equal(voiceAutoPreview(parse('fed audit rex')), true);
    assert.equal(voiceAutoPreview(parse('add milk')), true);
    assert.equal(voiceAutoPreview(parse('milk and eggs')), false);
    assert.equal(voiceAutoPreview(null), false);
  });
});

describe('QA-2: a sentence that names its list is never filtered as a guess', () => {
  it('keeps "milk to my groceries" and "milk on our groceries"', () => {
    for (const text of ['milk to my groceries', 'milk on our groceries']) {
      const intent = parse(text);
      assert.ok(intent?.kind === 'shopping' && intent.explicit && intent.list?.id === 'groceries' && intent.items[0].name === 'Milk', text);
    }
    // Without the list it is still a sentence, not a guess.
    assert.equal(parse('gave Rex his pill'), null);
  });
});

describe('QA-3: a date followed by a room keeps its day', () => {
  it('reads "on March 3 in the kitchen" and "8/20 in the kitchen" as dates', () => {
    const named = parse('chore vacuum on March 3 in the kitchen');
    assert.ok(named?.kind === 'chore' && named.dueDate === '2027-03-03' && named.task === 'Vacuum' && named.room?.id === 'kitchen');
    for (const text of ['chore vacuum 8/20 in the kitchen', 'chore vacuum 8/20 in kitchen', 'chore vacuum 8/20 in our garage']) {
      const numeric = parse(text);
      assert.ok(numeric?.kind === 'chore' && numeric.dueDate === '2026-08-20' && numeric.task.startsWith('Vacuum'), text);
    }
  });
  it('still reads inches and other units as fractions', () => {
    for (const text of ['1/2 in pipe', '1/2 gallon milk', '3/4 inch screws']) {
      const intent = parse(text);
      assert.ok(intent?.kind === 'shopping', text);
    }
  });
});
describe('QA-4: repeats, pets and names', () => {
  it('reads the day in "every week on Saturday" and "every month on the 15th"', () => {
    const weekly = parse('clean the gutters every week on Saturday');
    assert.ok(weekly?.kind === 'chore' && weekly.repeat?.frequency === 'weekly' && weekly.repeat.dayOfWeek === 6 && weekly.task === 'Clean the gutters');
    const monthly = parse('pay rent every month on the 15th');
    assert.ok(monthly?.kind === 'chore' && monthly.repeat?.frequency === 'monthly' && monthly.repeat.dayOfMonth === 15 && monthly.dueDate === '2026-08-15' && monthly.task === 'Pay rent');
    const late = parse('pay rent on the 31st of every month');
    assert.ok(late?.kind === 'chore' && late.repeat?.frequency === 'monthly' && late.repeat.dayOfMonth === 28 && Boolean(late.repeatNote));
  });
  it('repeats "every weekend" and plural weekdays', () => {
    const weekend = parse('vacuum every weekend');
    assert.ok(weekend?.kind === 'chore' && weekend.repeat?.frequency === 'weekly' && weekend.repeat.dayOfWeek === 6 && weekend.task === 'Vacuum');
    const tuesdays = parse('water plants on Tuesdays');
    assert.ok(tuesdays?.kind === 'chore' && tuesdays.repeat?.frequency === 'weekly' && tuesdays.repeat.dayOfWeek === 2 && tuesdays.task === 'Water plants');
  });
  it('removes exactly the repeat it matched', () => {
    const intent = parse('rake every bit of the yard every Tuesday');
    assert.ok(intent?.kind === 'chore' && intent.task === 'Rake every bit of the yard' && intent.repeat?.frequency === 'weekly');
    const other = parse('mop every other Friday');
    assert.ok(other?.kind === 'chore' && other.task === 'Mop' && other.repeat?.frequency === 'biweekly');
  });
  it('matches part of a pet name, every named pet, and the food', () => {
    const rex = parse('fed Rex');
    assert.ok(rex?.kind === 'feeding' && rex.pet.id === 'rex');
    const both = parse('fed Maple and Oreo');
    assert.ok(both?.kind === 'feeding' && both.pet.id === 'maple' && both.alsoPets?.[0]?.id === 'oreo');
    assert.deepEqual(namedPets('rex', [{ id: 'a', name: 'Audit Rex' }, { id: 'b', name: 'Rex Junior' }]), []);
    const wet = parse('fed audit rex wet food');
    assert.ok(wet?.kind === 'feeding' && wet.food === 'Wet');
    assert.equal(foodFromText('kibble'), 'Dry');
    assert.equal(foodFromText('wet and dry'), 'Mix');
    assert.match(describeIntent(wet!, null).detail, /wet food/);
  });
  it('assigns accented names, typed with or without accents', () => {
    for (const text of ['vacuum tomorrow for José', 'vacuum tomorrow for jose']) {
      const intent = parse(text);
      assert.ok(intent?.kind === 'chore' && intent.assignee?.uid === 'jose', text);
    }
  });
});

describe('QA-19: editable preview chips', () => {
  const items = [{ name: 'Dry cleaning and milk', quantity: 1 }, { name: 'Eggs', quantity: 2 }];
  it('splits, removes and joins', () => {
    assert.equal(canSplitChip(items[0]), true);
    assert.deepEqual(splitChip(items, 0).map((item) => item.name), ['Dry cleaning', 'Milk', 'Eggs']);
    assert.deepEqual(removeChip(items, 1), [items[0]]);
    assert.deepEqual(removeChip([items[1]], 0), [items[1]]);
    assert.deepEqual(joinChips([{ name: 'Mac', quantity: 1 }, { name: 'Cheese', quantity: 1 }]), [{ name: 'Mac and cheese', quantity: 1 }]);
  });
});

describe('QA-11: matching', () => {
  it('scores every word across label, detail and keywords', () => {
    assert.ok(searchScore({ label: 'Take out trash', detail: 'Sam Member · Kitchen' }, 'sam') > 0);
    assert.ok(searchScore({ label: 'Take out trash', detail: 'Sam Member · Kitchen' }, 'trash kitchen') > 0);
    assert.equal(searchScore({ label: 'Take out trash', detail: 'Sam Member' }, 'trash garage'), 0);
    assert.ok(searchScore({ label: 'Civic', detail: '2019 Honda Civic', keywords: 'vehicle car' }, 'honda') > 0);
    assert.ok(searchScore({ label: 'Appearance', keywords: 'dark mode theme' }, 'dark mode') > 0);
  });
  it('allows one typo in longer words, and ranks label and prefix matches higher', () => {
    assert.equal(withinOneEdit('mlik', 'milk'), true);
    assert.equal(withinOneEdit('dishwaser', 'dishwasher'), true);
    assert.equal(withinOneEdit('milk', 'mint'), false);
    assert.ok(searchScore({ label: 'Dishwasher' }, 'dishwaser') > 0);
    assert.equal(searchScore({ label: 'Mint' }, 'milk'), 0);
    assert.ok(searchScore({ label: 'Milk' }, 'milk') > searchScore({ label: 'Oat milk' }, 'milk'));
    assert.ok(searchScore({ label: 'Milk' }, 'mil') > searchScore({ label: 'Chips', detail: 'Milk run' }, 'mil'));
  });
  it('boosts what is used often and lately', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
    const uses = recentUse(storage, 'k');
    const now = Date.UTC(2026, 7, 1);
    uses.record(['milk'], now - 30 * 86_400_000);
    uses.record(['eggs'], now);
    uses.record(['eggs'], now);
    assert.deepEqual(uses.top(2, now), ['eggs', 'milk']);
    assert.ok(uses.boost('eggs', now) > uses.boost('milk', now));
    assert.equal(uses.boost('bread', now), 0);
    assert.deepEqual(recentUse({ getItem: () => 'not json', setItem: () => undefined }, 'k').top(3), []);
  });
});

describe('QA-5 and QA-12: grouping and the index cache key', () => {
  it('keeps each group together, in order of its best option', () => {
    const options = [{ id: 'a', group: 'Chores' }, { id: 'b', group: 'Shopping' }, { id: 'c', group: 'Chores' }, { id: 'd', group: 'Go to' }];
    assert.deepEqual(groupContiguous(options).map((option) => option.id), ['a', 'c', 'b', 'd']);
  });
  it('keys the cache by household, person and permissions', () => {
    const one = indexCacheKey('h1', 'u1', { 'chores.view': true, 'pets.view': false });
    assert.equal(one, indexCacheKey('h1', 'u1', { 'pets.view': false, 'chores.view': true }));
    assert.notEqual(one, indexCacheKey('h1', 'u2', { 'chores.view': true }));
    assert.notEqual(one, indexCacheKey('h1', 'u1', { 'chores.view': true, 'pets.view': true }));
  });
});

describe('QA-4: the e2e AI-fallback sentence stays with the AI reader', () => {
  it('reads "on tuesdays" itself, and leaves the e2e sentence unread', () => {
    // tests/e2e/shell-wave4.spec.ts used this sentence to reach "Read with AI"; the parser now reads it.
    assert.equal(parse('could sam deal with the recycling on tuesdays')?.kind, 'chore');
    // The spec's sentence: no whole weekday word, a pronoun-free verb phrase the guess filter rejects.
    assert.equal(parse('could sam deal with the recycling, a tuesdayish job'), null);
  });
});

describe('QA-7: redaction and refusing unstated days', () => {
  it('redacts phones and street addresses, never odometer readings', () => {
    assert.equal(redactPersonal('call 555-123-4567 about it'), 'call a phone number about it');
    assert.equal(redactPersonal('ring (555) 123 4567'), 'ring a phone number');
    assert.equal(redactPersonal('ring +15551234567 now'), 'ring a phone number now');
    assert.equal(redactPersonal('pick up at 12 Oak Street tomorrow'), 'pick up at an address tomorrow');
    assert.equal(redactPersonal('mail sam@example.test'), 'mail a member');
    assert.equal(redactPersonal('oil change 48200 miles at 1234567'), 'oil change 48200 miles at 1234567');
    assert.equal(buildAiParseRequest('call 555-123-4567 tomorrow', context).input.text, 'call a phone number tomorrow');
  });
  it('refuses an AI chore with no date when the sentence talked about a day', () => {
    assert.equal(mentionsDay('could someone call the vet next week'), true);
    assert.equal(mentionsDay('could someone call the vet'), false);
    const refs = buildAiParseRequest('x', context).refs;
    assert.equal(intentFromAiParse({ kind: 'chore', chore: { task: 'Call the vet' } }, refs, context, 'call the vet sometime next week'), null);
    assert.equal(intentFromAiParse({ kind: 'chore', chore: { task: 'Call the vet' } }, refs, context, 'call the vet')?.kind, 'chore');
  });
});

describe('QA-20: announcements', () => {
  it('announces the top quick add and the count', () => {
    assert.equal(resultsAnnouncement([{ group: 'Quick add', label: 'Add Milk', detail: 'to Groceries' }, { group: 'Go to', label: 'Shopping' }]), 'Quick add: Add Milk, to Groceries. 2 results.');
    assert.equal(resultsAnnouncement([{ group: 'Go to', label: 'Home' }]), '1 result.');
    assert.equal(resultsAnnouncement([]), 'No results.');
  });
});

describe('QA-9: what quick-add Undo may take back', () => {
  const now = 1_000_000_000;
  const fresh = now - 5_000;
  it('deletes a fresh item the member added, or takes off only their quantity', () => {
    const item = { exists: true, addedByUid: 'sam', status: 'needed', quantity: 1, createdMs: fresh };
    assert.deepEqual(itemUndoPlan(item, { itemId: 'i', merged: false, quantity: 1 }, 'sam', now), { action: 'delete' });
    assert.deepEqual(itemUndoPlan({ ...item, quantity: 3 }, { itemId: 'i', merged: false, quantity: 1 }, 'sam', now), { action: 'decrement', by: 1 });
  });
  it('keeps what is not theirs, too old, bought, gone or changed', () => {
    const item = { exists: true, addedByUid: 'sam', status: 'needed', quantity: 1, createdMs: fresh };
    const ask = { itemId: 'i', merged: false, quantity: 1 };
    assert.equal(itemUndoPlan({ ...item, addedByUid: 'alex' }, ask, 'sam', now).action, 'keep');
    assert.equal(itemUndoPlan({ ...item, createdMs: now - QUICK_ADD_UNDO_GRACE_MS - 1 }, ask, 'sam', now).action, 'keep');
    assert.equal(itemUndoPlan({ ...item, createdMs: null }, ask, 'sam', now).action, 'keep');
    assert.equal(itemUndoPlan({ ...item, status: 'purchased' }, ask, 'sam', now).action, 'keep');
    assert.equal(itemUndoPlan({ exists: false }, ask, 'sam', now).action, 'keep');
    assert.equal(itemUndoPlan({ ...item, quantity: 1 }, { ...ask, quantity: 2 }, 'sam', now).action, 'keep');
  });
  it('takes a merge back off while more than that remains', () => {
    const merged = { exists: true, addedByUid: 'alex', status: 'needed', quantity: 3, createdMs: now - 86_400_000 };
    assert.deepEqual(itemUndoPlan(merged, { itemId: 'i', merged: true, quantity: 2 }, 'sam', now), { action: 'decrement', by: 2 });
    assert.equal(itemUndoPlan({ ...merged, quantity: 2 }, { itemId: 'i', merged: true, quantity: 2 }, 'sam', now).action, 'keep');
  });
  it('removes only a fresh, open, quick one-time chore the member added', () => {
    const chore = { exists: true, createdByUid: 'sam', sourceType: 'temporary', isCompleted: false, createdMs: fresh, unchangedSinceCreated: true };
    assert.deepEqual(choreUndoPlan(chore, 'sam', now), { action: 'delete' });
    assert.equal(choreUndoPlan({ ...chore, isCompleted: true }, 'sam', now).action, 'keep');
    assert.equal(choreUndoPlan({ ...chore, createdByUid: 'alex' }, 'sam', now).action, 'keep');
    assert.equal(choreUndoPlan({ ...chore, sourceType: 'template' }, 'sam', now).action, 'keep');
    assert.equal(choreUndoPlan({ ...chore, createdMs: now - QUICK_ADD_UNDO_GRACE_MS - 1 }, 'sam', now).action, 'keep');
  });
  it('keeps a chore someone reassigned, rescheduled or otherwise changed since it was created', () => {
    const chore = { exists: true, createdByUid: 'sam', sourceType: 'temporary', isCompleted: false, createdMs: fresh, unchangedSinceCreated: false };
    assert.deepEqual(choreUndoPlan(chore, 'sam', now), { action: 'keep', reason: 'changed' });
    assert.deepEqual(choreUndoPlan({ ...chore, unchangedSinceCreated: null }, 'sam', now), { action: 'keep', reason: 'changed' });
    // Changed in the same millisecond it was created: still a change.
    assert.deepEqual(choreUndoPlan({ ...chore, createdMs: fresh, unchangedSinceCreated: false }, 'sam', now), { action: 'keep', reason: 'changed' });
  });
  it('keeps an item someone edited or ticked since, but not one only the AI sorted', () => {
    const item = { exists: true, addedByUid: 'sam', status: 'needed', quantity: 1, createdMs: fresh };
    const ask = { itemId: 'i', merged: false, quantity: 1 };
    assert.deepEqual(itemUndoPlan({ ...item, editedByUid: 'alex', editedAt: { seconds: 1 } }, ask, 'sam', now), { action: 'keep', reason: 'changed' });
    assert.deepEqual(itemUndoPlan({ ...item, editedAt: { seconds: 1 } }, ask, 'sam', now), { action: 'keep', reason: 'changed' });
    // Ticked and un-ticked: the purchase op id stays behind.
    assert.deepEqual(itemUndoPlan({ ...item, purchaseOpId: 'op1' }, ask, 'sam', now), { action: 'keep', reason: 'changed' });
    // Deleted and restored by someone since: their restore stays.
    assert.deepEqual(itemUndoPlan({ ...item, restoredAt: { seconds: 1, nanoseconds: 0 }, restoreOpId: 'r1' }, ask, 'sam', now), { action: 'keep', reason: 'changed' });
    // The late category answer (category, categorySource: 'ai') carries no edit stamp.
    assert.deepEqual(itemUndoPlan({ ...item, category: 'Dairy', categorySource: 'ai' } as typeof item, ask, 'sam', now), { action: 'delete' });
    // A merge target edited before the merge still gives this entry's quantity back;
    // one edited after it (another stamp than the merge read) keeps the member's quantity.
    const editedAt = { seconds: 1_700_000_000, nanoseconds: 123_456_000 };
    const merged = { exists: true, addedByUid: 'alex', status: 'needed', quantity: 3, createdMs: now - 86_400_000, editedByUid: 'alex', editedAt };
    assert.equal(editStampOf(editedAt), '1700000000.123456000');
    assert.deepEqual(itemUndoPlan(merged, { itemId: 'i', merged: true, quantity: 1, editStamp: mergeStampOf(merged) }, 'sam', now), { action: 'decrement', by: 1 });
    assert.deepEqual(itemUndoPlan(merged, { itemId: 'i', merged: true, quantity: 1, editStamp: null }, 'sam', now), { action: 'keep', reason: 'changed' });
    assert.deepEqual(itemUndoPlan({ ...merged, editedAt: { seconds: 1_700_000_100, nanoseconds: 0 } }, { itemId: 'i', merged: true, quantity: 1, editStamp: mergeStampOf(merged) }, 'sam', now), { action: 'keep', reason: 'changed' });
    // Deleted and restored since the merge (the restore drops the edit stamp): the restore stays.
    const plain = { exists: true, addedByUid: 'alex', status: 'needed', quantity: 3, createdMs: now - 1_000 };
    assert.equal(mergeStampOf(plain), null);
    assert.deepEqual(itemUndoPlan({ ...plain, restoreOpId: 'r1', restoredAt: { seconds: 1, nanoseconds: 0 } }, { itemId: 'i', merged: true, quantity: 1, editStamp: mergeStampOf(plain) }, 'sam', now), { action: 'keep', reason: 'changed' });
    assert.deepEqual(itemUndoPlan(plain, { itemId: 'i', merged: true, quantity: 1, editStamp: null }, 'sam', now), { action: 'decrement', by: 1 });
    assert.equal(editStampOf(undefined), null);
  });
  it('undoes a save of any size in batches the server accepts', () => {
    const many = Array.from({ length: 21 }, (_, index) => ({ itemId: `i${index}`, merged: false, quantity: 1 }));
    const chunks = chunkItemUndos(many);
    assert.deepEqual(chunks.map((chunk) => chunk.length), [MAX_ITEM_UNDOS, 1]);
    assert.ok(chunks.every((chunk) => parseItemUndos(chunk) !== null));
    assert.deepEqual(chunks.flat(), many);
    assert.deepEqual(chunkItemUndos([]), []);
  });
  it('keeps Undo for the confirmed entries of a save that also queued some', () => {
    const mixed = shoppingSavedCopy({ names: ['Milk', 'Eggs'], listName: 'Groceries', undoNames: ['Milk'], mergedNames: [], queued: true });
    assert.equal(mixed.title, 'Saved, will sync');
    assert.equal(mixed.offerUndo, true);
    assert.match(mixed.description, /Undo takes back Milk\.$/);
    assert.equal(mixed.undoLabel, 'Undo adding Milk');
    const queuedOnly = shoppingSavedCopy({ names: ['Eggs'], listName: 'Groceries', undoNames: [], mergedNames: [], queued: true });
    assert.equal(queuedOnly.offerUndo, false);
    assert.doesNotMatch(queuedOnly.description, /Undo/);
    const online = shoppingSavedCopy({ names: ['Milk'], listName: 'Groceries', undoNames: ['Milk'], mergedNames: ['Milk'], queued: false });
    assert.equal(online.description, 'Milk on Groceries. Already on the list: Milk (count raised).');
  });

  it('says what an Undo kept', () => {
    assert.equal(undoKeptToast({ undone: 2, kept: 0 }, 'items'), null);
    assert.equal(undoKeptToast({ undone: 1, kept: 1 }, 'items')?.title, 'Partly undone');
    assert.equal(undoKeptToast({ undone: 0, kept: 2 }, 'items')?.title, "Can't undo");
    assert.match(undoKeptToast({ undone: 0, kept: 1 }, 'chore', 'Vacuum')?.description ?? '', /^Vacuum /);
  });
  it('reports maintenance Undo refusals instead of treating them as done', () => {
    for (const status of ['changed', 'has_attachments', 'expired'] as const) {
      const answer = maintenanceUndoToast({ status });
      assert.equal(answer.undone, false, status);
      assert.equal(answer.title, "Can't undo", status);
      assert.ok(answer.description, status);
    }
    assert.deepEqual(maintenanceUndoToast({ status: 'undone', kept: [] }), { undone: true, title: 'Undone' });
    assert.equal(maintenanceUndoToast({ status: 'already_undone' }).undone, true);
    const kept = maintenanceUndoToast({ status: 'undone', kept: [{ field: 'currentMileage', value: 52000 }] });
    assert.equal(kept.undone, true);
    assert.match(kept.description ?? '', /52,000 miles/);
  });
  it('validates the request', () => {
    assert.deepEqual(parseItemUndos([{ itemId: 'a', merged: false, quantity: 2 }]), [{ itemId: 'a', merged: false, quantity: 2, editStamp: null }]);
    assert.deepEqual(parseItemUndos([{ itemId: 'a', merged: true, quantity: 1, editStamp: '1.5' }]), [{ itemId: 'a', merged: true, quantity: 1, editStamp: '1.5' }]);
    assert.equal(parseItemUndos([{ itemId: 'a', merged: true, quantity: 1, editStamp: 5 }]), null);
    for (const bad of [[], [{ itemId: 'a/b', merged: false, quantity: 1 }], [{ itemId: 'a', merged: 'no', quantity: 1 }], [{ itemId: 'a', merged: false, quantity: 0 }], 'x', Array.from({ length: 21 }, () => ({ itemId: 'a', merged: false, quantity: 1 }))]) {
      assert.equal(parseItemUndos(bad), null);
    }
  });
});

describe('QA-25: several things in one sentence', () => {
  it('splits clauses only when each reads on its own', () => {
    const both = parseQuickAddClauses('milk and eggs, and remind Sam to take out the trash Tuesday', context);
    assert.equal(both?.length, 2);
    assert.ok(both?.[0].kind === 'shopping' && both[0].items.length === 2);
    assert.ok(both?.[1].kind === 'chore' && both[1].assignee?.uid === 'sam' && both[1].task === 'Take out the trash' && both[1].dueDate === '2026-08-04');
    const semi = parseQuickAddClauses('vacuum tomorrow; fed maple', context);
    assert.deepEqual(semi?.map((intent) => intent.kind), ['chore', 'feeding']);
  });
  it('leaves single sentences and plain lists alone', () => {
    assert.equal(parseQuickAddClauses('milk, eggs and bread', context), null);
    assert.equal(parseQuickAddClauses('milk and eggs', context), null);
    assert.equal(parseQuickAddClauses('vacuum tomorrow, and xyzzy nothing', context), null);
  });
  it('logs every pet a feeding names', () => {
    const fed = parseQuickAddClauses('fed Maple and Oreo', context);
    assert.deepEqual(fed?.map((intent) => intent.kind === 'feeding' && intent.pet.id), ['maple', 'oreo']);
  });
  it('blocks a stack that needs a choice it does not ask for', () => {
    assert.equal(batchBlocker([parse('vacuum tomorrow')!], { indexLoading: false, vehicleCount: 0 }), null);
    assert.match(batchBlocker([parse('vacuum tomorrow')!], { indexLoading: true, vehicleCount: 0 }) ?? '', /Loading/);
    const reading = { kind: 'maintenance' as const, title: 'Oil change', mileage: 48_000, target: null };
    assert.match(batchBlocker([reading], { indexLoading: false, vehicleCount: 2 }) ?? '', /vehicle/);
    const ambiguous = { kind: 'chore' as const, task: 'Mop', dueDate: '2026-08-02', assignee: null, repeat: null, assigneeQuery: 'Sam' };
    assert.match(batchBlocker([ambiguous], { indexLoading: false, vehicleCount: 0 }) ?? '', /more than one person/);
  });
  it('never reads a section that failed to load as none', () => {
    const stack = [parse('log oil change 48000 miles')!, parse('vacuum tomorrow')!];
    assert.match(batchBlocker(stack, { indexLoading: false, vehicleCount: 0, failedSections: ['vehicles'] }) ?? '', /Couldn't load your household's vehicles/);
    // A failure the entries do not depend on blocks nothing.
    assert.equal(batchBlocker([parse('vacuum tomorrow')!], { indexLoading: false, vehicleCount: 0, failedSections: ['vehicles'] }), null);
  });
  it('never turns a clause that reads as nothing into feedings for pets it names', () => {
    assert.equal(parseQuickAddClauses('fed Maple; gave Oreo his pill', context), null);
    assert.equal(parseQuickAddClauses('fed Maple and gave Oreo his pill', context), null);
    const listed = parseQuickAddClauses('fed Maple, Oreo and Rex', context);
    assert.deepEqual(listed?.map((intent) => intent.kind === 'feeding' && intent.pet.id), ['maple', 'oreo', 'rex']);
    const clause = parseQuickAddClauses('vacuum tomorrow; fed Maple & Oreo', context);
    assert.deepEqual(clause?.map((intent) => (intent.kind === 'feeding' ? intent.pet.id : intent.kind)), ['chore', 'maple', 'oreo']);
  });
  it('offers one Undo for the shortest window and says what stayed', () => {
    assert.equal(batchUndoOffer([], 2, 0), null);
    const milk = { name: 'Milk', expiresAtMs: 10_000 };
    const oil = { name: 'Oil change', expiresAtMs: 4_000 };
    assert.deepEqual(batchUndoOffer([milk, oil], 2, 0), { durationMs: 4_000, note: null, live: [milk, oil] });
    assert.deepEqual(batchUndoOffer([milk], 3, 0), { durationMs: 10_000, note: 'Undo takes back Milk.', live: [milk] });
    // Windows count from each save: one that ran out while later entries saved is left out.
    assert.deepEqual(batchUndoOffer([milk, oil], 2, 6_000), { durationMs: 4_000, note: 'Undo takes back Milk.', live: [milk] });
    assert.equal(batchUndoOffer([milk, oil], 2, 10_000), null);
    assert.deepEqual(batchUndoToast([{ name: 'Milk', outcome: 'undone' }]), { title: 'Undone', failed: false });
    const partly = batchUndoToast([{ name: 'Milk', outcome: 'undone' }, { name: 'Vacuum', outcome: 'kept', reason: 'It was completed.' }]);
    assert.equal(partly.title, 'Partly undone');
    assert.match(partly.description ?? '', /Vacuum: It was completed\./);
    assert.equal(batchUndoToast([{ name: 'Milk', outcome: 'failed', reason: 'Offline.' }]).title, "Can't undo");
  });
});

describe('QA-24: scan into quick add', () => {
  it('turns a scanned product into a shopping preview for the Grocery list', () => {
    const intent = scannedShoppingIntent('oat milk', context.lists);
    assert.deepEqual(intent, { kind: 'shopping', items: [{ name: 'Oat milk', quantity: 1 }], list: context.lists[0], explicit: true });
    assert.equal(scannedShoppingIntent(null, context.lists), null);
    assert.equal(scannedShoppingIntent('Milk', []), null);
    // The shared destination (QA3-3) when given and still a list; else the first Grocery list.
    const destination = context.lists[context.lists.length - 1];
    assert.equal(scannedShoppingIntent('oat milk', context.lists, destination.id)?.list?.id, destination.id);
    assert.equal(scannedShoppingIntent('oat milk', context.lists, 'gone')?.list?.id, intent?.list?.id);
  });
  it('says a lookup that could not answer is unavailable, never that the product is unknown', () => {
    const found = scanLookupOutcome({ source: 'open_food_facts', productName: 'oat milk' }, context.lists);
    assert.ok('intent' in found && found.intent.items[0].name === 'Oat milk');
    const unavailable = scanLookupOutcome({ source: 'unavailable', productName: null, unavailableReason: 'timeout' }, context.lists);
    assert.ok('message' in unavailable && /took too long/.test(unavailable.message) && !/No product matches/.test(unavailable.message));
    const unknown = scanLookupOutcome({ source: 'none', productName: null }, context.lists);
    assert.ok('message' in unknown && /No product matches/.test(unknown.message));
    const noList = scanLookupOutcome({ source: 'household', productName: 'Milk' }, []);
    assert.ok('message' in noList && /no shopping list/.test(noList.message));
    assert.match(scanLookupErrorMessage({ code: 'rate_limited' }, false) ?? '', /busy/);
    assert.match(scanLookupErrorMessage(new Error('x'), true) ?? '', /not answering/);
    assert.equal(scanLookupErrorMessage(new Error('permission'), false), null);
  });
});

describe('QA-23: the tablet offers its own room first', () => {
  it('ranks the tablet room chores first', () => {
    const chores = [{ id: 'a', title: 'Wipe counters', roomName: 'Bathroom' }, { id: 'b', title: 'Wipe table', roomName: 'Kitchen' }];
    const sections = { home: true, chores: true, shopping: true, pets: true, calendar: true, maintenance: true } as never;
    const labels = (room?: string) => matchLocalIntents('wipe', { pets: [], chores, sections, room }).map((intent) => intent.kind === 'complete' && intent.choreId);
    assert.deepEqual(labels(), ['a', 'b']);
    assert.deepEqual(labels('kitchen'), ['b', 'a']);
  });
});

describe('QA-3 follow-up: shopping verbs flip to chores only on clear day words', () => {
  it('keeps fractions and short weekday words in items', () => {
    const bolts = parse('add 3/8 bolts');
    assert.ok(bolts?.kind === 'shopping' && bolts.items[0].name === '3/8 bolts');
    const sun = parse('buy sun dried tomatoes');
    assert.ok(sun?.kind === 'shopping' && sun.items[0].name === 'Sun dried tomatoes');
    assert.equal(parse('sun dried tomatoes')?.kind, 'shopping');
    const sat = parse('vacuum on sat');
    assert.ok(sat?.kind === 'chore' && sat.dueDate === '2026-08-01');
  });
  it('leaves the e2e AI-fallback sentence to the AI reader', () => {
    assert.equal(parse('could sam deal with the recycling, a tuesdayish job'), null);
    assert.equal(parseQuickAddClauses('could sam deal with the recycling, a tuesdayish job', context), null);
  });
});

describe('QA-2 follow-up: when a grocery guess gives way to search', () => {
  it('only to an exact, non-pantry result', () => {
    assert.equal(exactResultHidesGuess('eggs', [{ label: 'Eggs', group: 'Shopping' }]), true);
    assert.equal(exactResultHidesGuess('milk', [{ label: 'Milk', group: 'Pantry' }]), false);
    assert.equal(exactResultHidesGuess('soap', [{ label: 'Soup', group: 'Shopping' }]), false);
    assert.equal(exactResultHidesGuess('milk', [{ label: 'Oat milk', group: 'Shopping' }]), false);
  });
  it('never guesses a pet, vehicle or asset name', () => {
    for (const text of ['rex', 'maple', 'civic']) assert.equal(parse(text), null, text);
  });
});

describe('palette history is forgotten with the household', () => {
  it('removes one household, or every household at sign-out', () => {
    const values = new Map([['homehub.palette.picks.h1', '{}'], ['homehub.palette.items.h1', '{}'], ['homehub.palette.items.h2', '{}'], ['homehub.appearance', 'x']]);
    const storage = { get length() { return values.size; }, key: (index: number) => [...values.keys()][index] ?? null, removeItem: (key: string) => void values.delete(key) };
    forgetPaletteHistory(storage, 'h1');
    assert.deepEqual([...values.keys()], ['homehub.palette.items.h2', 'homehub.appearance']);
    forgetPaletteHistory(storage, null);
    assert.deepEqual([...values.keys()], ['homehub.appearance']);
  });
});

describe('QA-3: a dated errand stays a chore', () => {
  it('reads every day the chore parser reads, except the weak forms', () => {
    assert.equal(parse('pick up dry cleaning this evening')?.kind, 'chore');
    assert.equal(parse('buy a birthday present on May 3')?.kind, 'chore');
    assert.equal(parse('pick up dry cleaning tomorrow')?.kind, 'chore');
    assert.equal(parse('add 3/8 bolts')?.kind, 'shopping');
    assert.equal(parse('add sun dried tomatoes')?.kind, 'shopping');
    assert.equal(parse('buy weekend snacks')?.kind, 'shopping');
  });
});
