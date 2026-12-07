import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { computeChoreFacts, SECTION_LIMITS, type ChoreEntry, type DashboardFacts, type MaintenanceItem } from '../../src/lib/dashboard/facts';
import { calendarTimeline, choresFinished, FINISHED_NEXT } from '../../src/lib/devices/tablet-sections';
import { defaultSections } from '../../src/lib/devices/settings';
import { ribbonNames } from '../../src/lib/chores/ribbon-names';

// Audit 3, Home and Chores on the wall tablet: HP3-1 (one clock), CH3-2 (the finished
// Chores view), CH3-3 (the ribbon's names and copy) and CA3-1 (one date-sorted Calendar).

const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

const chore = (id: string, days: number | null, extra: Partial<ChoreEntry> = {}): ChoreEntry => ({
  id, task: id, dueLabel: '', overdue: days !== null && days < 0, mine: false, assigneeKey: '',
  due: days === null ? 'none' : days < 0 ? 'overdue' : days === 0 ? 'today' : 'later', days, ...extra,
});
const item = (label: string, days: number | null, extra: Partial<MaintenanceItem> = {}): MaintenanceItem => ({
  label, kind: 'asset', climate: false, days, status: 'upcoming', trigger: 'date', statusLabel: 'Upcoming', snoozed: false,
  detail: '', overdue: days !== null && days < 0, dueSoon: false, href: '/maintenance', ...extra,
});
const choreFacts = (over: Partial<NonNullable<DashboardFacts['chores']>> = {}): NonNullable<DashboardFacts['chores']> => ({
  mineOpen: 0, mineOverdue: 0, mineDueToday: 0, todayTotal: 0, todayDone: 0, overdueTotal: 0, rooms: [], nextUp: [], mineNext: [], ...over,
});

describe('CA3-1: the tablet Calendar is one date-sorted timeline', () => {
  it('sorts chores and maintenance together by the date they show; a snoozed reminder sits at its shown date', () => {
    const facts: DashboardFacts = {
      chores: choreFacts({ upcoming: [chore('dishes', 0), chore('vacuum', 2), chore('mop', 5)] }),
      // Maintenance's urgency order: due soon first, then snoozed, then upcoming.
      maintenance: { climateAssets: 0, overdue: 0, dueSoon: 1, needsAttention: 0, next: null, vehicleDue: false, climateDue: false, vehicles: 0, items: [
        item('Smoke alarms', 4, { dueSoon: true }),
        item('Replace air filter', 3, { snoozed: true, statusLabel: 'Snoozed' }),
        item('Clean gutters', 9),
      ] },
    };
    const groups = calendarTimeline(facts, defaultSections());
    assert.deepEqual(groups.map((group) => group.key), ['today', 'upcoming']);
    const labels = groups.flatMap((group) => group.entries.map((entry) => (entry.kind === 'chore' ? entry.chore.task : entry.item.label)));
    assert.deepEqual(labels, ['dishes', 'vacuum', 'Replace air filter', 'Smoke alarms', 'mop', 'Clean gutters']);
    const days = groups.flatMap((group) => group.entries.map((entry) => entry.days ?? Infinity));
    assert.deepEqual(days, [...days].sort((a, b) => a - b), 'never out of date order');
  });

  it('puts past-due and over-mileage work under Overdue, undated last, and keeps chores first on a tie', () => {
    const facts: DashboardFacts = {
      chores: choreFacts({ upcoming: [chore('late chore', -2), chore('tie chore', 1)] }),
      maintenance: { climateAssets: 0, overdue: 2, dueSoon: 0, needsAttention: 0, next: null, vehicleDue: true, climateDue: false, vehicles: 1, items: [
        // Over its mileage, with its date still ahead: overdue work, ordered by its date inside Overdue.
        item('Oil change', 6, { overdue: true, trigger: 'mileage', kind: 'vehicle' }),
        item('Late filter', -5),
        item('Tie service', 1),
      ] },
    };
    const groups = calendarTimeline(facts, defaultSections());
    assert.deepEqual(groups.map((group) => [group.key, group.label]), [['overdue', 'Overdue'], ['upcoming', 'Upcoming']]);
    const names = (key: string) => groups.find((group) => group.key === key)!.entries.map((entry) => (entry.kind === 'chore' ? entry.chore.task : entry.item.label));
    assert.deepEqual(names('overdue'), ['Late filter', 'late chore', 'Oil change']);
    assert.deepEqual(names('upcoming'), ['tie chore', 'Tie service']);
  });

  it('follows the sections that are on and is empty with nothing dated', () => {
    const facts: DashboardFacts = { chores: choreFacts({ upcoming: [chore('a', 1)] }) };
    assert.equal(calendarTimeline(facts, { ...defaultSections(), chores: false }).length, 0);
    assert.equal(calendarTimeline({}, defaultSections()).length, 0);
  });

  it('chore facts carry the whole days to the due day', () => {
    const now = new Date('2026-08-01T17:00:00Z');
    const facts = computeChoreFacts([
      { id: 'a', task: 'A', dueDate: '2026-08-03', originalDueDate: '2026-08-03', isCompleted: false },
      { id: 'b', task: 'B', dueDate: '2026-07-30', originalDueDate: '2026-07-30', isCompleted: false },
    ], [], { uid: '', email: '' }, now, new Set(), 'America/Chicago', [], SECTION_LIMITS);
    assert.deepEqual(facts.upcoming?.map((entry) => [entry.id, entry.days]), [['b', -2], ['a', 2]]);
  });
});

