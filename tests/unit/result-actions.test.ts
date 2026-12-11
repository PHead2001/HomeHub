import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actionFocus, portionText, resultActions, type DueCourse, type IndexEntry, type ResultContext } from '../../src/lib/dashboard/result-actions';
import type { EverydaySchedule } from '../../src/lib/dashboard/everyday';
import type { QuickAddPet } from '../../src/lib/dashboard/quick-add';
import { readCommand } from '../../src/lib/dashboard/command-reading';
import { groupPantryBatches, type PantryBatch } from '../../src/lib/shopping/pantry-batches';

// QA3-5: search results you can act on. Names are made up.
const maple: QuickAddPet = { id: 'maple', name: 'Maple', species: 'Dog', portion: { amount: 1.5, unit: 'Cups' } };
const pixel: QuickAddPet = { id: 'pixel', name: 'Pixel', species: 'Cat', portion: { amount: 1, unit: 'Cans' } };

const entry = (id: string, label: string, group: IndexEntry['group'], extra: Partial<IndexEntry> = {}): IndexEntry => ({ id, label, group, href: `/${id}`, ...extra });
const petMaple = entry('pet-maple', 'Maple', 'Pets', { href: '/pets/maple' });
const petPixel = entry('pet-pixel', 'Pixel', 'Pets', { href: '/pets/pixel' });
const hvac = entry('asset-hvac', 'Main HVAC System', 'Maintenance', { href: '/maintenance?asset=hvac', specs: 'Carrier Comfort 16 · Use 16 x 25 filters.' });
const suv = entry('vehicle-suv', 'Family SUV', 'Maintenance', { href: '/maintenance?vehicle=suv' });
const yogurtPantry = entry('pantry-y', 'Greek yogurt', 'Pantry', { href: '/shopping?tab=inventory' });
const milkItem = entry('item-l1-m', 'Milk', 'Shopping', { detail: 'Weekly Groceries', hitId: 'm', href: '/shopping?list=l1' });
const milkPantry = entry('pantry-m', 'Milk', 'Pantry');
const groceries = entry('list-l1', 'Weekly Groceries', 'Shopping');

const batch = (id: string, name: string, packages: number, expiryDate: string | null, location = 'Fridge'): PantryBatch => ({
  id, name, nameKey: name.toLowerCase(), location, unit: 'items', packages, packageSize: null, expiryDate, barcode: null,
  packageText: null, legacy: false, needsRepair: false, repairAmount: null, updatedAtMs: null,
} as PantryBatch);

const schedule = (key: string, name: string, ownerId: string): EverydaySchedule<string> => ({ key, name, ownerName: 'x', ownerWords: [], target: key, ownerId });

const context = (overrides: Partial<ResultContext<string>> = {}): ResultContext<string> => ({
  pets: [maple, pixel],
  canLogPets: true,
  courses: [
    { id: 'c1', petId: 'pixel', name: 'Flea treatment', dosage: '1 pipette', due: 'Today 8:00 AM' },
    { id: 'c2', petId: 'pixel', name: 'Ear drops', dosage: '', due: null },
  ] satisfies DueCourse[],
  schedules: [schedule('hvac:filter', 'Replace air filter', 'asset-hvac'), schedule('dish:filter', 'Clean filter', 'asset-dish')],
  pantry: groupPantryBatches([batch('y1', 'Greek yogurt', 3, '2026-08-04'), batch('m1', 'Milk', 1, null)]),
  canUsePantry: true,
  entries: [petMaple, petPixel, hvac, suv, yogurtPantry, milkItem, milkPantry, groceries],
  today: '2026-08-01',
  timeZone: 'America/Chicago',
  ...overrides,
});
const labels = (found: IndexEntry, ctx = context()) => resultActions(found, ctx).map((action) => action.label);

