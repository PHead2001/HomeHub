import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assembleDashboardFacts, streakInputs, type DashboardAccess, type DashboardRaw } from '../../src/lib/dashboard/assemble';
import { SECTION_LIMITS, type RawDoc } from '../../src/lib/dashboard/facts';
import { addDays, isDayString, localDay, zonedMidnightIso } from '../../functions/src/shared/calendar';
import { buildStreakDaysDoc, completedBefore, readStreakDaysDoc, STREAK_LIVE_DAYS, streakDaysCover, type StreakMissed } from '../../functions/src/shared/streak-days';
import { choreCompletionInstant } from '../../functions/src/shared/completion';
import { householdDayStart } from '../../src/lib/household-day';

// PF-5: the dashboard reads upkeep's maintained closed days (stats/streak-days) plus a live
// window instead of every retained completion. "Never break streaks, overdue counts or
// totals" is checked as parity: for generated households, the bounded read gives exactly the
// facts the full read gives (streaks, points, the golden roof's count, a tablet's last done).

/** A small seeded generator, so every run builds the same households. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const stamp = (ms: number) => ({ seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1e6, toMillis: () => ms, toDate: () => new Date(ms) });
const noon = (day: string, zone: string, plusHours = 0) => new Date(zonedMidnightIso(day, zone)).getTime() + (12 + plusHours) * 3_600_000;

type Household = { chores: RawDoc[]; missed: StreakMissed[]; members: RawDoc[]; templates: RawDoc[] };

function household(seed: number, zone: string, today: string): Household {
  const random = rng(seed);
  const members = [
    { id: 'a', uid: 'a', displayName: 'Alex', role: 'owner', status: 'active' },
    { id: 'b', uid: 'b', displayName: 'Blair', role: 'member', status: 'active' },
    { id: 'k', uid: 'k', displayName: 'Kit', role: 'child', status: 'active' },
  ];
  const templates = [
    { id: 't1', task: 'Dishes', assignedToUid: 'a', recurrence: { frequency: 'daily' } },
    { id: 't2', task: 'Laundry', assignedToUid: 'b', recurrence: { frequency: 'daily' } },
    { id: 't3', task: 'Feed fish', assignedToUid: 'k', recurrence: { frequency: 'daily' } },
    { id: 't4', task: 'Bins', recurrence: { frequency: 'daily' } },
  ];
  const chores: RawDoc[] = [];
  const missed: StreakMissed[] = [];
  for (let offset = -95; offset <= 5; offset += 1) {
    const day = addDays(today, offset);
    for (const template of templates) {
      if (template.id === 't3' && offset % 2 !== 0) continue;
      const roll = random();
      // Alex keeps a long streak, so the closed days decide it.
      const reliable = template.id === 't1' && offset > -60;
      const key = `${template.id}|room|${day}`;
      const base: RawDoc = {
        id: `${template.id}-${day}`, task: template.task, templateId: template.id, occurrenceKey: key, roomIds: ['room'],
        originalDueDate: day, dueDate: zonedMidnightIso(day, zone), isCompleted: false,
        ...(template.assignedToUid ? { assignedToUid: template.assignedToUid } : {}),
      };
      if (offset > 0 || (offset === 0 && roll < 0.5)) { chores.push(base); continue; }
      if (reliable || roll < 0.78) {
        const at = noon(day, zone, Math.floor(random() * 10) - 4);
        const by = template.assignedToUid ?? 'b';
        chores.push(random() < 0.15
          ? { ...base, isCompleted: true, completedAt: new Date(at).toISOString(), completedByUid: by, completedByName: by === 'a' ? 'Alex' : 'Blair' }
          : { ...base, isCompleted: true, completedAtServer: stamp(at), completedAt: new Date(at).toISOString(), completedByUid: by, completedByName: by === 'a' ? 'Alex' : 'Blair' });
      } else if (roll < 0.86) {
        // Done late: counts for points on its day, never for the streak.
        const at = noon(addDays(day, 1 + Math.floor(random() * 3)), zone);
        if (at <= Date.now() + 10 * 86_400_000) chores.push({ ...base, isCompleted: true, completedAtServer: stamp(at), completedByUid: 'b', completedByName: 'Blair' });
      } else if (roll < 0.95) {
        // Left undone: open while recent, then expired by upkeep into missed-recent (CH-7).
        if (offset >= -7) chores.push(base);
        else missed.push({ key, day, assignedToUid: template.assignedToUid ?? null });
      }
      // else: skipped, nothing due that day for this template.
    }
    // One-time chores written before `originalDueDate` existed: only a `dueDate` instant.
    if (offset % 5 === 0 && offset <= 0) {
      const done = random() < 0.7;
      chores.push({
        id: `once-${day}`, task: 'Once', assignedToUid: 'b', dueDate: new Date(noon(day, zone)).toISOString(), isCompleted: done,
        ...(done ? { completedAtServer: stamp(noon(day, zone, 2)), completedByUid: 'b', completedByName: 'Blair' } : {}),
      });
    }
  }
  return { chores, missed, members, templates };
}

/** What the dashboard's queries return (use-dashboard-data.ts), from the whole collection. */
function windows(chores: readonly RawDoc[], today: string, zone: string) {
  const windowStart = addDays(today, -STREAK_LIVE_DAYS);
  const from = householdDayStart(zone, windowStart);
  const dayStart = householdDayStart(zone, today);
  const millis = (value: unknown) => (value && typeof (value as { toMillis?: unknown }).toMillis === 'function' ? (value as { toMillis: () => number }).toMillis() : -Infinity);
  const recentDue = chores.filter((c) => isDayString(c.originalDueDate) && (c.originalDueDate as string) >= windowStart && (c.originalDueDate as string) <= today);
  const recentDoneServer = chores.filter((c) => millis(c.completedAtServer) >= from.getTime());
  const recentDoneLegacy = chores.filter((c) => typeof c.completedAt === 'string' && c.completedAt >= from.toISOString());
  return {
    openChores: chores.filter((c) => c.isCompleted === false),
    recentDue,
    todayChores: recentDue.filter((c) => c.originalDueDate === today),
    recentDueLegacy: chores.filter((c) => typeof c.dueDate === 'string' && c.dueDate >= addDays(windowStart, -1) && c.dueDate <= `${addDays(today, 1)}\u{f8ff}`),
    recentDoneServer,
    doneTodayServer: recentDoneServer.filter((c) => millis(c.completedAtServer) >= dayStart.getTime()),
    recentDoneLegacy,
    doneToday: recentDoneLegacy.filter((c) => (c.completedAt as string) >= dayStart.toISOString()),
  };
}