describe('CH3-2: the tablet Chores view once today is done', () => {
  const now = new Date('2026-08-01T17:00:00Z'); // noon in Chicago
  const members = [{ id: 'sam', uid: 'sam', displayName: 'Sam Rivera', role: 'member', status: 'active' }];

  it('lists who did what today, latest first, by member name (never an email)', () => {
    const facts = computeChoreFacts([
      { id: 'dishes', task: 'Dishes', dueDate: '2026-08-01', originalDueDate: '2026-08-01', isCompleted: true, completedAt: '2026-08-01T14:00:00.000Z', completedByUid: 'sam', roomIds: ['kitchen'] },
      { id: 'trash', task: 'Trash', dueDate: '2026-08-01', originalDueDate: '2026-08-01', isCompleted: true, completedAt: '2026-08-01T16:00:00.000Z', completedByEmail: 'nobody@example.test', completedByName: 'Guest Helper' },
      { id: 'yesterday', task: 'Old', dueDate: '2026-07-31', originalDueDate: '2026-07-31', isCompleted: true, completedAt: '2026-07-31T16:00:00.000Z', completedByUid: 'sam' },
    ], [{ id: 'kitchen', name: 'Kitchen' }], { uid: '', email: '' }, now, new Set(), 'America/Chicago', members, SECTION_LIMITS);
    assert.deepEqual(facts.doneToday, [
      { id: 'trash', task: 'Trash', by: 'Guest Helper', room: 'Around the house' },
      { id: 'dishes', task: 'Dishes', by: 'Sam Rivera', room: 'Kitchen' },
    ]);
  });

  it('shows the count, points, streak and tomorrow\'s chores when today was done', () => {
    const finished = choresFinished({
      chores: choreFacts({ todayTotal: 2, todayDone: 2, doneToday: [{ id: 'a', task: 'A', by: 'Sam' }], upcoming: [chore('n1', 1), chore('n2', 2), chore('n3', 1)] }),
      streaks: { top: [], running: 0, longest: 0, weekCompleted: 4, household: 3, todayPoints: 25 },
    })!;
    assert.equal(finished.scheduled, true);
    assert.equal(finished.completed, 2);
    assert.equal(finished.points, 25);
    assert.equal(finished.streak, 3);
    assert.equal(finished.nextLabel, 'Coming up tomorrow');
    assert.deepEqual(finished.next.map((entry) => entry.id), ['n1', 'n3']);
  });

  it('with nothing tomorrow lists the next three; nothing scheduled earns no streak; a hidden leaderboard hides points', () => {
    const upcoming = [chore('n1', 3), chore('n2', 4), chore('n3', 5), chore('n4', 6)];
    const streaks = { top: [], running: 0, longest: 0, weekCompleted: 0, household: 5, todayPoints: 0 };
    const idle = choresFinished({ chores: choreFacts({ upcoming }), streaks })!;
    assert.equal(idle.scheduled, false);
    assert.equal(idle.streak, null, 'a day with nothing scheduled is not a completion');
    assert.equal(idle.nextLabel, 'Coming up next');
    assert.equal(idle.next.length, FINISHED_NEXT);
    const hidden = choresFinished({ chores: choreFacts({ todayTotal: 1, todayDone: 1 }), streaks, streaksHidden: true })!;
    assert.equal(hidden.points, null);
    assert.equal(hidden.streak, null);
    assert.equal(choresFinished({}), null);
  });

  it('celebrates only on the change to all done, with the shared once-a-day key', () => {
    const views = read('src/components/devices/tablet-views.tsx');
    assert.match(views, /before === null || open === null || before === 0 || open > 0/, 'a view opened on a finished day does not celebrate');
    assert.match(views, /houseCleanReady\(state, chores\)/);
    assert.match(views, /houseCleanStorageKey\(householdId, householdToday\(household\?\.timeZone\)\)/);
  });
});

