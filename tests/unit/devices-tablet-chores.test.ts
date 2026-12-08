import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PREVIEW_LIMITS, SECTION_LIMITS, computeChoreFacts, withLastDone, type ChoreEntry, type DashboardFacts } from '../../src/lib/dashboard/facts';
import type { ChoreRecord } from '../../src/lib/chores/dates';
import { computeChoreStats } from '../../src/lib/chores/stats';
import { streakTileModel, type WeekMember } from '../../src/lib/dashboard/streaks';
import {
  choreGroups,
  doneReward,
  lastDoneLabel,
  openChoreEntry,
  rewardLine,
  settledSteps,
  shownSteps,
  stepTapAction,
  stepsLabel,
  tabletRoomOf,
  weekStrip,
} from '../../src/lib/devices/tablet-sections';

// Chores on the wall tablet (audit 3 CH3-1, CH3-5, CH3-6, CH3-8; docs/modules/devices/README.md,
// "Tablet shell"): the section facts' details (steps, notes, rooms, worth), the grouping with the
// tablet's room first, what a step tap sends, the "This week" strip and the "+N" after Done.

const zone = 'America/Chicago';
const now = new Date('2026-08-05T17:00:00Z'); // Wednesday noon in Chicago
const today = '2026-08-05';
const tomorrow = '2026-08-06';
const viewer = { uid: '', email: '' };
const rooms = [{ id: 'kitchen', name: 'Kitchen' }, { id: 'hall', name: 'Hall' }, { id: 'garage', name: 'Garage' }];
const members = [
  { id: 'sam', uid: 'sam', displayName: 'Sam', role: 'member', status: 'active' },
  { id: 'mia', uid: 'mia', displayName: 'Mia', role: 'child', status: 'active' },
];

const open = (id: string, fields: Record<string, unknown> = {}) => ({
  id, task: `Task ${id}`, dueDate: today, originalDueDate: today, isCompleted: false, roomIds: [], subTasks: [], completedSubTasks: [], ...fields,
});

const choreDocs = [
  open('dishes', { task: 'Unload the dishwasher', roomIds: ['kitchen'], subTasks: ['Top rack', 'Bottom rack', 'Cutlery'], completedSubTasks: ['Cutlery'], notes: '  Plates go up high.  ', templateId: 'tpl-dishes' }),
  open('counters', { roomIds: ['kitchen', 'hall'] }),
  open('shoes', { roomIds: ['hall'] }),
  open('bins', { roomIds: ['garage'], dueDate: '2026-08-03', originalDueDate: '2026-08-03' }),
  open('mine', { roomIds: ['hall'], createdByUid: 'sam', sourceType: 'temporary' }),
  open('tomorrow-1', { roomIds: ['kitchen'], dueDate: tomorrow, originalDueDate: tomorrow }),
  open('tomorrow-2', { roomIds: ['garage'], dueDate: tomorrow, originalDueDate: tomorrow }),
  // No date: listed only in its room (never in today's work or the week's list).
  open('undated', { roomIds: ['garage'], dueDate: '', originalDueDate: '', subTasks: ['Sweep', 'Tidy'], notes: 'Whenever.' }),
];

const section = computeChoreFacts(choreDocs, rooms, viewer, now, new Set(), zone, members, SECTION_LIMITS);
const facts: DashboardFacts = { chores: section };
const entry = (id: string) => [...(section.todayWork ?? []), ...(section.upcoming ?? [])].find((chore) => chore.id === id)!;

