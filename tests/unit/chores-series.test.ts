import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addDaysToKey } from '../../src/lib/chores/dates';
import { cadenceLabel, cadencesByTemplate, choreSeriesKey, laterOccurrenceIds, openThisWeek } from '../../src/lib/chores/series';
import { computeChoreFacts } from '../../src/lib/dashboard/facts';
import { choreStatsByMember } from '../../src/components/household/household-model';
import { computeChoreStats } from '../../src/lib/chores/stats';

// Audit 3 HP3-2, HP3-3, CH3-4, HO3-9: a repeating chore is one series, not 30 generated days.
const TODAY = '2026-08-04'; // a Tuesday
const generated = (template: string, day: string, extra: Record<string, unknown> = {}) => ({
  id: `${template}-kitchen-${day}`,
  task: 'Reset the kitchen',
  templateId: template,
  occurrenceKey: `${template}|kitchen|${day}`,
  roomIds: ['kitchen'],
  dueDate: day,
  originalDueDate: day,
  isCompleted: false,
  assignedToUid: 'alex',
  ...extra,
});
const month = (template: string, from: string, days = 30, extra: Record<string, unknown> = {}) =>
  Array.from({ length: days }, (_, index) => generated(template, addDaysToKey(from, index), extra));
const oneTime = (id: string, day: string, extra: Record<string, unknown> = {}) => ({
  id, task: 'Fold laundry', templateId: 'library-laundry', sourceType: 'template' as const, roomIds: ['kitchen'],
  dueDate: day, originalDueDate: day, isCompleted: false, assignedToUid: 'alex', ...extra,
});

describe('chore series (HP3-2, HP3-3)', () => {
  it('a generated day belongs to its template and rooms; a one-time chore to no series', () => {
    assert.equal(choreSeriesKey(generated('daily', TODAY)), 'daily|kitchen');
    assert.equal(choreSeriesKey(oneTime('laundry', TODAY)), null);
  });

  it('keeps the series day due today or earlier and hides its later days', () => {
    const chores = month('daily', TODAY);
    const hidden = laterOccurrenceIds(chores, TODAY);
    assert.equal(hidden.size, 29);
    assert.equal(hidden.has(`daily-kitchen-${TODAY}`), false);
  });

  it('a series with nothing due yet keeps only its nearest future day', () => {
    const chores = month('weekly', addDaysToKey(TODAY, 3), 4).filter((_, index) => index % 1 === 0);
    const hidden = laterOccurrenceIds(chores, TODAY);
    assert.deepEqual([...hidden].sort(), chores.slice(1).map((chore) => chore.id).sort());
  });

  it('never hides an overdue day, a done day or a one-time chore', () => {
    const chores = [
      generated('daily', addDaysToKey(TODAY, -2)),
      generated('daily', addDaysToKey(TODAY, -1)),
      generated('daily', TODAY, { isCompleted: true }),
      generated('daily', addDaysToKey(TODAY, 1)),
      oneTime('a', addDaysToKey(TODAY, 2)),
      oneTime('b', addDaysToKey(TODAY, 3)),
    ];
    const hidden = laterOccurrenceIds(chores, TODAY);
    assert.deepEqual([...hidden], [`daily-kitchen-${addDaysToKey(TODAY, 1)}`]);
  });

  it('open this week: overdue days each, today, and the next 7 days with a series once', () => {
    const chores = [
      ...month('daily', addDaysToKey(TODAY, -2), 32),
      oneTime('soon', addDaysToKey(TODAY, 5)),
      oneTime('later', addDaysToKey(TODAY, 9)),
    ];
    const open = openThisWeek(chores, TODAY).map((chore) => chore.id);
    // Two overdue days, today's, and the one-time chore in five days (not the one in nine).
    assert.equal(open.length, 4);
    assert.ok(open.includes('soon'));
    assert.ok(!open.includes('later'));
  });

  it('a rotation is counted per person: each person filters first, then collapses', () => {
    const days = month('rota', TODAY, 30).map((chore, index) => ({ ...chore, assignedToUid: index % 2 ? 'sam' : 'alex' }));
    const stats = choreStatsByMember(days, [{ uid: 'alex' }, { uid: 'sam' }], new Date('2026-08-03T00:00:00'), TODAY);
    assert.equal(stats.get('alex')?.open, 1, 'Alex: today');
    assert.equal(stats.get('sam')?.open, 1, 'Sam: tomorrow');
  });

  it('member cards count open this week (HO3-9), not a month of generated days', () => {
    const stats = choreStatsByMember(month('daily', TODAY), [{ uid: 'alex' }], new Date('2026-08-03T00:00:00'), TODAY);
    assert.equal(stats.get('alex')?.open, 1);
    // Without the household's today, every open chore counts (the old behaviour).
    assert.equal(choreStatsByMember(month('daily', TODAY), [{ uid: 'alex' }], new Date('2026-08-03T00:00:00')).get('alex')?.open, 30);
  });
});

