import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
  careIntent,
  doseAnswerOf,
  doseIntent,
  feedAnswerOf,
  feedIntent,
  pendingCareLogs,
  pendingDoseLogs,
  pendingFeedLogs,
  petsRefusalMessage,
  undoQueuedOutcome,
  waitingWriteCopy,
  withPending,
  type QueuedPetsWrite,
} from '../../src/lib/pets/personal-writes';
import { SCANNER_UNDO_OF, isPetsKind, scannerDropNotice } from '../../src/lib/scanner/personal-queue';
import { lateAnswerNotice } from '../../src/lib/scanner/late-notices';

// Audit 3 EH-23 for Pets on phones and desktops: the intents a person's device queues, the
// server's answers read back into the screens' shapes, the pending entries shown while a write
// waits (honest pending state), the late notices, and the migrated screens' writes going
// through the server operations (never a client write for these actions).

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const OP = '0b7f1c2e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const entry = (capability: string, intent: Record<string, unknown>, extra: Partial<QueuedPetsWrite> = {}): QueuedPetsWrite => ({
  serverOpId: OP, kind: 'action', capability, intent, createdAt: '2026-12-01T15:00:00.000Z', uid: 'u1', ...extra,
});

describe('Pets intents (what a device queues)', () => {
  test('a feed carries only the operation\'s fields and what the screens show', () => {
    const intent = feedIntent({ petId: 'rex', portion: { amount: 1, unit: 'Cups' }, food: 'Dry', backdatedAt: new Date('2026-12-01T14:00:00Z'), display: { petName: 'Rex', byName: 'Max' } });
    assert.deepEqual(intent, { petId: 'rex', portion: { amount: 1, unit: 'Cups' }, portionFromSlot: false, food: 'Dry', backdatedAt: '2026-12-01T14:00:00.000Z', display: { petName: 'Rex', byName: 'Max' } });
    assert.deepEqual(careIntent({ petId: 'rex', activity: 'Walk' }), { petId: 'rex', activity: 'Walk', notes: '' });
    const dose = doseIntent({ petId: 'rex', courseId: 'c', occurrenceKey: 'k', occurrenceAt: 5, givenAt: null, notes: '  ok ', medication: 'Apoquel', dosage: '1 tablet' });
    assert.equal(dose.notes, 'ok');
    assert.equal(dose.givenAt, null);
    assert.equal(dose.medication, 'Apoquel');
  });

  test('the queue knows every Pets capability and its Undo', () => {
    assert.equal(SCANNER_UNDO_OF['pets.feed'], 'pets.feed.undo');
    assert.equal(SCANNER_UNDO_OF['pets.care.add'], 'pets.care.undo');
    assert.equal(SCANNER_UNDO_OF['pets.dose.give'], 'pets.dose.undo');
    assert.equal(isPetsKind('pets.feed'), true);
    assert.equal(isPetsKind('shopping.add'), false);
  });
});

