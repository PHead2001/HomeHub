import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseEveryday, describeEveryday, type EverydayContext, type EverydaySchedule } from '../../src/lib/dashboard/everyday';
import { parseQuickAdd, readAmount, readMinutesAgo, type QuickAddContext, type QuickAddPet } from '../../src/lib/dashboard/quick-add';
import { pantryExpiringAnswer, readCommand } from '../../src/lib/dashboard/command-reading';
import { describeIntent, minutesAgoLabel } from '../../src/lib/dashboard/quick-add-preview';
import { groupPantryBatches, readPantryBatch, type PantryBatch } from '../../src/lib/shopping/pantry-batches';
import { courseKey, eachPet } from '../../src/lib/dashboard/everyday';
import { everydaySchedules } from '../../src/lib/dashboard/everyday-schedules';
import { completionUndoNotice } from '../../src/lib/maintenance/undo-notice';

// QA3-4: everyday sentences read without AI. Names are made up; no real people.
const maple: QuickAddPet = { id: 'p-maple', name: 'Maple', species: 'Dog', portion: { amount: 1, unit: 'Cups' } };
const pixel: QuickAddPet = { id: 'p-pixel', name: 'Pixel', species: 'Cat', portion: { amount: 1, unit: 'Cans' } };
const oreo: QuickAddPet = { id: 'p-oreo', name: 'Oreo', species: 'Dog' };
const pets = [maple, pixel, oreo];

const batch = (id: string, name: string, packages: number, extra: Partial<PantryBatch> = {}): PantryBatch => ({
  id, name, nameKey: name.toLowerCase(), location: 'fridge', unit: 'items', packages, packageSize: null, expiryDate: null, barcode: null,
  packageText: null, legacy: false, needsRepair: false, repairAmount: null, updatedAtMs: null, ...extra,
} as PantryBatch);

const schedule = (key: string, name: string, ownerName: string, ownerWords: string[] = [ownerName]): EverydaySchedule<string> => ({ key, name, ownerName, ownerWords, target: key });

const context = (overrides: Partial<EverydayContext<string>> = {}): EverydayContext<string> => ({
  pets,
  courses: [
    { id: 'c-flea', petId: 'p-pixel', name: 'Flea treatment', dosage: '1 pipette' },
    { id: 'c-apoquel', petId: 'p-maple', name: 'Apoquel', dosage: '1 tablet' },
    { id: 'c-heart', petId: 'p-maple', name: 'Heartworm chew', dosage: '1 chew' },
  ],
  schedules: [
    schedule('hvac:air', 'Replace air filter', 'Central HVAC', ['Central HVAC', 'Hallway', 'hvac']),
    schedule('furnace:filter', 'Replace filter', 'Furnace'),
    schedule('fridge:filter', 'Replace filter', 'Fridge', ['Fridge', 'Kitchen']),
    schedule('civic:oil', 'Oil change', 'Civic', ['Civic', 'Honda', 'car']),
  ],
  pantry: groupPantryBatches([batch('b1', 'Yogurt', 1), batch('b2', 'Greek yogurt', 3), batch('b3', 'Oat milk', 2)]),
  ...overrides,
});

const quickContext: QuickAddContext = {
  now: new Date(2026, 11, 9, 15, 0, 0),
  viewer: { uid: 'u1', email: 'one@example.test' },
  members: [{ uid: 'u1', name: 'Alex' }],
  pets,
  lists: [{ id: 'l1', name: 'Groceries', type: 'Grocery' }],
};

