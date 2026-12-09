import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
  pendingDeletes,
  pendingNotes,
  pendingOneOffDoseLogs,
  pendingWeights,
  waitingCourseCopy,
  withNoteChanges,
  withoutDeleted,
  type QueuedPetsWrite,
} from '../../src/lib/pets/personal-writes';
import { createScannerIntent, scannerDropNotice, type ScannerCapability } from '../../src/lib/scanner/personal-queue';
import { lateAnswerNotice } from '../../src/lib/scanner/late-notices';

// Audit 3 EH-23, part 2: the rest of a person's Pets writes on a phone or desktop (notes,
// weights, the history's deletes, a feeding's time, one-off doses, courses, the legacy card,
// Add pet and Edit pet) ride the personal offline queue to server operations. Here: the queue
// knows every kind and words it, the pending state the screens show while a write waits, the
// late notices of a refusal at sync, and a scan that no Pets screen writes Firestore or
// Storage itself any more (only a profile photo's upload, which cannot ride the queue).

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const OP = '0b7f1c2e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const entry = (capability: string, intent: Record<string, unknown>, extra: Partial<QueuedPetsWrite> = {}): QueuedPetsWrite => ({
  serverOpId: OP, kind: 'action', capability, intent, createdAt: '2026-12-01T15:00:00.000Z', uid: 'u1', ...extra,
});

const STEP_2: Array<[ScannerCapability, string]> = [
  ['pets.note.add', 'addNoteAction'],
  ['pets.note.pin', 'pinNoteAction'],
  ['pets.note.unpin', 'unpinNoteAction'],
  ['pets.note.editPinned', 'editNoteAction'],
  ['pets.note.delete', 'deleteNoteAction'],
  ['pets.weight.add', 'addWeightAction'],
  ['pets.log.delete', 'deleteLogAction'],
  ['pets.log.correctTime', 'correctFeedTimeAction'],
  ['pets.dose.oneOff', 'oneOffDoseAction'],
  ['pets.course.edit', 'saveCourseAction'],
  ['pets.course.finish', 'finishCourseAction'],
  ['pets.course.resume', 'resumeCourseAction'],
  ['pets.medication.confirmLegacy', 'confirmLegacyAction'],
  ['pets.medication.finishLegacy', 'finishLegacyAction'],
  ['pets.medication.mergeLegacy', 'mergeLegacyAction'],
  ['pets.pet.create', 'createPetAction'],
  ['pets.profile.edit', 'editPetAction'],
];

describe('the queue knows every step-2 Pets kind', () => {
  test('each is a queued action (no Undo), sent by its own server action, and worded when dropped', () => {
    const client = read('src/lib/scanner/scanner-client.ts');
    const actions = read('src/app/pets/personal-actions.ts');
    for (const [capability, action] of STEP_2) {
      const queued = createScannerIntent({ opId: OP, kind: 'action', uid: 'u1', householdId: 'h1', capability, intent: { petId: 'rex' } }, new Date());
      assert.equal(queued.capability, capability);
      assert.throws(() => createScannerIntent({ opId: OP, kind: 'undo', uid: 'u1', householdId: 'h1', capability, intent: {} }, new Date()), capability);
      assert.match(client, new RegExp(`'${capability.replace(/[.]/g, '[.]')}': ${action}`), `${capability} is sent by ${action}`);
      assert.match(actions, new RegExp(`export async function ${action}\\(`), action);
      const notice = scannerDropNotice([{ entry: queued, code: 'forbidden' }]);
      assert.match(notice ?? '', /log for pets/, capability);
      assert.doesNotMatch(notice ?? '', /undefined/, capability);
    }
  });
});

