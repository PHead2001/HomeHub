import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chorePoints, computeChoreStats } from '../../src/lib/chores/stats';
import type { ChoreRecord } from '../../src/lib/chores/dates';
import { leaderboardEnabledFrom, mayShowRanking, streakDaysLabel, streakMembersFrom, streakSummary, streakTileModel } from '../../src/lib/dashboard/streaks';
import { assembleDashboardFacts, HEALTH_FAILURE, LEADERBOARD_FAILURE, STREAKS_FAILURE, type DashboardAccess, type DashboardRaw } from '../../src/lib/dashboard/assemble';
import { isGoldenRoof } from '../../src/lib/dashboard/ambience';

const now = new Date(2026, 7, 5, 12); // Wednesday
const iso = (day: number, hour = 9) => new Date(2026, 7, day, hour).toISOString();
const done = (id: string, email: string, day: number): ChoreRecord => ({
  id, task: id, assignedToEmail: email, dueDate: `2026-08-0${day}`, originalDueDate: `2026-08-0${day}`,
  isCompleted: true, completedAt: iso(day),
} as unknown as ChoreRecord);

const memberRecords = [
  { uid: 'a', email: 'alex@example.test', displayName: 'Alex', role: 'owner', status: 'active' },
  { uid: 'm', email: 'morgan@example.test', displayName: '  ', role: 'admin', status: 'active' },
  { uid: 's', email: 'sam@example.test', displayName: 'Sam', role: 'member' },
  { uid: 'p', email: 'pending@example.test', displayName: 'Pending', role: 'newuser', status: 'pending' },
  { uid: 'g', email: 'gone@example.test', displayName: 'Gone', role: 'member', status: 'removed' },
  { uid: 'x', displayName: 'No email' },
];

describe('household streaks tile', () => {
  it('uses approved members only, named like the Chores page (never by email)', () => {
    assert.deepEqual(streakMembersFrom(memberRecords), [
      { email: 'alex@example.test', uid: 'a', name: 'Alex', role: 'owner' },
      { email: 'morgan@example.test', uid: 'm', name: 'Member', role: 'admin' },
      { email: 'sam@example.test', uid: 's', name: 'Sam', role: 'member' },
    ]);
  });

  it('matches computeChoreStats exactly: longest first, active today breaks ties', () => {
    const chores = [
      done('a1', 'alex@example.test', 3), done('a2', 'alex@example.test', 4), done('a3', 'alex@example.test', 5),
      done('m1', 'morgan@example.test', 4),
      done('s1', 'sam@example.test', 5),
      done('p1', 'pending@example.test', 5),
    ];
    const stats = computeChoreStats(chores, streakMembersFrom(memberRecords), now);
    const model = streakTileModel(stats);
    assert.deepEqual(model.top.map((entry) => [entry.name, entry.streak, entry.activeToday]), [
      ['Alex', 3, true],
      // Nothing is due today, so nobody is waiting on today (CH-19); ties by name.
      ['Member', 1, true], // no display name: never the email
      ['Sam', 1, true],
    ]);
    assert.equal(model.longest, 3);
    assert.equal(model.running, 3);
    // Pending members are not counted (as on the Chores page).
    assert.equal(model.weekCompleted, 5);
    assert.equal(streakSummary(model), 'Best streak: 3 days, Alex and 2 more on a streak. 5 chores done this week.');
    for (const entry of model.top) {
      assert.equal(entry.streak, stats.members.find((member) => member.uid === entry.uid)!.streak);
    }
  });

  it('has an empty state with nobody on a streak', () => {
    const model = streakTileModel(computeChoreStats([], streakMembersFrom(memberRecords), now));
    // CH3-2: a household with nothing scheduled has no streak of its own and no points today.
    const zero = { points: 0, stickers: 0, stickerMode: false, streak: 0, todayPoints: 0 };
    assert.deepEqual(model, {
      top: [], running: 0, longest: 0, weekCompleted: 0, household: 0, todayPoints: 0,
      // CH3-5: every approved member for the tablet's "This week" strip, in the leaderboard's order.
      members: [{ uid: 'a', name: 'Alex', ...zero }, { uid: 'm', name: 'Member', ...zero }, { uid: 's', name: 'Sam', ...zero }],
    });
    assert.equal(streakSummary(model), 'No streaks yet. 0 chores done this week.');
    assert.equal(streakSummary({ top: [{ uid: 'm', name: 'Morgan', streak: 1, activeToday: false }], running: 1, longest: 1, weekCompleted: 1, household: 0, todayPoints: 0, members: [] }), 'Best streak: 1 day, Morgan. 1 chore done this week.');
  });

  it('CH3-2: counts the household streak over every chore due, and today\'s points', () => {
    const chores = [
      done('a1', 'alex@example.test', 3), done('a2', 'alex@example.test', 4), done('a3', 'alex@example.test', 5),
      done('s1', 'sam@example.test', 5),
      // Unassigned work counts for the household too.
      { ...done('u1', '', 4), assignedToEmail: undefined } as unknown as ChoreRecord,
    ];
    const model = streakTileModel(computeChoreStats(chores, streakMembersFrom(memberRecords), now));
    assert.equal(model.household, 3);
    assert.equal(model.todayPoints, chorePoints(chores[2]) + chorePoints(chores[3]));
    // A day left undone ends it; a chore still open today neither counts nor breaks it.
    const missedDay = { id: 'open4', task: 'open4', dueDate: '2026-08-04', originalDueDate: '2026-08-04', isCompleted: false } as unknown as ChoreRecord;
    assert.equal(computeChoreStats([...chores, missedDay], streakMembersFrom(memberRecords), now).householdStreak, 1);
    const openToday = { id: 'open5', task: 'open5', dueDate: '2026-08-05', originalDueDate: '2026-08-05', isCompleted: false } as unknown as ChoreRecord;
    assert.equal(computeChoreStats([...chores, openToday], streakMembersFrom(memberRecords), now).householdStreak, 2);
    // An expired missed day (CH-7) breaks it as the open chore did.
    assert.equal(computeChoreStats(chores, streakMembersFrom(memberRecords), now, { missed: [{ day: '2026-08-04', assignedToUid: null }] }).householdStreak, 1);
    assert.equal(streakDaysLabel(1), '1 day');
    assert.equal(streakDaysLabel(4), '4 days');
  });
});