describe('QA3-4: care entries', () => {
  it('reads walked, brushed, bathed and groomed with a pet', () => {
    for (const [text, activity] of [['Walked Maple', 'Walk'], ['brushed Pixel', 'Brushing'], ['bathed Oreo', 'Bath'], ['I just groomed Maple', 'Grooming'], ['we walked maple.', 'Walk']] as const) {
      const read = parseEveryday(text, context());
      assert.equal(read?.kind, 'care', text);
      assert.equal(read?.kind === 'care' && read.activity, activity, text);
    }
  });
  it('reads "took … for a walk" and "gave … a bath"', () => {
    const walk = parseEveryday('took Maple for a walk', context());
    assert.deepEqual(walk?.kind === 'care' && [walk.activity, walk.pets.map((pet) => pet.id)], ['Walk', ['p-maple']]);
    const bath = parseEveryday('gave Oreo a bath', context());
    assert.deepEqual(bath?.kind === 'care' && [bath.activity, bath.pets.map((pet) => pet.id)], ['Bath', ['p-oreo']]);
  });
  it('logs every pet named, or every pet of a kind, and keeps the rest as notes', () => {
    const both = parseEveryday('walked Maple and Oreo for 30 minutes', context());
    assert.ok(both?.kind === 'care');
    assert.deepEqual(both.pets.map((pet) => pet.id), ['p-maple', 'p-oreo']);
    assert.equal(both.notes, 'for 30 minutes');
    const dogs = parseEveryday('walked the dogs', context());
    assert.deepEqual(dogs?.kind === 'care' && dogs.pets.map((pet) => pet.id), ['p-maple', 'p-oreo']);
    assert.equal(dogs?.kind === 'care' && dogs.notes, '');
  });
  it('describes the entry for its result row', () => {
    assert.equal(describeEveryday(parseEveryday('walked Maple', context())!).title, 'Log a walk for Maple');
  });
  it('never reads a plan, a negation, a reminder or a walk with no pet as done', () => {
    for (const text of ["haven't walked Maple", 'remind me to walk Maple', 'walk Maple tomorrow', 'walked to the store', 'walked Rex', 'took the bins out']) {
      assert.equal(parseEveryday(text, context()), null, text);
    }
  });
  it('never swallows a second action as notes', () => {
    for (const text of ['walked Maple and add milk to groceries', 'walked Maple, fed Pixel', 'walked Maple and fed Pixel', 'walked Maple; then vacuum', 'used the last yogurt and add milk']) {
      assert.equal(parseEveryday(text, context()), null, text);
    }
    // A list of pets or of parts is still one action.
    assert.equal(parseEveryday('walked Maple and Oreo', context())?.kind, 'care');
  });
  it('is no longer a grocery guess (it was one before QA3-4)', () => {
    assert.equal(parseQuickAdd('brushed Pixel', quickContext), null);
    assert.equal(parseQuickAdd('walked Maple', quickContext), null);
  });
});

describe('QA3-4: feeding with an earlier time', () => {
  it('reads "N minutes ago" and never takes its number as the amount', () => {
    const fed = parseQuickAdd('Fed Pixel 20 minutes ago', quickContext);
    assert.ok(fed?.kind === 'feeding');
    assert.equal(fed.pet.id, 'p-pixel');
    assert.equal(fed.minutesAgo, 20);
    assert.equal(fed.amount, null);
    assert.equal(describeIntent(fed, null).detail.endsWith('20 min ago'), true);
  });
  it('keeps a typed portion next to the time', () => {
    const fed = parseQuickAdd('fed Pixel 1 can an hour ago', quickContext);
    assert.ok(fed?.kind === 'feeding');
    assert.deepEqual([fed.amount, fed.unit, fed.minutesAgo], [1, 'Cans', 60]);
  });
  it('reads words, hours and half an hour', () => {
    assert.equal(readMinutesAgo('fed maple half an hour ago')?.minutes, 30);
    assert.equal(readMinutesAgo('fed maple two hours ago')?.minutes, 120);
    assert.equal(readMinutesAgo('fed maple 1.5 hours ago')?.minutes, 90);
    assert.equal(readMinutesAgo('fed maple 15 min ago')?.minutes, 15);
    assert.equal(minutesAgoLabel(90), '1 h 30 min ago');
  });
  it('leaves a plain feeding at now, and never reads more than two days back', () => {
    const now = parseQuickAdd('fed Pixel', quickContext);
    assert.ok(now?.kind === 'feeding');
    assert.equal(now.minutesAgo, undefined);
    assert.equal(readMinutesAgo('fed maple 3000 minutes ago'), null);
    assert.equal(readMinutesAgo('fed maple in 20 minutes'), null);
  });
  it('gives each pet of a list the same earlier time', () => {
    const fed = parseQuickAdd('fed Maple and Oreo 20 minutes ago', quickContext);
    assert.ok(fed?.kind === 'feeding');
    assert.equal(fed.minutesAgo, 20);
    assert.deepEqual(fed.alsoPets?.map((pet) => pet.id), ['p-oreo']);
  });
});