describe('the server\'s answers in the screens\' shapes', () => {
  test('"Feed again?" keeps its check (a Date for the last feed); a queued replay reads as queued', () => {
    const asked = feedAnswerOf({ status: 'needsConfirm', staleConfirm: false, reason: 'recent', lastLogId: 'l1', lastFedAt: '2026-12-01T14:30:00.000Z', lastFedByUid: 'u2', lastFedByName: 'Sam', countToday: 1, perDay: 2 });
    assert.equal(asked.status, 'needsConfirm');
    if (asked.status === 'needsConfirm') {
      assert.ok(asked.lastFedAt instanceof Date);
      assert.equal(asked.lastLogId, 'l1');
    }
    const base = { logId: OP, countToday: 2, perDay: 2, slot: null, portion: { amount: 1, unit: 'Cups' as const }, mealsComplete: true };
    assert.equal(feedAnswerOf({ status: 'saved', ...base }).status, 'saved');
    assert.equal(feedAnswerOf({ status: 'saved', ...base, offline: true }).status, 'queued');
  });

  test('a dose refusal stays a refusal with its reason', () => {
    assert.deepEqual(doseAnswerOf({ status: 'refused', reason: 'finished' }), { status: 'refused', reason: 'finished' });
    const saved = doseAnswerOf({ status: 'saved', logId: 'd', occurrence: { key: 'k', day: '2026-12-01', time: '08:00', at: 1 }, nextAfter: null });
    assert.equal(saved.status, 'saved');
  });

  test('a waiting write says "Saved on this device" only when the queue stored it on the device (Codex review of PR 362)', () => {
    const stored = { title: 'Saved on this device', description: 'Rex fed.' };
    assert.deepEqual(waitingWriteCopy(true, stored, 'Rex\'s feeding is waiting to send.'), stored);
    assert.deepEqual(waitingWriteCopy(undefined, stored, 'x'), stored);
    const held = waitingWriteCopy(false, stored, 'Rex\'s feeding is waiting to send.');
    assert.equal(held.title, 'Waiting to send');
    assert.match(held.description, /^Rex's feeding is waiting to send\. Keep this page open until it syncs/);
    assert.equal(undoQueuedOutcome({ durable: true }), 'queued');
    assert.equal(undoQueuedOutcome({ durable: false }), 'waiting');
  });

  test('every Pets write keeps the queue\'s durability and its screens use it', () => {
    for (const op of ['src/lib/pets/feed-operation.ts', 'src/lib/pets/care-operation.ts', 'src/lib/pets/medication-operation.ts']) {
      assert.match(read(op), /durable: answer\.durable/, op);
      assert.match(read(op), /return undoQueuedOutcome\(answer\);/, op);
    }
    for (const ui of ['src/components/pets/use-feed-action.tsx', 'src/components/care-log.tsx', 'src/components/pets/give-dose-dialog.tsx', 'src/components/command/command-palette.tsx']) {
      assert.match(read(ui), /waitingWriteCopy\(result\.durable/, ui);
    }
  });

  test('refusals read as plain copy, without codes', () => {
    assert.match(petsRefusalMessage('forbidden', true), /Only the person who logged it/);
    assert.match(petsRefusalMessage('undo_expired', true), /too late/);
    assert.doesNotMatch(petsRefusalMessage('stale_intent'), /stale_intent/);
  });
});

describe('pending entries: what this device sent or holds, until the server\'s copy arrives', () => {
  test('a waiting feed shows as an offline-shaped, pending log under the server\'s id; an Undo waiting hides it', () => {
    const feed = entry('pets.feed', feedIntent({ petId: 'rex', portion: { amount: 0.5, unit: 'Cans' }, food: 'Wet', display: { byName: 'Max' } }));
    const [pending] = pendingFeedLogs([feed], 'rex');
    assert.equal(pending.id, OP);
    assert.equal(pending.pending, true);
    assert.equal(pending.repeat, 'offline');
    assert.equal(pending.cups, 0.5);
    assert.equal(pending.loggedByName, 'Max');
    assert.equal(pendingFeedLogs([feed], 'other').length, 0, 'only this pet');
    assert.equal(pendingFeedLogs([feed, { ...feed, kind: 'undo', capability: 'pets.feed.undo' }], 'rex').length, 0);
  });

  test('care and dose entries pend the same way', () => {
    assert.equal(pendingCareLogs([entry('pets.care.add', careIntent({ petId: 'rex', activity: 'Walk' }))], 'rex')[0].activity, 'Walk');
    const dose = pendingDoseLogs([entry('pets.dose.give', doseIntent({ petId: 'rex', courseId: 'c', occurrenceKey: 'k', occurrenceAt: 7, givenAt: null, medication: 'Apoquel', dosage: '1 tablet' }))], 'rex')[0];
    assert.equal(dose.courseId, 'c');
    assert.equal(dose.occurrence, 'k');
    assert.equal(dose.pending, true);
  });

  test('withPending adds a pending entry once, newest first, and the stored copy wins', () => {
    const stored = [{ id: 'a', date: new Date('2026-12-01T10:00:00Z') }];
    const pending = [{ id: 'b', date: new Date('2026-12-01T12:00:00Z') }, { id: 'a', date: new Date('2026-12-01T13:00:00Z') }];
    const merged = withPending(stored, pending);
    assert.deepEqual(merged.map((log) => log.id), ['b', 'a']);
    assert.equal(merged[1], stored[0]);
    assert.equal(withPending(stored, []), stored);
  });
});

describe('late notices for Pets writes that synced and did nothing', () => {
  test('a queued feed asked "Feed again?" and a refused or repeated dose are told, by pet name', () => {
    const feed = { capability: 'pets.feed' as const, intent: { display: { petName: 'Rex' } } };
    assert.match(lateAnswerNotice(feed, { status: 'needsConfirm' }) ?? '', /^Rex's feeding from this device was not logged/);
    assert.equal(lateAnswerNotice(feed, { status: 'saved' }), null);
    const dose = { capability: 'pets.dose.give' as const, intent: { medication: 'Apoquel', display: { petName: 'Rex' } } };
    assert.equal(lateAnswerNotice(dose, { status: 'refused', reason: 'finished' }), 'Apoquel for Rex was not recorded: the course was finished.');
    assert.match(lateAnswerNotice(dose, { status: 'needsConfirm' }) ?? '', /already given/);
    assert.equal(lateAnswerNotice(dose, { status: 'saved' }), null);
  });

  test('a dropped Pets write says pets, not shopping', () => {
    const notice = scannerDropNotice([{ entry: { capability: 'pets.feed', intent: {} }, code: 'forbidden' }] as never);
    assert.match(notice ?? '', /log for pets/);
  });
});

describe('the migrated screens write through the server operations (EH-23)', () => {
  test('feeding, care and Give dose never write these documents from the client', () => {
    const feed = read('src/lib/pets/feed-operation.ts');
    assert.match(feed, /capability: 'pets\.feed'/);
    assert.doesNotMatch(feed, /runFeed\(/);
    const dose = read('src/lib/pets/medication-operation.ts');
    assert.match(dose, /capability: 'pets\.dose\.give'/);
    assert.doesNotMatch(dose, /runGiveDose\(/);
    const careOp = read('src/lib/pets/care-operation.ts');
    assert.match(careOp, /capability: 'pets\.care\.add'/);
    const careLog = read('src/components/care-log.tsx');
    assert.match(careLog, /addCareEntry\(/);
    assert.doesNotMatch(careLog, /addPetLog|serverTimestamp/);
    for (const ui of ['src/components/pets/use-feed-action.tsx', 'src/components/command/command-palette.tsx']) {
      assert.match(read(ui), /undoFeedPress\(/, ui);
    }
    assert.match(read('src/components/pets/give-dose-dialog.tsx'), /undoDosePress\(/);
  });

  test('pending writes show in every history: feedings, care and medication (Codex review of PR 362)', () => {
    assert.match(read('src/components/feeding-log.tsx'), /pendingFeedLogs\(pendingWrites, petId\)/);
    assert.match(read('src/components/care-log.tsx'), /pendingCareLogs\(pendingWrites, petId\)/);
    const medication = read('src/components/medication-log.tsx');
    assert.match(medication, /pendingDoseLogs\(pendingWrites, petId\)/);
    assert.match(medication, /isPendingEntry\(log\) && <PendingSync \/>/);
    assert.match(medication, /if \(isPendingEntry\(log\)\) return false;/);
  });

  test('the personal actions are registered with the queue and authorize the member', () => {
    const client = read('src/lib/scanner/scanner-client.ts');
    for (const action of ['feedPetAction', 'undoFeedAction', 'addCareAction', 'undoCareAction', 'giveDoseAction', 'undoDoseAction']) assert.match(client, new RegExp(action), action);
    assert.match(read('src/lib/server/personal-pets.ts'), /authorizeMember\(/);
  });
});
