import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { doseChoices, occurrenceId, readCourse } from '../../src/lib/pets/medication-course';
import { MedicationActionError, planOfflineDose } from '../../src/lib/pets/medication-transaction';
import { householdDay } from '../../src/lib/pets/feed-decision';

// Codex review of PR 362: offline, Give dose queues the dose for the server, which records a
// queued dose without asking (nobody is there to answer). "Already given?" is therefore asked on
// this device before it is queued, from the cached course and doses plus the doses still waiting
// in this device's queue; an answer is checked again against the dose it named.

const TZ = 'America/Chicago';
const now = new Date('2026-12-01T18:30:00.000Z');
const course = readCourse('course-a', {
  name: 'Apoquel', dosage: '1 tablet', schedule: { kind: 'hours', everyHours: 6, firstTime: '00:00' },
  startDay: householdDay(new Date(now.getTime() - 3 * 86_400_000), TZ), endDay: null, status: 'active', legacyKeys: [],
  lastDose: null, prevDose: null, coveredUntil: null,
})!;
const prefill = doseChoices(course, now, TZ).prefill!;
const OP = '0b7f1c2e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const input = (extra: Record<string, unknown> = {}) => ({ opId: OP, occurrenceKey: occurrenceId(prefill), givenAt: null, confirm: null, timeZone: TZ, user: { uid: 'u1', name: 'Max' }, ...extra });
/** A dose of this occurrence waiting in the queue (as `pendingDoseLogs` shapes it) or cached. */
const given = (id: string, minutesAgo: number) => ({
  id, courseId: 'course-a', occurrence: occurrenceId(prefill), occurrenceAt: new Date(prefill.at), date: new Date(now.getTime() - minutesAgo * 60_000),
  loggedByUid: 'u2', loggedByName: 'Sam', repeat: 'offline',
});

describe('offline Give dose asks "Already given?" before queueing', () => {
  test('nothing known for the occurrence: queue it', () => {
    assert.equal(planOfflineDose(course, [], input(), now), null);
  });

  test('a dose of the occurrence cached or still waiting in the queue: asked, naming it', () => {
    const asked = planOfflineDose(course, [given('waiting-dose', 5)], input(), now);
    assert.equal(asked?.status, 'needsConfirm');
    assert.equal(asked?.check.last?.logId, 'waiting-dose');
  });

  test('the press\'s own waiting dose (a resend of the same opId) never asks about itself', () => {
    assert.equal(planOfflineDose(course, [given(OP, 1)], input(), now), null);
  });

  test('an answer naming that dose queues it; one naming another dose asks again', () => {
    assert.equal(planOfflineDose(course, [given('waiting-dose', 5)], input({ confirm: { lastLogId: 'waiting-dose', occurrence: occurrenceId(prefill) } }), now), null);
    const again = planOfflineDose(course, [given('waiting-dose', 5)], input({ confirm: { lastLogId: 'someone-else', occurrence: occurrenceId(prefill) } }), now);
    assert.equal(again?.status, 'needsConfirm');
  });

  test('a finished course or a future time is refused, never queued', () => {
    assert.throws(() => planOfflineDose({ ...course, status: 'finished' }, [], input(), now), (error: unknown) => error instanceof MedicationActionError && error.reason === 'finished');
    assert.throws(() => planOfflineDose(course, [], input({ givenAt: new Date(now.getTime() + 60 * 60_000) }), now), (error: unknown) => error instanceof MedicationActionError && error.reason === 'future');
  });
});

describe('the Give dose entry point runs the check offline', () => {
  test('giveDose checks before it queues when the browser is offline', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync('src/lib/pets/medication-operation.ts', 'utf8');
    const check = text.indexOf('offlineDoseCheck(db, input, waiting)');
    assert.ok(check > 0);
    assert.ok(check < text.indexOf("capability: 'pets.dose.give'"), 'before the intent is queued');
    assert.match(text, /if \(isBrowserOffline\(\)\) \{/);
    assert.match(text, /pendingDoseLogs\(await waitingScannerIntents\(session\)/);
  });
});
