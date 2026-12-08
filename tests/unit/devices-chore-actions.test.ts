import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { choreAnswerMeaning, queuedSendResult, SENDABLE_CAPABILITIES, UNDO_CAPABILITY_OF } from '../../src/lib/devices/device-action-answers';
import { DEVICE_CAPABILITIES, UNDO_OF, UNDO_PROVEN, requiredLevel } from '../../src/lib/devices/action-policy';
import { queueAllowed } from '../../src/lib/devices/offline-queue';

// Chore actions on the tablet (docs/modules/devices/README.md, "Device actions"): which
// capabilities the tablet sends, how each answer reads, which offer Undo, and the level
// and queue decisions that follow from the proven Undo and the points-PIN setting.

describe('what the tablet sends', () => {
  it('sends the chore capabilities, every Pets capability (F4b-1, F4b-2, and PE3-8 Add pet) but photos (their own server action) and the separate slot confirmation, the maintenance actions with a tablet action (M8b), shopping add, tick, Not bought, item edits, Remove and Put away with their Undo, and Message the house (HO3-5)', () => {
    const notSent = new Set(['pets.photo.upload', 'pets.slots.confirm']);
    const expected = [
      'chores.complete', 'chores.complete.undo', 'chores.take', 'chores.take.undo', 'chores.steps.tick', 'chores.steps.tick.undo',
      // CH3-7: add a one-time chore.
      'chores.create', 'chores.create.undo',
      ...DEVICE_CAPABILITIES.filter((capability) => capability.startsWith('pets.') && !notSent.has(capability)),
      'maintenance.complete', 'maintenance.complete.undo', 'maintenance.log', 'maintenance.log.undo', 'maintenance.snooze', 'maintenance.snooze.undo',
      'maintenance.editSchedules', 'maintenance.log.delete', 'maintenance.record.delete',
      'shopping.add', 'shopping.add.undo', 'shopping.tick', 'shopping.tick.undo',
      // SH3-7, SH3-8: the cart and the item sheet.
      'shopping.untick', 'shopping.untick.undo', 'shopping.editItem', 'shopping.editItem.undo', 'shopping.remove', 'shopping.remove.undo', 'shopping.putAway', 'shopping.putAway.undo',
      'pantry.useUp', 'pantry.useUp.undo', 'pantry.restock', 'pantry.restock.undo',
      'pantry.outOf', 'pantry.outOf.undo', 'pantry.discard', 'pantry.discard.undo', 'pantry.edit', 'pantry.move', 'pantry.delete',
      // OD-9 (b): no Undo, never queued.
      'house.message',
    ].sort();
    // Attachments are not on tablets: their delete is classified but never sent.
    assert.equal(SENDABLE_CAPABILITIES.has('maintenance.attachment.delete'), false);
    assert.deepEqual([...SENDABLE_CAPABILITIES].sort(), expected);
    for (const capability of notSent) assert.equal(SENDABLE_CAPABILITIES.has(capability as never), false, capability);
  });

  it('each action offers the Undo capability the server maps back to it', () => {
    for (const [action, undo] of Object.entries(UNDO_CAPABILITY_OF)) {
      assert.ok((UNDO_OF as Record<string, readonly string[]>)[undo!]?.includes(action), `${undo} reverses ${action}`);
    }
  });
});

describe('levels and the queue with the chore Undo proven', () => {
  it('complete and take are face-level, queueable; the points-PIN setting raises them to PIN', () => {
    for (const capability of ['chores.complete', 'chores.take'] as const) {
      assert.ok(UNDO_PROVEN.has(capability));
      assert.equal(requiredLevel(capability, { pointsPin: 'off', actorRole: 'child' }), 'face');
      assert.equal(requiredLevel(capability, { pointsPin: 'kids', actorRole: 'child' }), 'pin');
      assert.equal(requiredLevel(capability, { pointsPin: 'kids', actorRole: 'member' }), 'face');
      assert.equal(requiredLevel(capability, { pointsPin: 'everyone', actorRole: 'owner' }), 'pin');
      assert.equal(queueAllowed(capability, { pointsPin: 'off', actorRole: 'member' }), true);
      // A PIN-level action never waits in the queue.
      assert.equal(queueAllowed(capability, { pointsPin: 'everyone', actorRole: 'member' }), false);
    }
    // Pets feeding is proven (F4b-1): face, queueable, and never raised by the points PIN (D-P6).
    assert.equal(requiredLevel('pets.feed', { pointsPin: 'everyone', actorRole: 'member' }), 'face');
    assert.equal(queueAllowed('pets.feed', { pointsPin: 'everyone', actorRole: 'child' }), true);
    // Doses are proven (F4b-2): face and queueable; one given more than 12 hours ago is PIN, never queued.
    assert.equal(requiredLevel('pets.dose.give', { pointsPin: 'off', actorRole: 'member' }), 'face');
    assert.equal(queueAllowed('pets.dose.give', { pointsPin: 'off', actorRole: 'member' }), true);
    assert.equal(requiredLevel('pets.dose.give.old', { pointsPin: 'off', actorRole: 'member' }), 'pin');
    assert.equal(queueAllowed('pets.dose.give.old', { pointsPin: 'off', actorRole: 'member' }), false);
  });
});

