import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentMedicationsOn, pendingWindowStart } from '../../src/lib/pets/care';
import { pendingMedications } from '../../functions/src/shared/medication-reminders';

// Audit 3 EH-14: the app's legacy medication countdowns (pet card, Medication tab, calendar) and
// the server reminders (functions/src/shared/medication-reminders.ts) apply one rule. Every
// fixture below must give the same medications with the same due days on both sides.

const ts = (iso: string) => ({ toDate: () => new Date(iso) });
type Log = { date: unknown; medication?: string; dosage?: string; nextDueDate?: string; courseId?: string; oneOff?: boolean };

const FIXTURES: Record<string, Log[]> = {
  'one dated entry': [{ date: '2026-11-01T09:00:00Z', medication: 'Apoquel', nextDueDate: '2026-12-05' }],
  'the latest entry decides, whatever the date shape': [
    { date: ts('2026-11-01T09:00:00Z'), medication: 'Apoquel', nextDueDate: '2026-11-15' },
    { date: new Date('2026-11-20T09:00:00Z'), medication: ' apoquel ', nextDueDate: '2026-12-20' },
    { date: '2026-11-10T09:00:00Z', medication: 'APOQUEL', nextDueDate: '2026-11-25' },
  ],
  'an unreadable date counts for neither (the EH-14 bug)': [
    { date: 'not a date', medication: 'Heartgard', nextDueDate: '2026-12-01' },
  ],
  'an unreadable date never beats a readable one': [
    { date: '2026-11-01T09:00:00Z', medication: 'Heartgard', nextDueDate: '2026-12-01' },
    { date: null, medication: 'Heartgard', nextDueDate: '2027-01-01' },
    { date: { toDate: () => new Date('garbage') }, medication: 'Heartgard', nextDueDate: '2027-02-01' },
  ],
  'course and one-off doses are not legacy countdowns': [
    { date: '2026-11-01T09:00:00Z', medication: 'Simparica', nextDueDate: '2026-12-01', courseId: 'c1' },
    { date: '2026-11-02T09:00:00Z', medication: 'Cerenia', nextDueDate: '2026-12-02', oneOff: true },
  ],
  'a latest entry without a next due date ends the countdown': [
    { date: '2026-11-01T09:00:00Z', medication: 'Rimadyl', nextDueDate: '2026-11-20' },
    { date: '2026-11-21T09:00:00Z', medication: 'Rimadyl' },
  ],
  'nameless entries are ignored': [{ date: '2026-11-01T09:00:00Z', medication: '  ', nextDueDate: '2026-12-01' }],
};

for (const [name, logs] of Object.entries(FIXTURES)) {
  test(`app and server agree: ${name}`, () => {
    for (const taken of [new Set<string>(), new Set(['apoquel', 'heartgard'])]) {
      const app = currentMedicationsOn(logs as never, '2026-11-28', taken).map((due) => [due.legacyKey, due.dueDay]).sort();
      const server = pendingMedications(logs as never, taken).map((due) => [due.key, due.dueDay]).sort();
      assert.deepEqual(app, server);
    }
  });
}

test('the history window ignores entries whose date cannot be read', () => {
  assert.equal(pendingWindowStart([{ date: 'not a date', medication: 'Heartgard', nextDueDate: '2026-12-01' }]), null);
  assert.equal(pendingWindowStart([{ date: ts('2026-11-01T09:00:00Z'), medication: 'Heartgard', nextDueDate: '2026-12-01' }])?.toISOString(), '2026-11-01T09:00:00.000Z');
});