const access: DashboardAccess = { chores: true, shopping: false, pantry: false, maintenance: false, pets: false, notifications: false };

function facts(raw: DashboardRaw, now: Date, zone: string, weekStartsOn: 0 | 1, details = false) {
  return assembleDashboardFacts(raw, new Set(), access, {
    viewer: { uid: '', email: '' }, now, timeZone: zone, weekStartsOn, recentFeedings: 12, ...(details ? { limits: SECTION_LIMITS } : {}),
  }).facts;
}

function compare(seed: number, zone: string, nowIso: string, weekStartsOn: 0 | 1, options: { computedDaysAgo?: number; edit?: (chores: RawDoc[], today: string) => RawDoc[] } = {}) {
  const now = new Date(nowIso);
  const today = localDay(now, zone);
  const house = household(seed, zone, today);
  const dayOf = (instant: Date) => localDay(instant, zone);
  // Upkeep ran `computedDaysAgo` days ago (its today), on the chores as they were then.
  const computedOn = addDays(today, -(options.computedDaysAgo ?? 0));
  const stored = JSON.parse(JSON.stringify(buildStreakDaysDoc(house.chores, house.members.map((m) => ({ uid: m.id as string })), house.missed, dayOf, computedOn)));
  const doc = readStreakDaysDoc(stored)!;
  const current = options.edit ? options.edit(house.chores.map((c) => ({ ...c })), today) : house.chores;
  const common: DashboardRaw = {
    rooms: [{ id: 'room', name: 'Kitchen' }], templates: house.templates, members: house.members, birthdayMembers: house.members,
    missedRecent: house.missed.map((m) => ({ ...m, task: 'Chore', assignedToDisplayName: null, key: m.key ?? '' })), leaderboard: 'on',
  };
  const live = windows(current, today, zone);
  const full: DashboardRaw = { ...common, ...live, streakDays: null, completedChores: current.filter((c) => c.isCompleted === true) };
  const bounded: DashboardRaw = { ...common, ...live, streakDays: doc };
  return { full, bounded, now, today, zone, weekStartsOn, doc, current };
}