describe('QA3-4: doses', () => {
  it('gives the pet its only course when no medication is named', () => {
    const read = parseEveryday('gave Pixel his dose', context());
    assert.ok(read?.kind === 'dose');
    assert.deepEqual(read.courses.map((course) => course.id), ['c-flea']);
  });
  it('matches the medication words to a course', () => {
    const flea = parseEveryday('gave Pixel his flea dose', context());
    assert.deepEqual(flea?.kind === 'dose' && flea.courses.map((course) => course.id), ['c-flea']);
    const heart = parseEveryday('dosed Maple heartworm', context());
    assert.deepEqual(heart?.kind === 'dose' && heart.courses.map((course) => course.id), ['c-heart']);
  });
  it('keeps every active course when several fit, so the preview asks which', () => {
    const read = parseEveryday('gave Maple her meds', context());
    assert.deepEqual(read?.kind === 'dose' && read.courses.map((course) => course.id), ['c-apoquel', 'c-heart']);
  });
  it('reads nothing for an unknown medication, a person, two pets, no course or unread courses', () => {
    assert.equal(parseEveryday('gave Maple a treat', context()), null);
    assert.equal(parseEveryday('gave Sam the keys', context()), null);
    assert.equal(parseEveryday('gave Maple and Pixel their pills', context()), null);
    assert.equal(parseEveryday('gave Oreo his pill', context()), null);
    assert.equal(parseEveryday('gave Pixel his flea dose', context({ courses: null })), null);
  });
  it('reads "gave … a bath" as care, never as a dose', () => {
    assert.equal(parseEveryday('gave Maple a bath', context())?.kind, 'care');
  });
});

describe('QA3-4: amounts and units on shopping adds', () => {
  const items = (text: string) => {
    const read = parseQuickAdd(text, quickContext);
    assert.ok(read?.kind === 'shopping', text);
    return read.items;
  };
  it('reads counted units as packages of one unit', () => {
    assert.deepEqual(items('Add two gallons of milk'), [{ name: 'Milk', quantity: 2, size: 1, sizeUnit: 'gallon' }]);
    assert.deepEqual(items('add 1 gallon milk'), [{ name: 'Milk', quantity: 1, size: 1, sizeUnit: 'gallon' }]);
    assert.deepEqual(items('add a half gallon of cream'), [{ name: 'Cream', quantity: 1, size: 1, sizeUnit: 'half gallon' }]);
  });
  it('reads a weight as one package of that size', () => {
    assert.deepEqual(items('add 3 lb chicken'), [{ name: 'Chicken', quantity: 1, size: 3, sizeUnit: 'lb' }]);
    assert.deepEqual(items('buy 500 g of coffee'), [{ name: 'Coffee', quantity: 1, size: 500, sizeUnit: 'g' }]);
  });
  it('reads containers and counts in words as the quantity', () => {
    assert.deepEqual(items('add two cartons of eggs'), [{ name: 'Eggs', quantity: 2 }]);
    assert.deepEqual(items('add three apples and two pears'), [{ name: 'Apples', quantity: 3 }, { name: 'Pears', quantity: 2 }]);
    assert.deepEqual(items('add a pack of gum'), [{ name: 'Gum', quantity: 1 }]);
  });
  it('keeps the Shopping parser for digits and leaves names alone', () => {
    assert.deepEqual(items('add 2 bread'), [{ name: 'Bread', quantity: 2 }]);
    assert.deepEqual(items('add a banana'), [{ name: 'A banana', quantity: 1 }]);
    assert.deepEqual(items('add one direction poster'), [{ name: 'One direction poster', quantity: 1 }]);
    assert.equal(readAmount('milk'), null);
  });
  it('shows the unit in the preview', () => {
    const read = parseQuickAdd('Add two gallons of milk', quickContext)!;
    assert.equal(describeIntent(read, null).title, 'Add 2 × Milk (1 gallon)');
  });
});

