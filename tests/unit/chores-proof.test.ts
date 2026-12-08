import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { PHOTO_REFUSAL, isProofPathFor, needsPhotoProof, pendingProofs, proofPath, readProof } from '../../src/lib/chores/proof';
import { chorePoints } from '../../src/lib/chores/stats';
import { collapseMissedRecurring } from '../../src/lib/chores/list';
import type { ChoreRecord } from '../../src/lib/chores/dates';
import { awaitingPhotoReview } from '../../functions/src/shared/missed';
import { PHOTO_HOLD_WEEKS, photoHoldsWeek, photoWaitingInWeek } from '../../functions/src/shared/chore-points';
import { ORPHAN_PROOF_GRACE_MS, orphanProofPhotos, proofPhotoChoreId } from '../../functions/src/shared/proof-photos';

describe('photo proof for kids (CH-30)', () => {
  it('asks only kids, only for library chores that want a photo', () => {
    assert.equal(needsPhotoProof('child', { requiresPhoto: true }), true);
    assert.equal(needsPhotoProof('member', { requiresPhoto: true }), false);
    assert.equal(needsPhotoProof('child', { requiresPhoto: false }), false);
    assert.equal(needsPhotoProof('child', null), false);
  });

  it('accepts only a photo in this chore\'s folder, named for the uploader', () => {
    const path = proofPath('h1', 'dishes-general-2026-11-27', 'kid1', 'AbCdEf123456', 'jpg');
    assert.equal(path, 'households/h1/chore-proofs/dishes-general-2026-11-27/kid1-AbCdEf123456.jpg');
    assert.equal(isProofPathFor(path, 'h1', 'dishes-general-2026-11-27', 'kid1'), true);
    assert.equal(isProofPathFor(path, 'h2', 'dishes-general-2026-11-27', 'kid1'), false, 'another household');
    assert.equal(isProofPathFor(path, 'h1', 'laundry', 'kid1'), false, 'another chore');
    assert.equal(isProofPathFor(path, 'h1', 'dishes-general-2026-11-27', 'kid2'), false, 'someone else\'s photo');
    assert.equal(isProofPathFor('households/h1/chore-proofs/dishes/../x/kid1-AbCdEf123456.jpg', 'h1', 'dishes', 'kid1'), false);
    assert.equal(isProofPathFor('households/h1/chore-proofs/dishes/kid1-AbCdEf123456.exe', 'h1', 'dishes', 'kid1'), false);
    assert.equal(isProofPathFor(42, 'h1', 'dishes', 'kid1'), false);
  });

  it('reads a stored proof and lists the pending ones, oldest first', () => {
    assert.equal(readProof({ status: 'approved' }), null);
    assert.equal(readProof(null), null);
    const pending = (id: string, at: string) => ({ id, isCompleted: false, proof: { status: 'pending', submittedByUid: 'kid', submittedByName: 'Kid', submittedAt: at, photoPath: 'p' } });
    const list = pendingProofs([
      pending('b', '2026-11-27T12:00:00.000Z'),
      pending('a', '2026-11-27T09:00:00.000Z'),
      { id: 'c', isCompleted: false, proof: { status: 'rejected', submittedByUid: 'kid', submittedAt: '2026-11-27T08:00:00.000Z' } },
      { id: 'd', isCompleted: true, proof: { status: 'pending', submittedByUid: 'kid', submittedAt: '2026-11-27T08:00:00.000Z' } },
    ]);
    assert.deepEqual(list.map(chore => chore.id), ['a', 'b']);
  });

  it('earns nothing while pending: an open chore has no points', () => {
    assert.equal(chorePoints({ isCompleted: false, originalDueDate: '2026-11-27', dueDate: '' }), 0);
  });

  it('is enforced on the server completion and in the rules, and mirrored on the page', () => {
    const server = readFileSync(resolve(process.cwd(), 'src/lib/server/chore-completion.ts'), 'utf8');
    assert.match(server, /return \{ choreId, status: 'refused', refused: 'photo' \}/);
    const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.match(rules, /choreClientCompletionNeedsNoPhoto\(householdId\) &&/);
    // Server-only chore fields: the photo, and (CH3-7) the tablet-added marker after it.
    assert.match(rules, /'occurrenceKey', 'proof', 'noReward'\]/);
    const storage = readFileSync(resolve(process.cwd(), 'storage.rules'), 'utf8');
    assert.match(storage, /match \/households\/\{householdId\}\/chore-proofs\/\{choreId\}\/\{fileName\}/);
    const page = readFileSync(resolve(process.cwd(), 'src/components/chore-chart-client.tsx'), 'utf8');
    assert.match(page, /else if \(needsPhoto\(chore\)\) \{/);
  });

  it('keeps a day with a waiting photo from expiring as missed, in both upkeep checks', () => {
    assert.equal(awaitingPhotoReview({ proof: { status: 'pending' } }), true);
    assert.equal(awaitingPhotoReview({ proof: { status: 'rejected' } }), false);
    assert.equal(awaitingPhotoReview({ proof: null }), false);
    assert.equal(awaitingPhotoReview({}), false);
    const upkeep = readFileSync(resolve(process.cwd(), 'functions/src/reminders.ts'), 'utf8');
    assert.match(upkeep, /data\.isCompleted !== true &&\s+!awaitingPhotoReview\(data\)/, 'the guarded delete');
    assert.match(upkeep, /if \(awaitingPhotoReview\(chore\)\) continue;/, 'the selection');
  });

  it('holds a closed week\'s snapshot while a photo sent that week waits', () => {
    const dayOf = (instant: Date) => instant.toISOString().slice(0, 10);
    const waiting = (submittedAt: string, extra: Record<string, unknown> = {}) => ({ isCompleted: false, proof: { status: 'pending', submittedAt }, ...extra });
    assert.equal(photoWaitingInWeek([waiting('2026-11-29T18:00:00.000Z')], '2026-11-23', dayOf), true, 'Sunday of that week');
    assert.equal(photoWaitingInWeek([waiting('2026-11-23T00:30:00.000Z')], '2026-11-23', dayOf), true, 'its Monday');
    assert.equal(photoWaitingInWeek([waiting('2026-11-30T09:00:00.000Z')], '2026-11-23', dayOf), false, 'sent the week after');
    assert.equal(photoWaitingInWeek([waiting('2026-11-22T09:00:00.000Z')], '2026-11-23', dayOf), false, 'sent the week before');
    assert.equal(photoWaitingInWeek([waiting('2026-11-27T09:00:00.000Z', { isCompleted: true })], '2026-11-23', dayOf), false);
    assert.equal(photoWaitingInWeek([{ isCompleted: false, proof: { status: 'rejected', submittedAt: '2026-11-27T09:00:00.000Z' } }], '2026-11-23', dayOf), false);
    assert.equal(photoWaitingInWeek([{ isCompleted: false, proof: { status: 'pending', submittedAt: 'nope' } }], '2026-11-23', dayOf), false);
    const upkeep = readFileSync(resolve(process.cwd(), 'functions/src/reminders.ts'), 'utf8');
    assert.match(upkeep, /const waiting = photoHoldsWeek\(input\.chores, weekStart, input\.today,/);
    // Held at most PHOTO_HOLD_WEEKS weeks after the week closed (inside the 90-day retention).
    const sunday = [waiting('2026-11-29T18:00:00.000Z')];
    assert.equal(PHOTO_HOLD_WEEKS, 4);
    assert.equal(photoHoldsWeek(sunday, '2026-11-23', '2026-11-30', dayOf), true);
    assert.equal(photoHoldsWeek(sunday, '2026-11-23', '2026-12-27', dayOf), true);
    assert.equal(photoHoldsWeek(sunday, '2026-11-23', '2026-12-28', dayOf), false);
    assert.ok(7 * (PHOTO_HOLD_WEEKS + 1) < 90);
    assert.match(upkeep, /\.where\("kind", "==", "week-deferred"\)/, 'held weeks are finished later');
  });

  it('tells a kid on the dashboard and the calendar that the chore needs a photo, never that it was deleted', () => {
    assert.match(PHOTO_REFUSAL.description('Dishes'), /^Dishes needs a photo\./);
    for (const file of ['src/components/dashboard/one-tap.tsx', 'src/components/chores/calendar/household-calendar.tsx']) {
      const source = readFileSync(resolve(process.cwd(), file), 'utf8');
      assert.match(source, /outcome\.refused === 'photo'\) [\s\S]{0,160}PHOTO_REFUSAL/, file);
    }
  });

  it('reviews the photo the reviewer saw, and caches images by photo, not by chore', () => {
    const list = readFileSync(resolve(process.cwd(), 'src/components/chores/photo-proof.tsx'), 'utf8');
    assert.match(list, /urls\[proof\.photoPath\]/);
    assert.doesNotMatch(list, /urls\[chore\.id\]/);
    assert.match(list, /reviewProofOnServer\(householdId, chore\.id, approve, photoPath\)/);
  });

  it('finds the photos nothing points at, past the grace period', () => {
    const now = Date.parse('2026-11-28T12:00:00.000Z');
    const old = now - ORPHAN_PROOF_GRACE_MS;
    const path = (chore: string, file: string) => `households/h1/chore-proofs/${chore}/${file}`;
    assert.equal(proofPhotoChoreId(path('dishes', 'kid-AbCdEf.jpg'), 'h1'), 'dishes');
    assert.equal(proofPhotoChoreId(path('dishes', 'kid-AbCdEf.jpg'), 'h2'), null);
    assert.equal(proofPhotoChoreId('households/h1/chore-proofs/dishes/x/y.jpg', 'h1'), null);
    const chores = new Map<string, unknown>([
      ['waiting', { isCompleted: false, proof: { status: 'pending', photoPath: path('waiting', 'kid-1.jpg') } }],
      ['sentBack', { isCompleted: false, proof: { status: 'rejected', photoPath: null } }],
      ['done', { isCompleted: true, proof: { status: 'pending', photoPath: path('done', 'kid-3.jpg') } }],
    ]);
    const files = [
      { name: path('waiting', 'kid-1.jpg'), createdMs: old },
      { name: path('waiting', 'kid-2.jpg'), createdMs: old },
      { name: path('sentBack', 'kid-1.jpg'), createdMs: old },
      { name: path('done', 'kid-3.jpg'), createdMs: old },
      { name: path('gone', 'kid-4.jpg'), createdMs: old },
      { name: path('gone', 'kid-5.jpg'), createdMs: now - 1000 },
      { name: path('gone', 'kid-6.jpg'), createdMs: null },
    ];
    assert.deepEqual(orphanProofPhotos(files, chores, 'h1', now), [
      path('waiting', 'kid-2.jpg'), path('sentBack', 'kid-1.jpg'), path('done', 'kid-3.jpg'), path('gone', 'kid-4.jpg'),
    ]);
    const upkeep = readFileSync(resolve(process.cwd(), 'functions/src/index.ts'), 'utf8');
    assert.match(upkeep, /await sweepOrphanProofPhotos\(db, proofBucket,/);
  });

  it('never folds a day with a photo into a later day\'s missed count, so a photo sent back can be sent again', () => {
    const day = (id: string, originalDueDate: string, proof?: unknown) => ({
      id, task: 'Dishes', templateId: 'dishes', roomIds: ['kitchen'], assignedToUid: 'kid', isCompleted: false, dueDate: '', originalDueDate, ...(proof ? { proof } : {}),
    }) as unknown as ChoreRecord;
    const entries = collapseMissedRecurring([
      day('mon', '2026-11-23'),
      day('tue', '2026-11-24', { status: 'rejected', submittedByUid: 'kid', submittedAt: '2026-11-24T18:00:00.000Z', photoPath: null }),
      day('wed', '2026-11-25', { status: 'pending', submittedByUid: 'kid', submittedAt: '2026-11-25T18:00:00.000Z', photoPath: 'p' }),
      day('thu', '2026-11-26'),
    ], new Set(['dishes']));
    assert.deepEqual(entries.map(entry => [entry.chore.id, entry.missed.map(missed => missed.id)]), [['tue', []], ['wed', []], ['thu', ['mon']]]);
  });

  it('keeps a Try again on a photo that failed to load', () => {
    const list = readFileSync(resolve(process.cwd(), 'src/components/chores/photo-proof.tsx'), 'utf8');
    assert.match(list, /proof\.photoPath && !url && <Button/);
    assert.match(list, /url === null \? 'Try again' : 'View photo'/);
  });
});