describe('reading the answers', () => {
  it('a completion offers Undo; already done names who; early and missing are plain notices', () => {
    assert.deepEqual(choreAnswerMeaning('chores.complete', { outcome: { status: 'completed' } }, 'Dishes'), { undoable: true, message: 'Dishes: done.' });
    assert.deepEqual(choreAnswerMeaning('chores.complete', { outcome: { status: 'already', completion: { completedByName: 'Max' } } }, 'Dishes'),
      { undoable: false, notice: true, message: 'Already done by Max.' });
    assert.equal(choreAnswerMeaning('chores.complete', { outcome: { status: 'refused', refused: 'early' } }, 'Dishes').message, "That chore isn't due yet.");
    assert.equal(choreAnswerMeaning('chores.complete', { outcome: { status: 'refused', refused: 'missing' } }, 'Dishes').message, 'That chore is gone.');
  });

  it('a take offers Undo; a chore already yours does not (R3)', () => {
    assert.equal(choreAnswerMeaning('chores.take', { status: 'taken' }, 'Bins').undoable, true);
    assert.deepEqual(choreAnswerMeaning('chores.take', { status: 'already_yours' }, 'Bins'), { undoable: false, notice: true, message: "It's already yours." });
  });

  it('a step tick (CH3-1) offers Undo when it changed the step; already as asked, done or gone are notices', () => {
    assert.deepEqual(choreAnswerMeaning('chores.steps.tick', { result: { status: 'ticked' } }, 'Dishes: Top rack'), { undoable: true, message: 'Dishes: Top rack: ticked.' });
    assert.deepEqual(choreAnswerMeaning('chores.steps.tick', { result: { status: 'unticked' } }, 'Dishes: Top rack'), { undoable: true, message: 'Dishes: Top rack: not done yet.' });
    assert.deepEqual(choreAnswerMeaning('chores.steps.tick', { result: { status: 'unchanged' } }, 'Dishes: Top rack'), { undoable: false, notice: true, message: '' });
    assert.equal(choreAnswerMeaning('chores.steps.tick', { result: { status: 'completed' } }, 'x').message, 'That chore is already done.');
    assert.equal(choreAnswerMeaning('chores.steps.tick', { result: { status: 'gone' } }, 'x').message, 'That step is gone.');
    assert.equal(UNDO_CAPABILITY_OF['chores.steps.tick'], 'chores.steps.tick.undo');
  });

  it('a queued step tick: applied, or already as asked, counts; a completed chore or a gone step is dropped with why', () => {
    for (const status of ['ticked', 'unticked', 'unchanged']) assert.deepEqual(queuedSendResult('chores.steps.tick', { ok: true, data: { result: { status } } }), { ok: true });
    assert.deepEqual(queuedSendResult('chores.steps.tick', { ok: true, data: { result: { status: 'completed' } } }), { ok: false, code: 'invalid_input', reason: 'that chore was already done.' });
    assert.deepEqual(queuedSendResult('chores.steps.tick', { ok: true, data: { result: { status: 'gone' } } }), { ok: false, code: 'invalid_input', reason: 'that step is gone.' });
    for (const status of ['undone', 'already', 'not_applied']) assert.deepEqual(queuedSendResult('chores.steps.tick.undo', { ok: true, data: { status } }), { ok: true });
  });

  it('a step tick is face level and queueable, and the points PIN never raises it (a step earns nothing)', () => {
    for (const pointsPin of ['off', 'kids', 'everyone'] as const) {
      assert.equal(requiredLevel('chores.steps.tick', { pointsPin, actorRole: 'child' }), 'face');
      assert.equal(queueAllowed('chores.steps.tick', { pointsPin, actorRole: 'child' }), true);
    }
  });

  it('an added chore (CH3-7) offers Undo and names who it is for; a gone room or a refused person is a notice with what to do', () => {
    assert.deepEqual(choreAnswerMeaning('chores.create', { result: { status: 'created', choreId: 'c1', task: 'Wipe counters', assigneeUid: null } }, 'Add Wipe counters'),
      { undoable: true, message: 'Added Wipe counters.' });
    assert.deepEqual(choreAnswerMeaning('chores.create', { result: { status: 'created', choreId: 'c1', task: 'Wipe counters', assigneeUid: 'u2', assigneeName: 'Sam' } }, 'x'),
      { undoable: true, message: 'Added Wipe counters for Sam.' });
    assert.deepEqual(choreAnswerMeaning('chores.create', { result: { status: 'refused', reason: 'room_gone' } }, 'x'),
      { undoable: false, notice: true, message: 'That room is gone. Choose another.' });
    assert.equal(choreAnswerMeaning('chores.create', { result: { status: 'refused', reason: 'not_assignable' } }, 'x').message,
      "That person can't be given chores here. Choose Unassigned or someone else.");
    assert.equal(UNDO_CAPABILITY_OF['chores.create'], 'chores.create.undo');
  });

  it('a queued add counts once created; a refused one is dropped with why; its Undo answers all count', () => {
    assert.deepEqual(queuedSendResult('chores.create', { ok: true, data: { result: { status: 'created' } } }), { ok: true });
    const dropped = queuedSendResult('chores.create', { ok: true, data: { result: { status: 'refused', reason: 'room_gone' } } });
    assert.equal(dropped.ok, false);
    assert.equal((dropped as { code?: string }).code, 'invalid_input');
    for (const status of ['undone', 'already', 'not_applied']) assert.deepEqual(queuedSendResult('chores.create.undo', { ok: true, data: { status } }), { ok: true });
  });

  it('adding a chore is face level and queueable; the points-PIN setting raises it to PIN like Take (a reward is never set here)', () => {
    assert.ok(UNDO_PROVEN.has('chores.create'));
    assert.equal(requiredLevel('chores.create', { pointsPin: 'off', actorRole: 'child' }), 'face');
    assert.equal(queueAllowed('chores.create', { pointsPin: 'off', actorRole: 'member' }), true);
    assert.equal(requiredLevel('chores.create', { pointsPin: 'everyone', actorRole: 'owner' }), 'pin');
    assert.equal(queueAllowed('chores.create', { pointsPin: 'everyone', actorRole: 'member' }), false);
  });

  it('every Undo answer reads as undone', () => {
    for (const status of ['undone', 'untaken', 'already', 'not_applied']) {
      assert.deepEqual(choreAnswerMeaning('chores.complete.undo', { status }, 'Dishes'), { undoable: false, message: 'Undone.' });
    }
  });
});