describe('QA3-4: a scheduled maintenance item', () => {
  it('finds the schedule whose name holds every word', () => {
    const read = parseEveryday('Replaced the air filter', context());
    assert.ok(read?.kind === 'service');
    assert.deepEqual(read.schedules.map((entry) => entry.key), ['hvac:air']);
    assert.equal(describeEveryday(read).title, 'Log service: Replace air filter');
  });
  it('uses the asset or vehicle name to tell schedules apart', () => {
    const furnace = parseEveryday('changed the furnace filter', context());
    assert.deepEqual(furnace?.kind === 'service' && furnace.schedules.map((entry) => entry.key), ['furnace:filter']);
    const kitchen = parseEveryday('replaced the kitchen filter', context());
    assert.deepEqual(kitchen?.kind === 'service' && kitchen.schedules.map((entry) => entry.key), ['fridge:filter']);
  });
  it('keeps every schedule that fits a bare name, so the preview asks which', () => {
    const read = parseEveryday('replaced the filter', context());
    assert.ok(read?.kind === 'service');
    assert.deepEqual(read.schedules.map((entry) => entry.key).sort(), ['fridge:filter', 'furnace:filter', 'hvac:air']);
  });
  it('reads an odometer reading', () => {
    const read = parseEveryday('changed the oil at 48,200', context());
    assert.ok(read?.kind === 'service');
    assert.deepEqual([read.schedules.map((entry) => entry.key), read.mileage], [['civic:oil'], 48200]);
  });
  it('reads nothing for work no schedule names, or for work still to do', () => {
    assert.equal(parseEveryday('replaced the battery', context()), null);
    assert.equal(parseEveryday('replace the air filter tomorrow', context()), null);
    assert.equal(parseEveryday('replaced the air filter', context({ schedules: [] })), null);
  });
  it('is no grocery guess', () => {
    assert.equal(parseQuickAdd('Replaced the air filter', quickContext), null);
  });
});

describe('QA3-4: chores still read as before', () => {
  it('reads "Vacuum tomorrow" as a chore due tomorrow', () => {
    const read = parseQuickAdd('Vacuum tomorrow', quickContext);
    assert.ok(read?.kind === 'chore');
    assert.deepEqual([read.task, read.dueDate], ['Vacuum', '2026-12-10']);
    assert.equal(parseEveryday('Vacuum tomorrow', context()), null);
  });
});

describe('QA3-4: using up pantry stock', () => {
  it('reads "the last" as Out of this and "a" as Used one', () => {
    const last = parseEveryday('Used the last yogurt', context());
    assert.ok(last?.kind === 'pantry');
    assert.deepEqual([last.all, last.products.map((product) => product.name)], [true, ['Yogurt']]);
    assert.equal(describeEveryday(last).title, 'Out of Yogurt');
    const one = parseEveryday('used a greek yogurt', context());
    assert.deepEqual(one?.kind === 'pantry' && [one.all, one.products.map((product) => product.name)], [false, ['Greek yogurt']]);
  });
  it('asks when a word fits several products and none exactly', () => {
    const read = parseEveryday('finished the milk', context({ pantry: groupPantryBatches([batch('m1', 'Oat milk', 1), batch('m2', 'Whole milk', 1)]) }));
    assert.deepEqual(read?.kind === 'pantry' && read.products.map((product) => product.name), ['Oat milk', 'Whole milk']);
  });
  it('reads nothing for a product the pantry lacks, a pronoun, or an unread pantry', () => {
    assert.equal(parseEveryday('used the last bagel', context()), null);
    assert.equal(parseEveryday('used it', context()), null);
    assert.equal(parseEveryday('used the last yogurt', context({ pantry: null })), null);
  });
  it('is no grocery guess', () => {
    assert.equal(parseQuickAdd('Used the last yogurt', quickContext), null);
  });
});

