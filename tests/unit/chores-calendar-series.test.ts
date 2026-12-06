import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dailyTemplateIds, filterEvents, hiddenAsRoutine, type CalendarEvent } from '../../src/lib/chores/calendar';
import { computeChoreStats } from '../../src/lib/chores/stats';
import { addDaysToKey } from '../../src/lib/chores/dates';
import { fairShareMeasures } from '../../src/components/chores/calendar/fair-share-strip';

// Audit 3 CA3-2 (hide routine daily chores in the grids, never an overdue day) and
// CA3-3 (four separate fair-share measures).
const TODAY = '2026-08-04';
const event = (id: string, extra: Partial<CalendarEvent>): CalendarEvent => ({
  id, kind: 'chore', title: 'Reset the kitchen', subtitle: 'Alex', day: TODAY, overdue: false, completed: false, href: '/chores', ...extra,
});

describe('Hide daily chores (CA3-2)', () => {
  const templates = [
    { id: 'daily', recurrence: { frequency: 'daily', interval: 1 } },
    { id: 'weekdays', recurrence: { frequency: 'daily', interval: 1, dailyOptions: { excludeWeekends: true } } },
    { id: 'every-3', recurrence: { frequency: 'daily', interval: 3 } },
    { id: 'weekly', recurrence: { frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [2] } } },
  ];

  it('daily and every-weekday schedules are the routine; others are not', () => {
    assert.deepEqual([...dailyTemplateIds(templates, TODAY)].sort(), ['daily', 'weekdays']);
  });

  it('hides those chores, keeps an overdue day, other chores and other kinds', () => {
    const hide = dailyTemplateIds(templates, TODAY);
    const events = [
      event('today', { templateId: 'daily' }),
      event('planned', { templateId: 'daily', day: addDaysToKey(TODAY, 3), planned: true }),
      event('overdue', { templateId: 'daily', day: addDaysToKey(TODAY, -1), overdue: true }),
      event('weekly', { templateId: 'weekly' }),
      event('one-time', {}),
      event('boiler', { kind: 'maintenance', templateId: 'daily' }),
    ];
    const shown = filterEvents(events, { kinds: new Set(['chore', 'maintenance']), memberUid: null, hideTemplateIds: hide }).map((e) => e.id);
    assert.deepEqual(shown, ['overdue', 'weekly', 'one-time', 'boiler']);
    assert.equal(hiddenAsRoutine(events[2], hide), false, 'an overdue day is never hidden');
    // Off: everything shows, every day it occurs (the grid keeps its cells).
    assert.equal(filterEvents(events, { kinds: new Set(['chore', 'maintenance']), memberUid: null }).length, 6);
  });
});

describe('fair share measures (CA3-3)', () => {
  const chore = (id: string, uid: string, day: string, extra: Record<string, unknown> = {}) => ({
    id, task: id, assignedToUid: uid, dueDate: day, originalDueDate: day, isCompleted: false, ...extra,
  });
  const members = [{ uid: 'alex', name: 'Alex' }, { uid: 'sam', name: 'Sam' }];

  it('workload weighs steps: five big chores are more effort than ten quick ones', () => {
    const big = Array.from({ length: 5 }, (_, i) => chore(`big${i}`, 'alex', TODAY, { subTasks: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'] }));
    const quick = Array.from({ length: 10 }, (_, i) => chore(`quick${i}`, 'sam', TODAY));
    const stats = computeChoreStats([...big, ...quick] as never, members, new Date(2026, 7, 4, 12), { today: TODAY });
    const alex = stats.members.find((m) => m.uid === 'alex')!;
    const sam = stats.members.find((m) => m.uid === 'sam')!;
    // Alex: 5 × (10 + 10×2) = 150; Sam: 10 × 10 = 100.
    assert.equal(alex.weekEffort, 150);
    assert.equal(sam.weekEffort, 100);
    assert.equal(alex.workloadShare, 0.6);
    assert.ok(alex.workloadShare > sam.workloadShare);
    // Separate from completion and contribution: nothing is done yet.
    assert.equal(alex.contributionShare, 0);
    assert.equal(alex.weekAssignedDone, 0);
  });

  it('workload counts the whole week planned, done or not; nobody shares 0', () => {
    const stats = computeChoreStats([chore('later', 'alex', addDaysToKey(TODAY, 3))] as never, members, new Date(2026, 7, 4, 12), { today: TODAY });
    const alex = stats.members.find((m) => m.uid === 'alex')!;
    assert.equal(alex.weekAssigned, 0, 'not due yet');
    assert.equal(alex.workloadShare, 1);
    assert.equal(stats.members.find((m) => m.uid === 'sam')!.workloadShare, 0);
  });
});

describe('Fair share scores follow Show leaderboard (CA3-3, review on #323)', () => {
  const member = { uid: 'alex', name: 'Alex', weekAssigned: 2, weekAssignedDone: 1, contributionShare: 0.5, workloadShare: 0.4, weekPoints: 30, stickers: 0, stickerMode: false } as unknown as Parameters<typeof fairShareMeasures>[0];
  it('shows Points while the leaderboard is on', () => {
    assert.deepEqual(fairShareMeasures(member, true).map(m => m.label), ['Done of theirs', 'Share of what got done', 'Share of the workload', 'Points']);
  });
  it('leaves Points and Stickers out while it is off, keeping the other three', () => {
    assert.deepEqual(fairShareMeasures(member, false).map(m => m.label), ['Done of theirs', 'Share of what got done', 'Share of the workload']);
    assert.deepEqual(fairShareMeasures({ ...member, stickerMode: true }, false).map(m => m.label), ['Done of theirs', 'Share of what got done', 'Share of the workload']);
  });
});
