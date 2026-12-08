import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addChoreChips, choreAssigneeOptions, COMMON_CHORES, newChoreIntent, TABLET_CHORE_NAME_MAX } from '../../src/lib/devices/tablet-sections';
import { CHORE_LIBRARY_LIMIT, choreLibrary } from '../../src/lib/dashboard/facts';

// Add a chore on the tablet (CH3-7; docs/modules/devices/README.md, "Tablet shell", Chores):
// the library offered as chips, who may be named, and the intent that is sent (nothing else).

describe('the chore library section fact (CH3-7)', () => {
  it('each name once (first by id), sorted by name, with its rooms; nameless templates are skipped; capped', () => {
    const library = choreLibrary([
      { id: 'b', task: 'Wipe counters', roomIds: ['kitchen'] },
      { id: 'a', task: 'wipe counters', roomIds: ['bath'] },
      { id: 'c', task: 'Dust shelves', roomIds: ['living'], points: 40 },
      { id: 'd', task: '   ' },
    ] as never);
    assert.deepEqual(library, [
      { id: 'c', task: 'Dust shelves', roomIds: ['living'] },
      { id: 'a', task: 'wipe counters', roomIds: ['bath'] },
    ]);
    const many = Array.from({ length: CHORE_LIBRARY_LIMIT + 5 }, (_, index) => ({ id: `t${index}`, task: `Task ${String(index).padStart(3, '0')}`, roomIds: [] }));
    assert.equal(choreLibrary(many as never).length, CHORE_LIBRARY_LIMIT);
  });
});

describe('Add a chore chips', () => {
  const library = [
    { id: '1', task: 'Dust shelves', roomIds: ['living'] },
    { id: '2', task: 'Load dishwasher', roomIds: ['kitchen'] },
    { id: '3', task: 'Wipe counters', roomIds: ['kitchen', 'bath'] },
  ];

  it("this room's library chores first, then the rest, then the common chores the library lacks", () => {
    assert.deepEqual(addChoreChips(library, 'kitchen'), ['Load dishwasher', 'Wipe counters', 'Dust shelves', 'Wash dishes', 'Sweep floor', 'Take out trash']);
  });

  it('with no library, the common chores; at most the limit; each name once whatever its case', () => {
    assert.deepEqual(addChoreChips([], null), [...COMMON_CHORES]);
    assert.equal(addChoreChips(library, null, 2).length, 2);
    assert.deepEqual(addChoreChips([{ id: '1', task: 'sweep FLOOR', roomIds: [] }], null), ['sweep FLOOR', 'Wash dishes', 'Wipe counters', 'Take out trash']);
  });
});

describe('who a chore added on a tablet may name', () => {
  it('people with accounts only: no kid profiles (HO-15d) and no guests, by name', () => {
    const roster = [
      { uid: 'u2', name: 'Sam', role: 'member', kind: 'account' },
      { uid: 'k1', name: 'Kid', role: 'child', kind: 'identity' },
      { uid: 'g1', name: 'Guest', role: 'guest', kind: 'account' },
      { uid: 'u1', name: 'Alex', role: 'owner', kind: 'account' },
      { uid: 'c1', name: 'Child', role: 'child', kind: 'account' },
    ];
    assert.deepEqual(choreAssigneeOptions(roster).map((person) => person.uid), ['u1', 'c1', 'u2']);
  });
});

describe('the intent sent', () => {
  it('only the name, room, day and assignee: never a reward, steps, notes or a repeat', () => {
    const intent = newChoreIntent({ task: '  Wipe   counters ', roomId: 'kitchen', day: '2026-12-08', assignee: { kind: 'none' } });
    assert.deepEqual(intent, { task: 'Wipe counters', roomId: 'kitchen', day: '2026-12-08', assignee: { kind: 'none' } });
    assert.deepEqual(Object.keys(intent!).sort(), ['assignee', 'day', 'roomId', 'task']);
  });

  it('no room (or the general room) is "around the house"; an empty or overlong name sends nothing', () => {
    assert.equal(newChoreIntent({ task: 'x', roomId: null, day: '2026-12-08', assignee: { kind: 'actor' } })!.roomId, '');
    assert.equal(newChoreIntent({ task: 'x', roomId: 'general', day: '2026-12-08', assignee: { kind: 'actor' } })!.roomId, '');
    assert.equal(newChoreIntent({ task: '   ', roomId: null, day: '2026-12-08', assignee: { kind: 'none' } }), null);
    assert.equal(newChoreIntent({ task: 'x'.repeat(TABLET_CHORE_NAME_MAX + 1), roomId: null, day: '2026-12-08', assignee: { kind: 'none' } }), null);
  });
});