describe('QA3-4: a message to the house', () => {
  it('reads the quick messages and "tell everyone …"', () => {
    assert.deepEqual(parseEveryday('Dinner is ready', context()), { kind: 'message', message: 'Dinner is ready.' });
    assert.deepEqual(parseEveryday("lunch's ready!", context()), { kind: 'message', message: 'Lunch is ready.' });
    assert.deepEqual(parseEveryday('tell everyone the car is here', context()), { kind: 'message', message: 'The car is here.' });
    assert.deepEqual(parseEveryday("I'm heading out", context()), { kind: 'message', message: "I'm heading out." });
  });
  it('never reads a question about dinner as a message', () => {
    assert.equal(readCommand('Is dinner ready?', { members: [], pets, lists: [] }).kind, 'question');
    assert.equal(parseEveryday('is dinner ready', context()), null);
    assert.equal(parseEveryday('dinner is at 6', context()), null);
  });
  it('is never a grocery or chore guess for a member who may not send one', () => {
    for (const text of ['Dinner is ready', 'tell everyone the car is here', 'gave Maple a bath']) {
      assert.equal(parseQuickAdd(text, quickContext), null, text);
    }
  });
});

describe("QA3-4: what's expiring", () => {
  const reading = (text: string) => readCommand(text, { members: [], pets, lists: [{ id: 'l1', name: 'Groceries' }] });
  it('is a pantry question with the window the question names', () => {
    const week = reading("What's expiring this week?");
    assert.ok(week.kind === 'question');
    assert.deepEqual([week.topic, week.withinDays], ['pantry', 7]);
    const food = reading('what food is going bad?');
    assert.deepEqual(food.kind === 'question' && [food.topic, food.withinDays], ['pantry', 3]);
    const today = reading('anything expiring today?');
    assert.deepEqual(today.kind === 'question' && [today.topic, today.withinDays], ['pantry', 0]);
  });
  it('answers from the pantry, soonest first, with expired items counted apart', () => {
    const batches = [
      batch('y', 'Yogurt', 1, { expiryDate: '2026-12-10' }),
      batch('m', 'Milk', 2, { expiryDate: '2026-12-14' }),
      batch('c', 'Cheese', 1, { expiryDate: '2026-12-30' }),
      batch('s', 'Sour cream', 1, { expiryDate: '2026-12-07' }),
      batch('e', 'Eggs', 0, { expiryDate: '2026-12-10' }),
    ];
    const answer = pantryExpiringAnswer(batches, '2026-12-09', 7, 'America/Chicago');
    assert.equal(answer.title, '2 items expiring this week · 1 expired');
    assert.equal(answer.detail, 'Sour cream expired, Yogurt tomorrow, Milk in 5 days');
    assert.equal(pantryExpiringAnswer([], '2026-12-09', 7).title, 'Nothing expiring this week');
    assert.equal(pantryExpiringAnswer(null, '2026-12-09', 7).title, "Couldn't read the pantry");
  });
});