describe('CH3-3: the leaderboard ribbon', () => {
  it('shows first names, and full names when two members share one', () => {
    const names = ribbonNames([
      { uid: 'a', name: 'Morgan Adebayo-Lindqvist' },
      { uid: 'b', name: 'Sam Lee' },
      { uid: 'c', name: 'Sam Ortiz' },
      { uid: 'd', name: 'Kid' },
    ]);
    assert.deepEqual([...names.values()], ['Morgan', 'Sam Lee', 'Sam Ortiz', 'Kid']);
  });

  it('says "21 pts" on screen and "21 points" to a screen reader, and the streak as one phrase', () => {
    const ribbon = read('src/components/chores/leaderboard-ribbon.tsx');
    assert.match(ribbon, /<span aria-hidden>\{member\.weekPoints\}<span[^>]*>\{' '\}pts<\/span><\/span>/);
    assert.match(ribbon, /className="sr-only select-none">\{`\$\{member\.weekPoints\} \$\{member\.weekPoints === 1 \? 'point' : 'points'\}`\}/);
    assert.match(ribbon, /className="sr-only select-none">\{`\$\{member\.streak\}-day streak`\}/);
    assert.doesNotMatch(ribbon, /> points<\/span>/);
  });
});

describe('HP3-1: one clock on the wall tablet', () => {
  it('the top bar and the subtitle share the minute-boundary clock', () => {
    const shell = read('src/components/devices/tablet-shell.tsx');
    assert.match(shell, /const now = useMinuteClock\(\);/);
    assert.doesNotMatch(shell, /30_000/);
    assert.match(read('src/components/dashboard/dashboard-subtitle.tsx'), /from '@\/hooks\/use-minute-clock'/);
  });

  it('on a tablet the subtitle is the household name alone', () => {
    assert.match(read('src/components/dashboard/dashboard.tsx'), /<DashboardSubtitle [^>]*nameOnly=\{tablet\} \/>/);
    const subtitle = read('src/components/dashboard/dashboard-subtitle.tsx');
    const nameOnly = subtitle.slice(subtitle.indexOf('if (nameOnly)'), subtitle.indexOf('return <DatedSubtitle'));
    assert.ok(nameOnly.length > 0);
    assert.doesNotMatch(nameOnly, /dashboard-(time|date|weather-line)/);
    assert.match(nameOnly, /data-testid="dashboard-household-name"/);
  });
});