describe('section facts carry the details a tablet row and sheet need (CH3-1, CH3-8)', () => {
  it('steps in order with their ticks, trimmed notes, every room bucket and the library chore', () => {
    const dishes = entry('dishes');
    assert.deepEqual(dishes.details?.steps, [{ name: 'Top rack', done: false }, { name: 'Bottom rack', done: false }, { name: 'Cutlery', done: true }]);
    assert.equal(dishes.details?.notes, 'Plates go up high.');
    assert.equal(dishes.details?.templateId, 'tpl-dishes');
    assert.deepEqual(entry('counters').details?.roomIds, ['kitchen', 'hall']);
    assert.deepEqual(entry('shoes').details?.roomIds, ['hall']);
  });

  it('worth is the shared point rule for a completion today: base, 2 a step, on time only when not overdue', () => {
    assert.equal(entry('dishes').details?.worth, 10 + 3 * 2 + 5);
    assert.equal(entry('bins').details?.worth, 10, 'overdue: no on-time bonus');
    assert.equal(entry('mine').details?.noPointsFor, 'sam', 'a one-time chore its maker completes earns nothing (CH-20)');
    assert.equal(entry('dishes').details?.noPointsFor, undefined);
  });

  it('the dashboard previews (and the house snapshot saved from them) never carry details', () => {
    const preview = computeChoreFacts(choreDocs, rooms, viewer, now, new Set(), zone, members, PREVIEW_LIMITS);
    for (const chore of [...(preview.todayWork ?? []), ...preview.nextUp, ...preview.mineNext]) assert.equal(chore.details, undefined, chore.id);
  });

  it('counts every open chore due tomorrow', () => {
    assert.equal(section.tomorrowTotal, 2);
  });

  it('who did it last: the latest completion of the series, by name, on the household day', () => {
    const completed = [
      { id: 'dishes-old', templateId: 'tpl-dishes', isCompleted: true, completedByUid: 'sam', completedAt: '2026-08-03T15:00:00.000Z' },
      { id: 'dishes-older', templateId: 'tpl-dishes', isCompleted: true, completedByUid: 'mia', completedAt: '2026-08-01T15:00:00.000Z' },
      // Late evening in Chicago is still the 4th there, though it is the 5th in UTC.
      { id: 'other', templateId: 'tpl-other', isCompleted: true, completedByName: 'Max', completedAt: '2026-08-05T03:00:00.000Z' },
    ] as unknown as ChoreRecord[];
    const filled = withLastDone(section, completed, (uid) => ({ sam: 'Sam', mia: 'Mia' } as Record<string, string>)[uid], zone);
    const dishes = filled.todayWork!.find((chore) => chore.id === 'dishes')!;
    assert.deepEqual(dishes.details?.lastDone, { by: 'Sam', day: '2026-08-03' });
    assert.equal(filled.todayWork!.find((chore) => chore.id === 'shoes')!.details?.lastDone, undefined);
    assert.equal(lastDoneLabel({ by: 'Sam', day: '2026-08-03' }, today), 'Sam · Mon, Aug 3');
    assert.equal(lastDoneLabel({ by: 'Sam', day: '2026-08-04' }, today), 'Sam · yesterday');
    assert.equal(lastDoneLabel({ by: null, day: today }, today), 'Done · today');
  });
});

describe('the sheet finds every open chore a tablet lists (CH3-8, Codex 4844315047)', () => {
  it('an undated chore in a room view opens its sheet, with its steps and notes', () => {
    assert.equal(entry('undated'), undefined, 'not in today\'s work or the week\'s list');
    const garage = section.rooms.find((room) => room.id === 'garage')!;
    const row = garage.chores.find((chore) => chore.id === 'undated')!;
    assert.deepEqual(row.details?.steps, [{ name: 'Sweep', done: false }, { name: 'Tidy', done: false }], 'the room row has its steps');
    const opened = openChoreEntry(facts, 'undated')!;
    assert.equal(opened.details?.notes, 'Whenever.');
    assert.equal(opened.room, 'Garage');
    assert.equal(opened.due, 'none');
    // Not due: Done is not offered and the last step is only recorded.
    assert.deepEqual(stepTapAction({ ...opened, details: { ...opened.details!, steps: [{ name: 'Sweep', done: true }, { name: 'Tidy', done: false }] } }, 'Tidy', false), { capability: 'chores.steps.tick', done: true });
  });

  it('a listed chore comes from the lists; an unknown or completed id opens nothing; previews never carry room details', () => {
    assert.equal(openChoreEntry(facts, 'dishes'), entry('dishes'));
    assert.equal(openChoreEntry(facts, 'nope'), null);
    const preview = computeChoreFacts(choreDocs, rooms, viewer, now, new Set(), zone, members, PREVIEW_LIMITS);
    for (const room of preview.rooms) for (const chore of room.chores) assert.equal(chore.details, undefined, chore.id);
    assert.equal(openChoreEntry({ chores: preview }, 'undated'), null);
  });
});