describe('QA3-4 review (Codex on #368)', () => {
  it('keeps the pets already logged when a later pet is refused', async () => {
    const written: string[] = [];
    const { done, failed } = await eachPet([maple, oreo, maple], async (pet) => {
      if (pet.id === 'p-oreo') throw new Error('That pet no longer exists.');
      written.push(pet.id);
      return `op-${pet.id}`;
    });
    assert.deepEqual(written, ['p-maple']);
    assert.deepEqual(done.map((entry) => entry.result), ['op-p-maple']);
    assert.deepEqual(failed.map((entry) => entry.pet.id), ['p-oreo']);
  });

  it('offers no schedule when the assets or the vehicles could not be read', () => {
    const asset = { id: 'hvac', name: 'Furnace', status: 'active', schedules: [{ id: 's1', mode: 'scheduled', scheduleName: 'Replace filter', frequencyType: 'months', intervalValue: 3, nextDueDate: '2026-08-01' }] };
    const vehicle = { id: 'suv', nickname: 'SUV', status: 'active', serviceSchedules: [{ id: 'v1', mode: 'scheduled', serviceName: 'Cabin filter', intervalMonths: 12, nextDueDate: '2026-09-01' }] };
    assert.deepEqual(everydaySchedules([asset], [vehicle]).map((entry) => entry.name), ['Replace filter', 'Cabin filter']);
    assert.deepEqual(everydaySchedules(null, [vehicle]), []);
    assert.deepEqual(everydaySchedules([asset], null), []);
    // "replaced filter" then never resolves to the one schedule that loaded.
    const onlyVehicle = context({ schedules: everydaySchedules(null, [vehicle]).map((entry) => ({ ...entry, target: entry.key })) });
    assert.equal(parseEveryday('replaced the filter', onlyVehicle), null);
  });

  it('says when a Mark done Undo is refused, and that the service stays logged', () => {
    assert.deepEqual(completionUndoNotice({ status: 'undone', kept: [] }, 'Replace filter', ''), { title: 'Undone', description: 'Replace filter is no longer marked done.', undone: true });
    assert.equal(completionUndoNotice({ status: 'expired' }, 'Replace filter', '')?.description, 'The time to undo has passed.');
    assert.equal(completionUndoNotice({ status: 'superseded' }, 'Replace filter', '')?.undone, false);
    assert.equal(completionUndoNotice({ status: 'has_attachments' }, 'Replace filter', '')?.title, "Can't undo");
    assert.equal(completionUndoNotice({ status: 'already_undone' }, 'Replace filter', ''), null);
  });
});

describe('QA3-4 review, second round (Codex on #368)', () => {
  it('names the shelf when one product is stocked in two places (4866094687)', () => {
    const pantry = groupPantryBatches([batch('f', 'Milk', 2, { location: 'Fridge' }), batch('z', 'Milk', 2, { location: 'Freezer' })]);
    const read = parseEveryday('used a milk', context({ pantry }));
    assert.ok(read?.kind === 'pantry');
    assert.equal(read.products.length, 2);
    assert.match(describeEveryday(read).detail, /Milk \(Fridge\).*Milk \(Freezer\)|Milk \(Freezer\).*Milk \(Fridge\)/);
  });
  it('reads a legacy expiry timestamp as the household day (4866094679)', () => {
    const london = readPantryBatch('y', { name: 'Yogurt', quantity: 1, unit: 'items', location: 'Fridge', expiryDate: '2026-12-10T00:00:00.000Z' }, 'Europe/London');
    assert.equal(london.expiryDate, '2026-12-10');
    assert.equal(pantryExpiringAnswer([london], '2026-12-10', 3, 'Europe/London').title, '1 item expiring in the next 3 days');
  });
});

describe('QA3-4 review, Codex on #369', () => {
  it('never logs care for a pet the sentence excludes (4866190894)', () => {
    for (const text of ['walked Maple, not Oreo', 'walked the dogs except Oreo', "walked Maple but didn't walk Oreo", 'walked Maple without Oreo']) {
      assert.equal(parseEveryday(text, context()), null, text);
    }
  });
  it('keeps to the shelf a sentence names (4866190905)', () => {
    const pantry = groupPantryBatches([batch('f', 'Yogurt', 2, { location: 'Fridge' }), batch('z', 'Yogurt', 2, { location: 'Freezer' })]);
    const fridge = parseEveryday('used the last yogurt from the fridge', context({ pantry }));
    assert.ok(fridge?.kind === 'pantry');
    assert.deepEqual(fridge.products.map((product) => product.location), ['Fridge']);
    assert.equal(parseEveryday('used a yogurt from the pantry', context({ pantry })), null);
    const either = parseEveryday('used a yogurt', context({ pantry }));
    assert.equal(either?.kind === 'pantry' && either.products.length, 2);
  });
  it('keys a course by pet and course (4866190910)', () => {
    assert.notEqual(courseKey('p-maple', 'legacy-flea'), courseKey('p-pixel', 'legacy-flea'));
  });
});