describe('QA3-5: which result offers actions', () => {
  it('is the best result when every typed word starts one of its name words', () => {
    assert.equal(actionFocus([petPixel], 'pixel'), petPixel);
    assert.equal(actionFocus([petPixel], 'pix'), petPixel);
    assert.equal(actionFocus([hvac], 'hvac'), hvac);
    assert.equal(actionFocus([yogurtPantry], 'greek yog'), yogurtPantry);
  });
  it('is nothing for a list, a chore, a room, a loose match or no result', () => {
    assert.equal(actionFocus([groceries], 'groceries'), null);
    assert.equal(actionFocus([entry('chore-1', 'Vacuum', 'Chores')], 'vacuum'), null);
    assert.equal(actionFocus([entry('room-1', 'Kitchen', 'Rooms')], 'kitchen'), null);
    assert.equal(actionFocus([hvac], 'hvac filter'), null);
    assert.equal(actionFocus([], 'pixel'), null);
    assert.equal(actionFocus([petPixel], '  '), null);
  });
});

describe('QA3-5: a pet', () => {
  it('offers Feed with the portion, the due dose, Log a walk, the last feeding and the profile', () => {
    assert.deepEqual(labels(petPixel), ['Feed Pixel (1 can)', 'Give Flea treatment (1 pipette)', 'Log a walk for Pixel', 'When was Pixel last fed?', "Open Pixel's profile"]);
    const dose = resultActions(petPixel, context()).find((action) => action.act.kind === 'dose');
    assert.equal(dose?.detail, 'Due Today 8:00 AM');
    assert.deepEqual(labels(petMaple), ['Feed Maple (1.5 cups)', 'Log a walk for Maple', 'When was Maple last fed?', "Open Maple's profile"]);
  });
  it('offers no writes without pets.addLogs, and no dose when the courses were not read', () => {
    assert.deepEqual(labels(petPixel, context({ canLogPets: false })), ['When was Pixel last fed?', "Open Pixel's profile"]);
    assert.ok(!labels(petPixel, context({ courses: null })).some((label) => label.startsWith('Give')));
  });
  it('asks a question the palette answers as a feeding question', () => {
    const ask = resultActions(petPixel, context()).find((action) => action.act.kind === 'ask');
    assert.ok(ask?.act.kind === 'ask');
    const reading = readCommand(ask.act.text, { members: [], pets: [pixel], lists: [] });
    assert.ok(reading.kind === 'question' && reading.topic === 'feeding');
    assert.deepEqual(reading.pets.map((pet) => pet.id), ['pixel']);
  });
  it('reads portions in words', () => {
    assert.equal(portionText({ amount: 2, unit: 'Cans' }), '2 cans');
    assert.equal(portionText(undefined), null);
  });
});

describe('QA3-5: an asset or vehicle', () => {
  it('offers Mark done for its own schedules, then its history with its specs', () => {
    const actions = resultActions(hvac, context());
    assert.deepEqual(actions.map((action) => action.label), ['Mark done: Replace air filter', 'Service history and specs']);
    assert.equal(actions[1].detail, 'Carrier Comfort 16 · Use 16 x 25 filters.');
    assert.deepEqual(actions[1].act, { kind: 'open', href: '/maintenance?asset=hvac' });
  });
  it('offers only the history when the member may not mark it done', () => {
    assert.deepEqual(labels(hvac, context({ schedules: [] })), ['Service history and specs']);
    assert.deepEqual(labels(suv), ['Service history']);
  });
});

describe('QA3-5: a product', () => {
  it('shows pantry stock with Used one, and the lists it is on', () => {
    const actions = resultActions(milkPantry, context());
    assert.deepEqual(actions.map((action) => [action.label, action.detail]), [
      ['Used one Milk', '1 in the fridge'],
      ['Milk is on Weekly Groceries', undefined],
    ]);
    assert.deepEqual(resultActions(yogurtPantry, context())[0].detail, '3 in the fridge · expires in 3 days');
  });
  it('shows the stock without Used one for a member without shopping.edit', () => {
    assert.deepEqual(labels(milkItem, context({ canUsePantry: false })), ['Milk in the pantry']);
  });
  it('offers nothing it cannot back: an unread pantry, or a product nowhere else', () => {
    assert.deepEqual(labels(milkItem, context({ pantry: null })), []);
    assert.deepEqual(labels(entry('pantry-r', 'Jasmine rice', 'Pantry'), context()), []);
  });
});