describe("today's work with this tablet's room first (CH3-6)", () => {
  it('matches the tablet room by name, ignoring case and spaces', () => {
    assert.deepEqual(tabletRoomOf(facts, ' kitchen '), { id: 'kitchen', name: 'Kitchen' });
    assert.equal(tabletRoomOf(facts, 'Attic'), null);
    assert.equal(tabletRoomOf(facts, ''), null);
  });

  it('this room first (a chore in two rooms included), the rest elsewhere with overdue ones urgent, and tomorrow counted', () => {
    const groups = choreGroups(facts, 'Kitchen')!;
    assert.deepEqual(groups.here?.work.map((chore) => chore.id).sort(), ['counters', 'dishes']);
    assert.deepEqual(groups.elsewhere.map((chore) => chore.id).sort(), ['bins', 'mine', 'shoes']);
    assert.deepEqual(groups.urgent.map((chore) => chore.id), ['bins']);
    assert.equal(groups.tomorrow, 2);
    const hall = choreGroups(facts, 'Hall')!;
    assert.deepEqual(hall.here?.work.map((chore) => chore.id).sort(), ['counters', 'mine', 'shoes']);
  });

  it('a tablet whose room matches no room lists everything, as before', () => {
    const groups = choreGroups(facts, 'Attic')!;
    assert.equal(groups.here, null);
    assert.equal(groups.elsewhere.length, section.todayWork!.length);
  });
});

describe('steps on the tablet (CH3-1)', () => {
  it('"0/3 steps" on a row; nothing for a chore without steps', () => {
    assert.equal(stepsLabel(entry('dishes')), '1/3 steps');
    assert.equal(stepsLabel(entry('shoes')), null);
  });

  it('a tap ticks or unticks one step; the last open step of a due chore completes it (CH-33)', () => {
    const dishes = entry('dishes');
    assert.deepEqual(stepTapAction(dishes, 'Top rack', false), { capability: 'chores.steps.tick', done: true });
    assert.deepEqual(stepTapAction(dishes, 'Cutlery', true), { capability: 'chores.steps.tick', done: false });
    const lastOpen: ChoreEntry = { ...dishes, details: { ...dishes.details!, steps: dishes.details!.steps.map((step) => ({ ...step, done: step.name !== 'Bottom rack' })) } };
    assert.deepEqual(stepTapAction(lastOpen, 'Bottom rack', false), { capability: 'chores.complete' });
    // Not due yet (CH-2): the step is only recorded.
    assert.deepEqual(stepTapAction({ ...lastOpen, due: 'later' }, 'Bottom rack', false), { capability: 'chores.steps.tick', done: true });
  });

  it('a step changed here shows as asked until the live chore confirms it, then the live chore wins (Codex 4844315017)', () => {
    const live = [{ name: 'A', done: false }, { name: 'B', done: false }];
    const pending = { A: { want: true, from: false } };
    // On its way: shown ticked, not yet settled.
    assert.deepEqual(shownSteps(live, pending), [{ name: 'A', done: true }, { name: 'B', done: false }]);
    assert.deepEqual(settledSteps(live, pending), []);
    // The write lands: settled, so the override is retired.
    const landed = [{ name: 'A', done: true }, { name: 'B', done: false }];
    assert.deepEqual(settledSteps(landed, pending), ['A']);
    // Once retired, a phone unticking it shows at once (the old override would have shown it ticked again).
    const afterPhone = [{ name: 'A', done: false }, { name: 'B', done: false }];
    assert.deepEqual(shownSteps(afterPhone, {}), afterPhone);
    // A step that is gone retires its override too.
    assert.deepEqual(settledSteps([{ name: 'B', done: false }], pending), ['A']);
  });

  it('the last-step decision counts this tablet\'s own changes still on their way, offline too (Codex 4844315037)', () => {
    const dishes = entry('dishes'); // Top rack, Bottom rack open; Cutlery done
    const pending = { 'Top rack': { want: true, from: false } }; // queued offline
    const steps = shownSteps(dishes.details!.steps, pending);
    const shown: ChoreEntry = { ...dishes, details: { ...dishes.details!, steps } };
    assert.deepEqual(stepTapAction(shown, 'Bottom rack', false), { capability: 'chores.complete' }, 'the second open step is the last one as shown');
    assert.deepEqual(stepTapAction(dishes, 'Bottom rack', false), { capability: 'chores.steps.tick', done: true }, 'the live entry alone would only tick it');
  });
});

