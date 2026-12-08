import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { localMinutes } from '../../functions/src/shared/calendar';
import { timeOfMinutes } from '../../src/lib/pets/schedule-parser';
import { computePetFacts } from '../../src/lib/dashboard/facts';
import { tabletPetCard, tabletPetColumns } from '../../src/lib/devices/tablet-sections';
import type { MedicationDue } from '../../src/lib/pets/care';

// PE3-4: the wall tablet's Pets view is photo cards in a stable grid (docs/modules/devices/README.md,
// "Device actions: pets"): photo or species art, today's meals, last fed and next meal, the
// medication chips, Log feeding / Fed ✓, Care and History; a pet that needs attention is
// highlighted in place, never moved.

const zone = 'America/Chicago';
const now = new Date('2026-08-01T17:00:00Z'); // noon in Chicago
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const read = (path: string) => readFileSync(path, 'utf8');
const noMeds = { dues: [] as MedicationDue[], failed: false };
const overdueDose: MedicationDue = { medication: 'Apoquel', dosage: '1 tablet', due: minutesAgo(24 * 60), dueDay: '2026-07-31', days: -1, state: 'overdue', label: 'Overdue by 1 day' };

describe('the grid: two columns up to four pets, three from five (PE3-4)', () => {
  it('is 2 x 2 for four pets and three columns from five', () => {
    assert.deepEqual([0, 1, 2, 3, 4].map(tabletPetColumns), [2, 2, 2, 2, 2]);
    assert.deepEqual([5, 6, 7, 9, 12].map(tabletPetColumns), [3, 3, 3, 3, 3]);
  });

  it('keeps the facts order (by name) whatever needs attention: the view never sorts the cards', () => {
    const facts = computePetFacts(
      [
        { id: 'b', name: 'Bruno', type: 'Dog', feedingsPerDay: 2 },
        { id: 'a', name: 'Ace', type: 'Cat', feedingsPerDay: 2 },
      ],
      { a: [{ date: minutesAgo(10) }, { date: minutesAgo(20) }], b: [] },
      now,
      zone,
    );
    assert.deepEqual(facts.pets.map((pet) => pet.id), ['a', 'b']);
    const views = read('src/components/devices/tablet-views.tsx');
    const grid = views.slice(views.indexOf('function PetsView()'));
    assert.match(grid, /\{pets\?\.map\(\(pet\) => <TabletPetCard key=\{pet\.id\}/);
    assert.doesNotMatch(grid, /\.sort\(|toSorted\(/, 'no reordering by state');
    assert.match(grid, /columns === 3 \? 'grid-cols-3' : 'grid-cols-2'/);
  });
});

describe('the facts carry what a card needs (photo hint, today as numbers, the next-meal hint)', () => {
  it('a legacy pet with a daily goal', () => {
    const [maple] = computePetFacts(
      [{ id: 'maple', name: 'Maple', type: 'Other', dataAiHint: ' golden dog ', photoUrl: '', foodSchedule: '1 cup morning and evening', feedingsPerDay: 2 }],
      { maple: [{ date: minutesAgo(50), loggedByName: 'Mia' }] },
      now,
      zone,
    ).pets;
    assert.equal(maple.dataAiHint, 'golden dog');
    assert.equal(maple.photoUrl, undefined, 'no photo: the species art is drawn');
    assert.deepEqual(maple.today, { fed: 1, planned: 2, complete: false });
    assert.equal(maple.nextMealHint, 'Next meal: evening');
  });

  it('a pet with meal times counts slots fed, not feedings', () => {
    const minutes = localMinutes(now, zone);
    const due = { id: 'dinner', name: 'Dinner', time: timeOfMinutes(minutes - 30), amount: 0.5, unit: 'Cans' };
    const breakfast = { id: 'breakfast', name: 'Breakfast', time: timeOfMinutes(minutes - 240), amount: 0.5, unit: 'Cans' };
    const [rex] = computePetFacts(
      [{ id: 'rex', name: 'Rex', type: 'Dog', mealPlan: { slots: [breakfast, due], effectiveFrom: '2026-01-01' } }],
      { rex: [{ date: minutesAgo(235), slotId: 'breakfast', loggedByName: 'Sam' }] },
      now,
      zone,
    ).pets;
    assert.deepEqual(rex.today, { fed: 1, planned: 2, complete: false });
    assert.equal(rex.needsMeal, true);
    assert.equal(rex.nextMealHint, undefined, 'a slot pet uses its meal line');
  });

  it('an unread history claims nothing', () => {
    const [pixel] = computePetFacts([{ id: 'pixel', name: 'Pixel', type: 'Cat', dataAiHint: 'tabby cat' }], {}, now, zone).pets;
    assert.equal(pixel.fed, null);
    assert.equal(pixel.today, undefined);
    assert.equal(pixel.dataAiHint, 'tabby cat');
  });
});

describe('one card (tabletPetCard)', () => {
  const legacy = (logs: unknown[], fields: Record<string, unknown> = {}) => computePetFacts(
    [{ id: 'maple', name: 'Maple', type: 'Dog', foodSchedule: '1 cup morning and evening', feedingsPerDay: 2, ...fields }],
    { maple: logs as never },
    now,
    zone,
  ).pets[0];

  it('"1 of 2 meals logged", "Fed 50 min ago by Mia", the next meal and the ring', () => {
    const card = tabletPetCard(legacy([{ date: minutesAgo(50), loggedByName: 'Mia' }]), noMeds);
    assert.equal(card.meals, '1 of 2 meals logged');
    assert.equal(card.lastFed, 'Fed 50 min ago by Mia');
    assert.equal(card.nextMeal, 'Next meal: evening');
    assert.deepEqual(card.ring, { fed: 1, planned: 2, progress: 0.5, complete: false });
    assert.equal(card.fedDone, false);
    assert.equal(card.attention, null, 'a legacy pet is never "due" (D-P3)');
  });

  it('every meal logged reads Fed ✓ (a tap still logs and the server asks "Feed again?")', () => {
    const card = tabletPetCard(legacy([{ date: minutesAgo(30), loggedByName: 'Mia' }, { date: minutesAgo(300), loggedByName: 'Sam' }]), noMeds);
    assert.equal(card.meals, '2 of 2 meals logged');
    assert.equal(card.fedDone, true);
    assert.equal(card.ring?.complete, true);
    const views = read('src/components/devices/tablet-views.tsx');
    assert.match(views, /view\.fedDone\s*\?\s*<span className="whitespace-nowrap">Fed <span aria-hidden className="text-success">✓<\/span><\/span>/);
    assert.match(views, /: <><UtensilsCrossed aria-hidden className="h-6 w-6 shrink-0" \/> <span className="whitespace-nowrap">Log feeding<\/span><\/>/);
    // Fed ✓ is not disabled: only an unknown history or a pending save disables it.
    assert.match(views, /disabled=\{!feed \|\| action\.saving\}\s*onClick=\{\(\) => void run\(\)\}/);
  });

  it('one meal reads "meal"', () => {
    assert.equal(tabletPetCard(legacy([], { feedingsPerDay: 1, foodSchedule: 'once daily' }), noMeds).meals, '0 of 1 meal logged');
  });

  it('without a daily goal one fact line says the count and who fed (PE3-3): no separate last-fed line, no ring', () => {
    const card = tabletPetCard(legacy([{ date: now, loggedByName: 'Mia Kid' }], { feedingsPerDay: null, foodSchedule: 'a pinch of flakes' }), noMeds);
    assert.equal(card.meals, 'Fed once today, just now by Mia Kid');
    assert.equal(card.lastFed, null);
    assert.equal(card.ring, null);
  });

  it('a meal due now is highlighted with its words; the next-meal line does not repeat it', () => {
    const minutes = localMinutes(now, zone);
    const pet = computePetFacts(
      [{ id: 'rex', name: 'Rex', type: 'Dog', mealPlan: { slots: [{ id: 'dinner', name: 'Dinner', time: timeOfMinutes(minutes - 30), amount: 0.5, unit: 'Cans' }], effectiveFrom: '2026-01-01' } }],
      { rex: [] },
      now,
      zone,
    ).pets[0];
    const card = tabletPetCard(pet, noMeds);
    assert.equal(card.attention?.kind, 'meal');
    assert.match(card.attention!.label, /^Dinner due /);
    assert.equal(card.nextMeal, null);
    assert.equal(card.meals, '0 of 1 meal logged');
  });

  it('an overdue dose and a due meal: the medication badge, and the due meal still under it (Codex #352)', () => {
    const minutes = localMinutes(now, zone);
    const pet = computePetFacts(
      [{ id: 'rex', name: 'Rex', type: 'Dog', mealPlan: { slots: [{ id: 'dinner', name: 'Dinner', time: timeOfMinutes(minutes - 30), amount: 0.5, unit: 'Cans' }], effectiveFrom: '2026-01-01' } }],
      { rex: [] },
      now,
      zone,
    ).pets[0];
    const card = tabletPetCard(pet, { dues: [overdueDose], failed: false });
    assert.equal(card.attention?.kind, 'medication');
    assert.match(card.nextMeal ?? '', /^Dinner due /);
  });

  it('an overdue dose is the most urgent; a failed medication read makes no claim', () => {
    const pet = legacy([]);
    assert.deepEqual(tabletPetCard(pet, { dues: [overdueDose], failed: false }).attention, { kind: 'medication', label: 'Apoquel: overdue by 1 day' });
    assert.equal(tabletPetCard(pet, { dues: [overdueDose], failed: true }).attention, null);
    assert.equal(tabletPetCard(pet, { dues: [{ ...overdueDose, state: 'due', label: 'Due today' }], failed: false }).attention, null, 'due today is a chip, not an alarm');
  });

  it('an unknown history: the unavailable line only, no ring, no attention, no Fed ✓', () => {
    const pet = computePetFacts([{ id: 'p', name: 'P', type: 'Cat' }], {}, now, zone).pets[0];
    const card = tabletPetCard({ ...pet, needsMeal: true, mealLine: 'Dinner due 6:00 pm' }, noMeds);
    assert.equal(card.meals, 'Feeding status is unavailable right now.');
    assert.deepEqual([card.lastFed, card.ring, card.attention, card.fedDone], [null, null, null, false]);
  });
});

describe('the card reuses the existing device actions and keeps the photo a plain picture', () => {
  const views = read('src/components/devices/tablet-views.tsx');
  const card = views.slice(views.indexOf('function TabletPetCard('), views.indexOf('function TabletFeedEarlier('));

  it('feeds through the shared feed hook, cares through pets.care.add, gives doses through the sheet', () => {
    assert.match(card, /useFeedAction\(pet\.id, pet\.name/);
    assert.match(card, /onCare\(pet\)/);
    assert.match(card, /<TabletMedicationChips medication=\{medication\} onGive=\{\(courseId\) => onOpen\(pet, \{ dose: courseId \}\)\} \/>/);
    // Three columns: the chips take the card's full width (a chip's status is never cut, PE-16a).
    assert.match(card, /\{roomy && chips\}/);
    assert.match(card, /\{!roomy && chips\}/);
    assert.match(card, /onOpen\(pet, \{ tab: 'history' \}\)/);
    // No new writes: the card names no capability and calls no runAction of its own.
    assert.doesNotMatch(card, /capability:|runAction\(/);
  });

  it('the photo or species art, with no gesture, menu, drag or callout', () => {
    assert.match(card, /<PetPhoto name=\{pet\.name\} type=\{pet\.type\} hint=\{pet\.dataAiHint\} photoUrl=\{pet\.photoUrl\}/);
    const photo = card.slice(card.indexOf('tablet-pet-avatar-'), card.indexOf('<PetPhoto'));
    assert.match(photo, /onContextMenu=\{\(event\) => event\.preventDefault\(\)\}/);
    assert.match(photo, /draggable=\{false\}/);
    assert.doesNotMatch(photo, /onClick|onPointerDown|useFeedPress/);
    assert.match(card, /select-none self-start overflow-hidden rounded-xl \[-webkit-touch-callout:none\] \[&_img\]:pointer-events-none/);
  });

  it('highlights in place: a ring and a worded badge with an icon, never colour alone', () => {
    assert.match(card, /data-attention=\{view\.attention\?\.kind\}/);
    assert.match(card, /ring-4 ring-destructive\/70' : 'ring-4 ring-warning\/80'/);
    assert.match(card, /<AttentionIcon aria-hidden/);
    assert.match(card, /\{view\.attention\.label\}/);
  });

  it('the medication reader is read once per card, for its chips and its highlight', () => {
    assert.match(card, /const medication = useTabletPetMedication\(pet\.id\);\s*const view = tabletPetCard\(pet, medication\);/);
    const sheet = read('src/components/devices/tablet-pet-sheet.tsx');
    // The chip's name is never truncated away on a narrow card: the status wraps under it.
    assert.match(sheet, /<MedicationChips dues=\{medication\.dues\} max=\{2\} wrap /);
    assert.match(read('src/components/pets/medication-chip.tsx'), /wrap\s*\? <span className="min-w-0 break-words font-semibold" data-testid="chip-name">/);
    assert.match(sheet, /export function useTabletPetMedication\(petId: string\)/);
    assert.match(sheet, /return \{ dues: medication\.dues, failed: Boolean\(medication\.error\), loading: medication\.loading \};/);
  });
});