describe('cadence tags (HP3-2)', () => {
  it('names each schedule shortly', () => {
    assert.equal(cadenceLabel({ frequency: 'daily', interval: 1 }, TODAY), 'daily');
    assert.equal(cadenceLabel({ frequency: 'daily', interval: 1, dailyOptions: { excludeWeekends: true } }, TODAY), 'weekdays');
    assert.equal(cadenceLabel({ frequency: 'daily', interval: 3 }, TODAY), 'every 3 days');
    assert.equal(cadenceLabel({ frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [1] } }, TODAY), 'weekly');
    assert.equal(cadenceLabel({ frequency: 'biweekly', interval: 2, weeklyOptions: { daysOfWeek: [6] } }, TODAY), 'every 2 weeks');
    assert.equal(cadenceLabel({ frequency: 'monthly', interval: 1 }, TODAY), 'monthly');
    assert.equal(cadenceLabel({ frequency: 'monthly', interval: 3 }, TODAY), 'every 3 months');
    assert.equal(cadenceLabel(null, TODAY), null);
    assert.deepEqual([...cadencesByTemplate([{ id: 'daily', recurrence: { frequency: 'daily', interval: 1 } }, { id: 'none' }], TODAY)], [['daily', 'daily']]);
  });
});

describe('dashboard rooms list a series once (HP3-2)', () => {
  const now = new Date(2026, 7, 4, 12);
  const rooms = [{ id: 'kitchen', name: 'Kitchen' }];
  const viewer = { uid: 'alex', email: 'alex@example.test' };
  const members = [{ id: 'alex', uid: 'alex', displayName: 'Alex', role: 'owner' }];

  it('one line for a daily chore, tagged with its cadence, and nothing coming up from its later days', () => {
    const facts = computeChoreFacts(month('daily', TODAY) as never, rooms, viewer, now, new Set(['daily']), null, members, undefined, new Map([['daily', 'daily']]));
    const kitchen = facts.rooms.find((room) => room.id === 'kitchen')!;
    assert.equal(kitchen.chores.length, 1);
    assert.equal(kitchen.chores[0].dueLabel, 'daily, due today');
    assert.equal(kitchen.dueToday, 1);
    assert.equal(kitchen.upcoming, 0);
    assert.equal(facts.mineNext.length, 1);
  });

  it('a series with nothing due yet is coming up once, at its nearest day', () => {
    const weekly = [generated('weekly', addDaysToKey(TODAY, 2)), generated('weekly', addDaysToKey(TODAY, 9))];
    const facts = computeChoreFacts(weekly as never, rooms, viewer, now, new Set(['weekly']), null, members);
    const kitchen = facts.rooms.find((room) => room.id === 'kitchen')!;
    assert.equal(kitchen.upcoming, 1);
    assert.deepEqual(kitchen.chores.map((chore) => chore.id), [`weekly-kitchen-${addDaysToKey(TODAY, 2)}`]);
  });

  it('a rotation: the room lists today once, and each reader still sees their own next turn (mineNext)', () => {
    const rota = month('rota', TODAY, 6).map((chore, index) => ({ ...chore, assignedToUid: index % 2 ? 'sam' : 'alex' }));
    const people = [...members, { id: 'sam', uid: 'sam', displayName: 'Sam', role: 'member' }];
    const forSam = computeChoreFacts(rota as never, rooms, { uid: 'sam', email: 'sam@example.test' }, now, new Set(['rota']), null, people);
    assert.deepEqual(forSam.rooms.find((room) => room.id === 'kitchen')!.chores.map((chore) => chore.id), [`rota-kitchen-${TODAY}`]);
    assert.deepEqual(forSam.mineNext.map((chore) => chore.id), [`rota-kitchen-${addDaysToKey(TODAY, 1)}`]);
    assert.ok(!forSam.nextUp.some((chore) => chore.id === `rota-kitchen-${addDaysToKey(TODAY, 1)}`), 'the household list stays one line');
    const forAlex = computeChoreFacts(rota as never, rooms, viewer, now, new Set(['rota']), null, people);
    assert.deepEqual(forAlex.mineNext.map((chore) => chore.id), [`rota-kitchen-${TODAY}`]);
  });

  it('missed days stay visible: yesterday is folded into today as missed, never dropped', () => {
    const chores = [generated('daily', addDaysToKey(TODAY, -1)), ...month('daily', TODAY, 5)];
    const facts = computeChoreFacts(chores as never, rooms, viewer, now, new Set(['daily']), null, members);
    assert.equal(facts.missed, 1);
    assert.equal(facts.todayWork?.[0].missed, 1);
  });
});

describe('this week so far (CH3-4)', () => {
  it('a daily chore on a Tuesday is 2 due so far, not 7', () => {
    const week = month('daily', '2026-08-03', 7, { assignedToEmail: 'alex@example.test' })
      .map((chore, index) => (index === 0 ? { ...chore, isCompleted: true, completedAt: '2026-08-03T18:00:00.000Z' } : chore));
    const stats = computeChoreStats(week as never, [{ uid: 'alex', name: 'Alex', email: 'alex@example.test' }], new Date(2026, 7, 4, 12), { today: TODAY });
    const alex = stats.members[0];
    assert.equal(alex.weekAssigned, 2);
    assert.equal(alex.weekAssignedDone, 1);
  });

  it('a later day done early still counts', () => {
    const week = month('daily', '2026-08-03', 7, { assignedToEmail: 'alex@example.test' })
      .map((chore, index) => (index === 5 ? { ...chore, isCompleted: true, completedAt: '2026-08-04T09:00:00.000Z' } : chore));
    const stats = computeChoreStats(week as never, [{ uid: 'alex', name: 'Alex', email: 'alex@example.test' }], new Date(2026, 7, 4, 12), { today: TODAY });
    assert.equal(stats.members[0].weekAssigned, 3);
    assert.equal(stats.members[0].weekAssignedDone, 1);
  });
});