describe('"This week" and the reward after Done (CH3-5)', () => {
  const member = (uid: string, fields: Partial<WeekMember> = {}): WeekMember => ({ uid, name: uid, points: 0, stickers: 0, stickerMode: false, streak: 0, todayPoints: 0, ...fields });
  const withStreaks = (members: WeekMember[], hidden = false): DashboardFacts => ({
    ...facts,
    streaks: { top: [], running: 0, longest: 0, weekCompleted: 0, household: 0, todayPoints: 0, members },
    ...(hidden ? { streaksHidden: true } : {}),
  });

  it("today's household progress always; members only while the leaderboard shows", () => {
    assert.deepEqual(weekStrip(withStreaks([member('sam')]))?.progress, { done: section.todayDone, total: section.todayTotal });
    assert.equal(weekStrip(withStreaks([member('sam')]))?.members?.length, 1);
    assert.equal(weekStrip(withStreaks([member('sam')], true))?.members, null);
    assert.equal(weekStrip(facts)?.members, null);
    assert.equal(weekStrip({}), null);
  });

  it('the stats give each member their week, streak and today\'s points', () => {
    const done = { id: 'd', task: 'd', isCompleted: true, completedByUid: 'sam', subTasks: ['a'], dueDate: today, originalDueDate: today, completedAt: '2026-08-05T15:00:00.000Z' } as unknown as ChoreRecord;
    const model = streakTileModel(computeChoreStats([done], [{ uid: 'sam', name: 'Sam', role: 'member' }, { uid: 'mia', name: 'Mia', role: 'child' }], now, { timeZone: zone }));
    const sam = model.members.find((entry) => entry.uid === 'sam')!;
    assert.equal(sam.points, 17);
    assert.equal(sam.todayPoints, 17);
    assert.equal(model.members.find((entry) => entry.uid === 'mia')!.stickerMode, true);
  });

  it('"+N for Sam": the worth, never past the daily cap, nothing for a self-made chore, a sticker for a child', () => {
    const strip = weekStrip(withStreaks([member('sam', { todayPoints: 20 }), member('max', { todayPoints: 95 }), member('mia', { stickerMode: true })]));
    assert.deepEqual(doneReward(entry('dishes'), 'sam', strip), { kind: 'points', points: 21 });
    assert.deepEqual(doneReward(entry('dishes'), 'max', strip), { kind: 'points', points: 5 }, 'the daily cap of 100');
    assert.deepEqual(doneReward(entry('mine'), 'sam', strip), { kind: 'none' });
    assert.deepEqual(doneReward(entry('dishes'), 'mia', strip), { kind: 'sticker' });
    // CH3-7: a chore added at face level on a tablet earns nobody anything, not even a sticker.
    const tabletAdded = { ...entry('dishes'), details: { ...entry('dishes').details!, noReward: true } };
    assert.deepEqual(doneReward(tabletAdded, 'sam', strip), { kind: 'none' });
    assert.deepEqual(doneReward(tabletAdded, 'mia', strip), { kind: 'none' });
    assert.deepEqual(doneReward(entry('dishes'), 'sam', weekStrip(withStreaks([member('sam')], true))), { kind: 'none' }, 'leaderboard off: no numbers');
    assert.equal(rewardLine({ kind: 'points', points: 12 }, 'Sam'), '+12 for Sam');
    assert.equal(rewardLine({ kind: 'sticker' }, 'Mia'), 'A sticker for Mia');
    assert.equal(rewardLine({ kind: 'none' }, 'Sam'), 'Done, Sam!');
  });
});