describe('Message the house from a tablet (HO3-5, OD-9 b)', () => {
  it('reads sent and duplicate answers without an Undo; anything else is a retryable notice', () => {
    assert.deepEqual(choreAnswerMeaning('house.message', { result: { status: 'sent', id: 'n1' } }, 'Dinner is ready.'), { undoable: false, message: 'Sent to the house: Dinner is ready.' });
    assert.deepEqual(choreAnswerMeaning('house.message', { result: { status: 'duplicate', id: 'n1' } }, 'Dinner is ready.'), { undoable: false, message: 'Already sent just now: Dinner is ready.' });
    assert.deepEqual(choreAnswerMeaning('house.message', {}, 'Dinner is ready.'), { undoable: false, notice: true, message: "Couldn't send. Try again." });
    assert.equal(UNDO_CAPABILITY_OF['house.message' as keyof typeof UNDO_CAPABILITY_OF], undefined);
  });

  it('is plain face level and never queued, whatever the points-PIN setting', () => {
    for (const pointsPin of ['off', 'kids', 'everyone'] as const) {
      for (const actorRole of ['owner', 'admin'] as const) {
        assert.equal(requiredLevel('house.message', { pointsPin, actorRole }), 'face', `${pointsPin} ${actorRole}`);
        assert.equal(queueAllowed('house.message', { pointsPin, actorRole }), false, `${pointsPin} ${actorRole}`);
      }
    }
  });
});