describe('assemble: streaks and home health', () => {
  const access: DashboardAccess = { chores: true, shopping: false, pantry: false, maintenance: true, pets: false, notifications: false };
  const context = { viewer: { uid: 'a', email: 'alex@example.test' }, now, timeZone: 'America/Chicago', recentFeedings: 12 };

  it('counts "this week" in the household\'s week (CA-16; review round 3)', () => {
    // Sunday Aug 2's completion: in a Sunday-first week on Wednesday Aug 5, not in a Monday-first one.
    const raw: DashboardRaw = { completedChores: [done('sun', 'alex@example.test', 2)] as never, openChores: [], missedRecent: [], members: memberRecords as never, leaderboard: 'on' };
    assert.equal(assembleDashboardFacts(raw, new Set(), access, context).facts.streaks?.weekCompleted, 0);
    assert.equal(assembleDashboardFacts(raw, new Set(), access, { ...context, weekStartsOn: 0 }).facts.streaks?.weekCompleted, 1);
    assert.equal(assembleDashboardFacts(raw, new Set(), access, { ...context, weekStartsOn: 1 }).facts.streaks?.weekCompleted, 0);
  });

  it('builds streaks once completions and members have answered, and hides them on failure', () => {
    const raw: DashboardRaw = { completedChores: [done('a1', 'alex@example.test', 5)] as never, openChores: [], missedRecent: [], members: memberRecords as never, leaderboard: 'on' };
    assert.equal(assembleDashboardFacts(raw, new Set(), access, context).facts.streaks?.longest, 1);
    assert.equal(assembleDashboardFacts({ completedChores: raw.completedChores }, new Set(), access, context).facts.streaks, undefined);
    // Fair streaks (CH-19) wait for the open chores too: a missed day must count.
    assert.equal(assembleDashboardFacts({ ...raw, openChores: undefined }, new Set(), access, context).facts.streaks, undefined);
    // …and the expired missed days (CH-7): one for Alex on Aug 4 ends the streak there.
    assert.equal(assembleDashboardFacts({ ...raw, missedRecent: undefined }, new Set(), access, context).facts.streaks, undefined);
    const expired = [{ key: 'trash|general|2026-08-04', task: 'Trash', day: '2026-08-04', assignedToUid: 'a', assignedToDisplayName: 'Alex' }];
    const threeDays = [done('a1', 'alex@example.test', 3), done('a2', 'alex@example.test', 4), done('a3', 'alex@example.test', 5)] as never;
    assert.equal(assembleDashboardFacts({ ...raw, completedChores: threeDays }, new Set(), access, context).facts.streaks?.longest, 3);
    assert.equal(assembleDashboardFacts({ ...raw, completedChores: threeDays, missedRecent: expired }, new Set(), access, context).facts.streaks?.longest, 1);
    const missed = { id: 'a0', task: 'a0', assignedToUid: 'a', dueDate: '2026-08-04', originalDueDate: '2026-08-04', isCompleted: false };
    assert.equal(assembleDashboardFacts({ ...raw, openChores: [missed] as never, completedChores: [done('a1', 'alex@example.test', 3), done('a2', 'alex@example.test', 5)] as never }, new Set(), access, context).facts.streaks?.longest, 1, 'the open Aug 4 chore ends the streak');
    assert.equal(assembleDashboardFacts(raw, new Set([STREAKS_FAILURE]), access, context).facts.streaks, undefined);
    assert.equal(assembleDashboardFacts(raw, new Set(), { ...access, chores: false }, context).facts.streaks, undefined);
  });

  it('counts completed chores for the golden roof from the running listener, whatever the leaderboard (HP-11b)', () => {
    const completions = Array.from({ length: 100 }, (_, i) => done(`c${i}`, 'alex@example.test', 5)) as never;
    const live = assembleDashboardFacts({ completedChores: completions, leaderboard: 'off' }, new Set(), access, context).facts;
    assert.equal(live.completedChores, 100);
    assert.equal(isGoldenRoof(live.completedChores!), true);
    assert.equal(assembleDashboardFacts({}, new Set(), access, context).facts.completedChores, undefined, 'unknown while loading, never 0');
    assert.equal(assembleDashboardFacts({ completedChores: completions }, new Set([STREAKS_FAILURE]), access, context).facts.completedChores, undefined);
    assert.equal(assembleDashboardFacts({ completedChores: completions }, new Set(), { ...access, chores: false }, context).facts.completedChores, undefined);
  });

  it('scores home health with Maintenance own formula, null with nothing to score', () => {
    const assets = [{
      id: 'hvac', name: 'Main HVAC', category: 'HVAC', status: 'active',
      schedules: [{ id: 'filter', mode: 'scheduled', scheduleName: 'Replace air filter', nextDueDate: '2026-05-01' }],
    }];
    const raw: DashboardRaw = { assets: assets as never, vehicles: [] };
    const health = assembleDashboardFacts(raw, new Set(), access, context).facts.health;
    assert.ok(health && health.score < 100 && health.deductions.length > 0);
    assert.equal(assembleDashboardFacts({ assets: [], vehicles: [] }, new Set(), access, context).facts.health, null);
    // MA-10: active items but nothing tracked: no score (not a meaningless 100).
    const untracked = [{ id: 'tv', name: 'TV', category: 'Other', status: 'active', warrantyExpiration: '2026-01-01' }];
    assert.equal(assembleDashboardFacts({ assets: untracked as never, vehicles: [] }, new Set(), access, context).facts.health, null);
    assert.equal(assembleDashboardFacts(raw, new Set([HEALTH_FAILURE]), access, context).facts.health, undefined);
    assert.equal(assembleDashboardFacts({ assets: raw.assets }, new Set(), access, context).facts.health, undefined, 'waits for vehicles');
  });
});