const scenarios: Array<[string, string, string, 0 | 1]> = [
  ['Chicago, Monday weeks', 'America/Chicago', '2026-12-10T18:00:00Z', 1],
  ['Auckland, Sunday weeks, early morning', 'Pacific/Auckland', '2026-12-09T13:30:00Z', 0],
  ['Los Angeles, late evening', 'America/Los_Angeles', '2026-12-13T07:30:00Z', 1],
];

describe('PF-5: maintained closed days plus the live window equal the full history', () => {
  for (const [name, zone, nowIso, weekStartsOn] of scenarios) {
    for (const seed of [1, 7, 42]) {
      it(`${name}, seed ${seed}: streaks, points, the golden roof and last done match`, () => {
        const { full, bounded, now, today } = compare(seed, zone, nowIso, weekStartsOn);
        const inputs = streakInputs(bounded, today, zone)!;
        assert.ok(inputs.closed, 'the document covers the window, so it is used');
        assert.ok(inputs.chores.length < full.completedChores!.length / 3, 'and far fewer chores are read');
        const a = facts(full, now, zone, weekStartsOn, true);
        const b = facts(bounded, now, zone, weekStartsOn, true);
        assert.ok(a.streaks && a.streaks.longest > 7, 'a streak longer than the live window');
        assert.deepEqual(b.streaks, a.streaks);
        assert.equal(b.completedChores, a.completedChores);
        assert.deepEqual(b.chores, a.chores, 'the section view, with each row\'s last done');
        assert.deepEqual(facts(bounded, now, zone, weekStartsOn), facts(full, now, zone, weekStartsOn));
      });
    }
  }

  it('upkeep that last ran yesterday (or up to the window start) still composes exactly', () => {
    for (const days of [1, 2, STREAK_LIVE_DAYS]) {
      const { full, bounded, now, zone, weekStartsOn, today } = compare(3, 'America/Chicago', '2026-12-10T18:00:00Z', 1, { computedDaysAgo: days });
      assert.ok(streakInputs(bounded, today, zone)!.closed, `${days} days old: used`);
      assert.deepEqual(facts(bounded, now, zone, weekStartsOn), facts(full, now, zone, weekStartsOn), `${days} days old`);
    }
  });

  it('a document older than the window is not used: the full history is read instead', () => {
    const { bounded, doc, today, zone } = compare(3, 'America/Chicago', '2026-12-10T18:00:00Z', 1, { computedDaysAgo: STREAK_LIVE_DAYS + 2 });
    assert.equal(streakDaysCover(doc, today), false);
    assert.equal(streakInputs(bounded, today, zone), null, 'waits for every retained completion');
    assert.equal(streakInputs({ ...bounded, completedChores: [] }, today, zone)!.closed, null);
  });

  it('a closed day reopened since upkeep ran breaks the streak at once', () => {
    const reopen = (chores: RawDoc[], today: string) => chores.map((c) => (c.id === `t1-${addDays(today, -30)}`
      ? { ...c, isCompleted: false, completedAt: undefined, completedAtServer: undefined, completedByUid: undefined, completedByName: undefined }
      : c));
    const { full, bounded, now, zone, weekStartsOn } = compare(5, 'America/Chicago', '2026-12-10T18:00:00Z', 1, { edit: reopen });
    const a = facts(full, now, zone, weekStartsOn);
    const b = facts(bounded, now, zone, weekStartsOn);
    assert.deepEqual(b.streaks, a.streaks);
    const before = facts(compare(5, 'America/Chicago', '2026-12-10T18:00:00Z', 1).full, now, zone, weekStartsOn);
    assert.ok(before.streaks!.members.find((m) => m.uid === 'a')!.streak > 30);
    assert.ok(a.streaks!.members.find((m) => m.uid === 'a')!.streak <= 30, 'the reopened day ends Alex\'s streak');
  });

  it('edits since upkeep ran to days inside the window count at once (approval, delete, reassignment, reopen)', () => {
    const at = (day: string) => Date.parse(`${day}T18:00:00Z`);
    const edits: Array<[string, (chores: RawDoc[], today: string) => RawDoc[]]> = [
      // A kid's photo approved today, credited at yesterday's send: yesterday's open chore is done.
      ['approval stamped yesterday', (chores, today) => chores.map((c) => (c.isCompleted === false && c.originalDueDate === addDays(today, -1)
        ? { ...c, isCompleted: true, completedAtServer: stamp(at(addDays(today, -1))), completedByUid: 'k', completedByName: 'Kit' } : c))],
      // Yesterday's and three days ago's open chores deleted.
      ['deleted', (chores, today) => chores.filter((c) => !(c.isCompleted === false && [addDays(today, -1), addDays(today, -3)].includes(c.originalDueDate as string)))],
      // Days in the window handed to another member.
      ['reassigned', (chores, today) => chores.map((c) => (c.originalDueDate && (c.originalDueDate as string) >= addDays(today, -5) && c.assignedToUid === 'a' ? { ...c, assignedToUid: 'b' } : c))],
      // Done days inside the window reopened.
      ['reopened', (chores, today) => chores.map((c) => (c.isCompleted === true && [addDays(today, -2), addDays(today, -6)].includes(c.originalDueDate as string)
        ? { ...c, isCompleted: false, completedAt: undefined, completedAtServer: undefined, completedByUid: undefined, completedByName: undefined } : c))],
    ];
    for (const [label, edit] of edits) {
      for (const days of [0, 1, 3]) {
        const { full, bounded, now, zone, weekStartsOn } = compare(13, 'America/Chicago', '2026-12-10T18:00:00Z', 1, { edit, computedDaysAgo: days });
        assert.deepEqual(facts(bounded, now, zone, weekStartsOn, true), facts(full, now, zone, weekStartsOn, true), `${label}, upkeep ${days} days ago`);
      }
    }
  });

  it('a completion today after upkeep ran counts at once (points, golden roof, last done)', () => {
    const finish = (chores: RawDoc[], today: string) => chores.map((c) => (c.id === `t2-${today}` || (c.isCompleted === false && c.originalDueDate === today)
      ? { ...c, isCompleted: true, completedAtServer: stamp(Date.parse('2026-12-10T17:00:00Z')), completedByUid: 'b', completedByName: 'Blair' }
      : c));
    const { full, bounded, now, zone, weekStartsOn } = compare(9, 'America/Chicago', '2026-12-10T18:00:00Z', 1, { edit: finish });
    assert.deepEqual(facts(bounded, now, zone, weekStartsOn, true), facts(full, now, zone, weekStartsOn, true));
  });

  it('the stored document holds no email and only closed days', () => {
    const zone = 'America/Chicago';
    const today = '2026-12-10';
    const house = household(11, zone, today);
    const withEmail = house.chores.map((c) => (c.completedByName ? { ...c, completedByName: 'someone@example.test' } : c));
    const stored = buildStreakDaysDoc(withEmail, [{ uid: 'a' }, { uid: 'b' }, { uid: 'k' }], house.missed, (d) => localDay(d, zone), today);
    assert.doesNotMatch(JSON.stringify(stored), /@/);
    const doc = readStreakDaysDoc(JSON.parse(JSON.stringify(stored)))!;
    assert.equal(doc.through, '2026-12-09');
    assert.ok([...doc.household.keys()].every((day) => day <= doc.through));
    assert.equal(completedBefore(doc, '2026-12-10'), withEmail.filter((c) => { const at = choreCompletionInstant(c as never); return at && localDay(at, zone) <= doc.through; }).length);
    // Per chore: each day from the earliest window start, and one before.
    for (const entries of doc.lastDone.values()) {
      assert.ok(entries.length <= STREAK_LIVE_DAYS + 1);
      assert.ok(entries.slice(0, -1).every((entry) => entry.day >= '2026-12-03'));
    }
    assert.equal(readStreakDaysDoc({ ...stored, version: 2 }), null, 'an unknown version is never read');
  });
});