describe('pending state while a step-2 write waits on this device', () => {
  test('a waiting delete hides its entry from that list only; another pet\'s or kind\'s stays', () => {
    const del = entry('pets.log.delete', { petId: 'rex', kind: 'weights', logId: 'w1' });
    const delNote = entry('pets.note.delete', { petId: 'rex', noteId: 'n1' });
    assert.deepEqual([...pendingDeletes([del, delNote], 'rex', 'weights')], ['w1']);
    assert.deepEqual([...pendingDeletes([del, delNote], 'rex', 'notes')], ['n1']);
    assert.equal(pendingDeletes([del], 'rex', 'care-logs').size, 0);
    assert.equal(pendingDeletes([del], 'other', 'weights').size, 0);
    const list = [{ id: 'w1' }, { id: 'w2' }];
    assert.deepEqual(withoutDeleted(list, pendingDeletes([del], 'rex', 'weights')).map((w) => w.id), ['w2']);
    assert.equal(withoutDeleted(list, new Set()), list);
  });

  test('a waiting weighing, note and one-off dose show under the id the server will write, marked pending', () => {
    const [weight] = pendingWeights([entry('pets.weight.add', { petId: 'rex', value: 12.5, unit: 'lb', day: '2026-11-30', display: { byName: 'Max' } })], 'rex');
    assert.equal(weight.id, OP);
    assert.equal(weight.value, 12.5);
    assert.equal(weight.unit, 'lb');
    assert.equal(weight.pending, true);
    assert.equal(weight.loggedByName, 'Max');
    const notes = pendingNotes([
      entry('pets.note.add', { petId: 'rex', text: ' Allergic to chicken ', tag: 'health', pinned: true }),
      entry('pets.note.add', { petId: 'rex', text: 'Barked', day: '2026-11-30' }, { serverOpId: 'second' }),
    ], 'rex');
    assert.deepEqual(notes.map((note) => [note.id, note.pinned, note.text, note.pending]), [[OP, true, 'Allergic to chicken', true], ['second', false, 'Barked', true]]);
    const [dose] = pendingOneOffDoseLogs([entry('pets.dose.oneOff', { petId: 'rex', medication: 'Dewormer', dosage: '1 tablet', givenAt: '2026-12-01T14:00:00.000Z' })], 'rex');
    assert.equal(dose.id, OP);
    assert.equal(dose.oneOff, true);
    assert.equal(dose.medication, 'Dewormer');
    assert.equal(dose.date?.toISOString(), '2026-12-01T14:00:00.000Z');
    assert.equal(pendingOneOffDoseLogs([entry('pets.dose.oneOff', { petId: 'rex', medication: 'X', dosage: '' })], 'other').length, 0);
  });

  test('a waiting edit shows its text in place; a waiting pin or unpin marks the note pending', () => {
    const notes = [{ id: 'n1', text: 'Old', tag: 'behaviour' as unknown }, { id: 'n2', text: 'Other', tag: null as unknown }];
    const shown = withNoteChanges(notes, [
      entry('pets.note.editPinned', { petId: 'rex', noteId: 'n1', text: ' New ', tag: null }),
      entry('pets.note.pin', { petId: 'rex', noteId: 'n2' }, { serverOpId: 'pin' }),
    ], 'rex');
    assert.deepEqual(shown.map((note) => [note.text, note.tag, (note as { pending?: boolean }).pending]), [['New', null, true], ['Other', null, true]]);
    assert.equal(withNoteChanges(notes, [], 'rex'), notes);
  });

  test('every history shows its waiting writes and hides its waiting deletes', () => {
    assert.match(read('src/components/feeding-log.tsx'), /pendingDeletes\(pendingWrites, petId, 'feeding-logs'\)/);
    assert.match(read('src/components/care-log.tsx'), /pendingDeletes\(pendingWrites, petId, 'care-logs'\)/);
    const medication = read('src/components/medication-log.tsx');
    assert.match(medication, /pendingOneOffDoseLogs\(pendingWrites, petId\)/);
    assert.match(medication, /pendingDeletes\(pendingWrites, petId, 'medication-logs'\)/);
    const weights = read('src/components/pets/weight-card.tsx');
    assert.match(weights, /pendingWeights\(pendingWrites, pet\.id\)/);
    assert.match(weights, /pendingDeletes\(pendingWrites, pet\.id, 'weights'\)/);
    const notes = read('src/components/pets/notes-tab.tsx');
    assert.match(notes, /pendingNotes\(pendingWrites, petId\)/);
    assert.match(notes, /withNoteChanges\(/);
    assert.match(notes, /pendingDeletes\(pendingWrites, petId, 'notes'\)/);
  });
});

describe('a step-2 write refused when it synced is told once, by pet name', () => {
  test('each reason reads as plain words', () => {
    const note = { capability: 'pets.note.editPinned' as const, intent: { display: { petName: 'Rex' } } };
    assert.equal(lateAnswerNotice(note, { status: 'refused', reason: 'changed' }), 'Your note edit for Rex was not saved: someone changed it before it synced.');
    assert.equal(lateAnswerNotice(note, { status: 'saved' }), null);
    const dose = { capability: 'pets.dose.oneOff' as const, intent: { display: { petName: 'Rex' } } };
    assert.match(lateAnswerNotice(dose, { status: 'refused', reason: 'too-old' }) ?? '', /^Your one-off dose for Rex was not saved: it was more than 7 days ago[.]$/);
    const profile = { capability: 'pets.profile.edit' as const, intent: { display: { petName: 'Rex' } } };
    assert.match(lateAnswerNotice(profile, { status: 'refused', reason: 'duplicate-name' }) ?? '', /another pet already has that name/);
    assert.match(lateAnswerNotice(profile, { status: 'refused', reason: 'something-new' }) ?? '', /HomeHub refused it/);
  });
});

/** Pets client code: the Pets screens, their client APIs and the Pets library a browser loads. */
const PETS_CLIENT_ROOTS = ['src/components/pets', 'src/lib/pets', 'src/app/pets'];
const PETS_CLIENT_FILES = ['src/components/feeding-log.tsx', 'src/components/care-log.tsx', 'src/components/medication-log.tsx', 'src/components/pets-client.tsx', 'src/components/add-pet-dialog.tsx', 'src/components/edit-pet-dialog.tsx'];
/**
 * An older client's direct writes, still accepted by the rules until a rules-removal PR
 * (docs/modules/pets/README.md): kept for the rules tests, imported by no screen.
 */
const LEGACY_RUNNERS = ['src/lib/pets/feed-transaction.ts', 'src/lib/pets/medication-transaction.ts', 'src/lib/pets/profile-transaction.ts', 'src/lib/pets/record-transaction.ts'];
const WRITE = /\b(addDoc|setDoc|updateDoc|deleteDoc|writeBatch|runTransaction|uploadBytes|uploadBytesResumable|uploadString|deleteObject)\(|\b(tx|transaction|batch)\.(set|update|delete)\(/;
const walk = (dir: string): string[] => readdirSync(resolve(process.cwd(), dir)).flatMap((name) => {
  const path = join(dir, name).replace(/\\/g, '/');
  return statSync(resolve(process.cwd(), path)).isDirectory() ? walk(path) : /[.]tsx?$/.test(name) ? [path] : [];
});

describe('no Pets screen writes Firestore or Storage itself (EH-23)', () => {
  test('outside the server, only a profile photo\'s upload (and removing it again) is a client write', () => {
    const files = [...PETS_CLIENT_ROOTS.flatMap(walk), ...PETS_CLIENT_FILES].filter((path) => !LEGACY_RUNNERS.includes(path));
    assert.ok(files.length > 40, 'the scan sees the Pets code');
    const writes = files.flatMap((path) => read(path).split('\n').map((line, index) => ({ path, line: index + 1, text: line.trim() })))
      .filter(({ text }) => WRITE.test(text) && !text.startsWith('//') && !text.startsWith('*'));
    assert.deepEqual(writes.map(({ path, text }) => `${path}: ${text}`), [
      'src/components/pets/pet-profile-api.ts: await uploadBytes(storageRef, file, file.type ? { contentType: file.type } : undefined);',
      'src/components/pets/pet-profile-api.ts: await deleteObject(ref(getStorage(), path));',
    ]);
  });

  test('the older client\'s writers are imported by no file in src (their error types aside)', () => {
    const importers = walk('src').filter((path) => !LEGACY_RUNNERS.includes(path)).flatMap((path) => {
      const found = [...read(path).matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'[^']*(feed|medication|profile|record)-transaction'/g)];
      return found.flatMap((match) => match[1].split(',').map((name) => name.trim().replace(/^type\s+/, '')).filter((name) => /^run[A-Z]/.test(name)).map((name) => `${path}: ${name}`));
    });
    assert.deepEqual(importers, []);
  });
});

describe('course and legacy-card writes that are waiting (Codex review of PR 365)', () => {
  test('a waiting course write says it is waiting and what follows, never that it changed', () => {
    assert.equal(waitingCourseCopy({ status: 'saved' }, 'Gabapentin', 'x'), null);
    assert.equal(waitingCourseCopy({ status: 'already' }, 'Gabapentin', 'x'), null);
    const stored = waitingCourseCopy({ status: 'queued', durable: true }, 'Finishing Gabapentin', 'Its reminders stop once HomeHub confirms it.')!;
    assert.equal(stored.title, 'Waiting to send');
    assert.equal(stored.description, 'Finishing Gabapentin is waiting to send. Its reminders stop once HomeHub confirms it.');
    const held = waitingCourseCopy({ status: 'queued', durable: false }, 'Finishing Gabapentin', 'x')!;
    assert.match(held.description, /^Finishing Gabapentin is waiting to send\. Keep this page open/);
  });

  test('every course and legacy-card caller reads the outcome before announcing a change', () => {
    const form = read('src/components/pets/course-form-dialog.tsx');
    assert.match(form, /const outcome = await confirmLegacy\(/);
    assert.match(form, /const outcome = await saveCourse\(/);
    assert.equal(form.match(/waitingCourseCopy\(outcome,/g)?.length, 2);
    const dose = read('src/components/pets/give-dose-dialog.tsx');
    assert.match(dose, /const finished = await finishCourse\([\s\S]*?waitingCourseCopy\(finished,[\s\S]*?if \(waiting\) \{[\s\S]*?return true;[\s\S]*?const \{ dismiss \} = toast\(/, 'no "finished" and no Undo while waiting');
    assert.match(dose, /const resumed = await resumeCourse\([\s\S]*?waitingCourseCopy\(resumed,/);
    const legacy = read('src/components/pets/legacy-medication-card.tsx');
    assert.match(legacy, /const outcome = await action\(\);\s*toast\(waitingCourseCopy\(outcome,/);
    assert.match(legacy, /action: \(\) => Promise<PetsRecordOutcome>/);
  });
});