describe('streaks follow the Chores leaderboard setting', () => {
  const access: DashboardAccess = { chores: true, shopping: false, pantry: false, maintenance: false, pets: false, notifications: false };
  const context = { viewer: { uid: 'a', email: 'alex@example.test' }, now, timeZone: 'America/Chicago', recentFeedings: 12 };
  const base: DashboardRaw = { completedChores: [done('a1', 'alex@example.test', 5)] as never, openChores: [], missedRecent: [], members: memberRecords as never };

  it('reads the setting exactly like the Chores page: missing document or field means on', () => {
    assert.equal(leaderboardEnabledFrom(undefined), true);
    assert.equal(leaderboardEnabledFrom({}), true);
    assert.equal(leaderboardEnabledFrom({ leaderboardEnabled: 'no' }), true);
    assert.equal(leaderboardEnabledFrom({ leaderboardEnabled: true }), true);
    assert.equal(leaderboardEnabledFrom({ leaderboardEnabled: false }), false);
    assert.equal(mayShowRanking('on'), true);
    assert.equal(mayShowRanking('off'), false);
    assert.equal(mayShowRanking('unknown'), false);
  });

  it('turned off: no streaks facts at all and the tile is marked hidden', () => {
    const { facts } = assembleDashboardFacts({ ...base, leaderboard: 'off' }, new Set(), access, context);
    assert.equal(facts.streaks, undefined);
    assert.equal(facts.streaksHidden, true);
  });

  it('unreadable setting: hidden, never a ranking', () => {
    const { facts } = assembleDashboardFacts({ ...base, leaderboard: 'on' }, new Set([LEADERBOARD_FAILURE]), access, context);
    assert.equal(facts.streaks, undefined);
    assert.equal(facts.streaksHidden, true);
  });

  it('still loading: no ranking yet and not hidden (the tile shows a skeleton)', () => {
    const { facts } = assembleDashboardFacts(base, new Set(), access, context);
    assert.equal(facts.streaks, undefined);
    assert.equal(facts.streaksHidden, undefined);
  });

  it('on: the tile is built', () => {
    const { facts } = assembleDashboardFacts({ ...base, leaderboard: 'on' }, new Set(), access, context);
    assert.equal(facts.streaks?.top[0]?.name, 'Alex');
    assert.equal(facts.streaksHidden, undefined);
  });
});
