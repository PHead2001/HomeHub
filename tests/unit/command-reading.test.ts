import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { choreAnswer, choreWork, CHORES_UNREADABLE, contentWords, nextHouseholdDay, readCommand, shoppingAnswer, type ReadingContext } from '../../src/lib/dashboard/command-reading';
import { householdToday } from '../../src/lib/household-day';
import { allReadable } from '../../src/lib/dashboard/quick-add-preview';
import { parseQuickAdd, parseQuickAddClauses, petsOfKind, type QuickAddContext } from '../../src/lib/dashboard/quick-add';
import type { ChoreEntry } from '../../src/lib/dashboard/facts';

const members = [
  { uid: 'owner', email: 'alex@example.test', name: 'Alex Owner' },
  { uid: 'sam', email: 'sam.member@example.test', name: 'Sam Member' },
];
const pets = [
  { id: 'maple', name: 'Maple', species: 'Dog' },
  { id: 'oreo', name: 'Oreo', species: 'Dog' },
  { id: 'pixel', name: 'Pixel', species: 'Cat' },
];
const lists = [{ id: 'weekly-groceries', name: 'Weekly Groceries', type: 'Grocery' }, { id: 'costco', name: 'Costco Run', type: 'Grocery' }];
const reading: ReadingContext = { members, pets, lists };
const context: QuickAddContext = { now: new Date(2026, 7, 1, 12), viewer: { uid: 'owner', email: 'alex@example.test' }, members, pets, lists };

const kind = (text: string) => readCommand(text, reading).kind;

describe('readCommand: questions are never actions (QA3-1)', () => {
  it('reads "whats due today" as a chores question about today', () => {
    for (const text of ['whats due today', "What's due today?", 'What’s due today?', 'what is due today', 'WHATS DUE TODAY']) {
      const read = readCommand(text, reading);
      assert.equal(read.kind, 'question', text);
      if (read.kind !== 'question') continue;
      assert.equal(read.topic, 'chores', text);
      assert.equal(read.day, 'today', text);
      assert.equal(read.who, null, text);
    }
  });

  it('reads chores questions about tomorrow, overdue, me and a member', () => {
    const tomorrow = readCommand('what is due tomorrow', reading);
    assert.equal(tomorrow.kind === 'question' && tomorrow.day, 'tomorrow');
    const late = readCommand('anything overdue?', reading);
    assert.equal(late.kind === 'question' && late.day, 'overdue');
    const mine = readCommand('what do I have to do today', reading);
    assert.equal(mine.kind === 'question' && mine.who, 'me');
    const sam = readCommand('how many chores does Sam have today?', reading);
    assert.equal(sam.kind === 'question' && sam.who !== null && sam.who !== 'me' && sam.who.uid, 'sam');
  });

  it('reads "Did anyone feed the dogs?" as a feeding lookup for the dogs', () => {
    const read = readCommand('Did anyone feed the dogs?', reading);
    assert.equal(read.kind, 'question');
    if (read.kind !== 'question') return;
    assert.equal(read.topic, 'feeding');
    assert.deepEqual(read.pets.map((pet) => pet.id), ['maple', 'oreo']);
    const named = readCommand('when was Pixel fed', reading);
    assert.deepEqual(named.kind === 'question' && named.pets.map((pet) => pet.id), ['pixel']);
    const every = readCommand('has everyone eaten?', reading);
    assert.equal(every.kind === 'question' && every.pets.length, 3);
  });

  it('reads shopping questions with the list they name', () => {
    const read = readCommand("what's on the Costco Run list?", reading);
    assert.equal(read.kind === 'question' && read.topic, 'shopping');
    assert.equal(read.kind === 'question' && read.list?.id, 'costco');
    const any = readCommand('do we need milk?', reading);
    assert.equal(any.kind === 'question' && any.topic, 'shopping');
  });

  it('keeps other questions as questions with their content words for search', () => {
    const read = readCommand('where is the drill?', reading);
    assert.equal(read.kind === 'question' && read.topic, 'other');
    assert.equal(read.kind === 'question' && read.search, 'drill');
    assert.equal(kind('is the dishwasher clean'), 'question');
    assert.equal(kind('milk?'), 'question');
  });
});

describe('readCommand: requests, negations and statements (QA3-1)', () => {
  it('turns a polite request into the action it asks for', () => {
    const read = readCommand('Can you add milk to groceries?', reading);
    assert.deepEqual(read, { kind: 'action', text: 'add milk to groceries' });
    assert.deepEqual(readCommand('could you please add eggs to the Costco Run list, thanks', reading), { kind: 'action', text: 'add eggs to the costco run list' });
    assert.deepEqual(readCommand('please feed maple', reading), { kind: 'action', text: 'feed maple' });
  });

  it('prepares nothing for a negation', () => {
    for (const text of ["Don't add milk", 'Don’t add milk', 'dont add milk', 'do not buy eggs', 'please don\'t feed maple', 'never mind', 'no, don\'t']) {
      assert.equal(kind(text), 'negation', text);
    }
    assert.equal(readCommand("Don't add milk", reading).kind === 'negation' && (readCommand("Don't add milk", reading) as { search: string }).search, 'milk');
  });

  it('leaves statements and orders to the parser', () => {
    for (const text of ['Fed the dogs', 'Remind me to feed the dogs', 'milk and eggs', 'can opener', 'cans of tuna', 'do the dishes tomorrow', 'dishwasher', 'vacuum Friday for Sam', 'could sam deal with the recycling, a tuesdayish job', 'can anyone pick up milk?']) {
      assert.equal(kind(text), 'action', text);
    }
    assert.equal(kind('   '), 'empty');
  });

  it('keeps the original wording of a plain action', () => {
    assert.deepEqual(readCommand('Vacuum Friday for Sam', reading), { kind: 'action', text: 'Vacuum Friday for Sam' });
  });

  it('drops question words from the search text', () => {
    assert.equal(contentWords('What’s due for the kitchen today?'), 'kitchen');
  });
});

describe('the owner sentences end to end (QA3-1)', () => {
  const parse = (text: string) => {
    const read = readCommand(text, reading);
    return read.kind === 'action' ? parseQuickAdd(read.text, context) : null;
  };

  it('never offers a chore for a question', () => {
    assert.equal(parse('whats due today'), null);
    assert.equal(parse("What's due today?"), null);
    assert.equal(parse('Did anyone feed the dogs?'), null);
  });

  it('prepares the add for a polite request', () => {
    const intent = parse('Can you add milk to groceries?');
    assert.equal(intent?.kind, 'shopping');
    if (intent?.kind !== 'shopping') return;
    assert.equal(intent.explicit, true);
    assert.deepEqual(intent.items, [{ name: 'Milk', quantity: 1 }]);
  });

  it('prepares one feeding per dog for "Fed the dogs"', () => {
    const intent = parse('Fed the dogs');
    assert.equal(intent?.kind, 'feeding');
    const stack = parseQuickAddClauses('Fed the dogs', context);
    assert.deepEqual(stack?.map((entry) => entry.kind === 'feeding' && entry.pet.id), ['maple', 'oreo']);
  });

  it('prepares a chore (never a feeding) for "Remind me to feed the dogs"', () => {
    const intent = parse('Remind me to feed the dogs');
    assert.equal(intent?.kind, 'chore');
    assert.equal(intent?.kind === 'chore' && intent.task, 'Feed the dogs');
  });

  it('prepares nothing for "Don\'t add milk"', () => {
    assert.equal(parse("Don't add milk"), null);
  });
});

describe('petsOfKind (QA3-1)', () => {
  it('finds every pet of a plural kind and the only one of a singular kind', () => {
    assert.deepEqual(petsOfKind('the dogs', pets).map((pet) => pet.id), ['maple', 'oreo']);
    assert.deepEqual(petsOfKind('the cat', pets).map((pet) => pet.id), ['pixel']);
    assert.deepEqual(petsOfKind('the pets', pets).length, 3);
  });

  it('names nobody for a singular kind that fits several pets, or none', () => {
    assert.deepEqual(petsOfKind('the dog', pets), []);
    assert.deepEqual(petsOfKind('the birds', pets), []);
    assert.deepEqual(petsOfKind('the kitchen', pets), []);
  });
});

const entry = (task: string, due: ChoreEntry['due'], mine = false, assigneeKey = ''): ChoreEntry => ({ id: task, task, dueLabel: '', overdue: due === 'overdue', mine, due, assigneeKey });

describe('choreAnswer and shoppingAnswer (QA3-1)', () => {
  const work = [entry('Unload the dishwasher', 'today', true, 'owner'), entry('Water plants', 'today', false, 'sam'), entry('Take out trash', 'overdue', false, 'sam')];

  it('counts what is due today, with the overdue count', () => {
    assert.deepEqual(choreAnswer(work, { day: 'today', who: null }), { title: '2 chores due today · 1 overdue', detail: 'Unload the dishwasher, Water plants' });
  });

  it('answers for me and for a member', () => {
    assert.deepEqual(choreAnswer(work, { day: 'today', who: 'me' }), { title: '1 chore due today for you', detail: 'Unload the dishwasher' });
    assert.equal(choreAnswer(work, { day: 'today', who: members[1] }).title, '1 chore due today for Sam · 1 overdue');
  });

  it('answers overdue and empty days', () => {
    assert.deepEqual(choreAnswer(work, { day: 'overdue', who: null }), { title: '1 chore overdue', detail: 'Take out trash' });
    assert.deepEqual(choreAnswer([], { day: 'tomorrow', who: null }), { title: 'Nothing due tomorrow' });
  });

  it('lists a shopping list', () => {
    assert.deepEqual(shoppingAnswer('Weekly Groceries', ['Milk', 'Eggs']), { title: '2 items on Weekly Groceries', detail: 'Milk, Eggs' });
    assert.deepEqual(shoppingAnswer('Costco Run', []), { title: 'Nothing needed on Costco Run' });
    // A list whose items could not be read is unknown, never "nothing needed".
    assert.deepEqual(shoppingAnswer('Costco Run', [], true), { title: "Couldn't read Costco Run", detail: 'Open the list to see what is needed' });
  });
});

describe('"tomorrow" is the household\'s next calendar day (QA3-1)', () => {
  const zone = 'America/New_York';
  it('steps by a date key across daylight-saving changes, never by 24 hours', () => {
    // 00:30 on the day clocks fall back (Nov 1, 2026): 24 hours later is still Nov 1.
    const fallBack = new Date('2026-11-01T04:30:00Z');
    assert.equal(householdToday(zone, fallBack), '2026-11-01');
    assert.equal(householdToday(zone, nextHouseholdDay(zone, fallBack)), '2026-11-02');
    // 23:30 the evening before clocks spring forward (Mar 7, 2026): 24 hours later is Mar 9.
    const springForward = new Date('2026-03-08T04:30:00Z');
    assert.equal(householdToday(zone, springForward), '2026-03-07');
    assert.equal(householdToday(zone, nextHouseholdDay(zone, springForward)), '2026-03-08');
    // An ordinary day and a year end.
    assert.equal(householdToday(zone, nextHouseholdDay(zone, new Date('2026-12-31T23:00:00Z'))), '2027-01-01');
  });

  it('answers tomorrow with the chores due on that date, not today\'s', () => {
    const source = {
      chores: [
        { id: 'today', task: 'Water plants', dueDate: '2026-11-01', originalDueDate: '2026-11-01', isCompleted: false },
        { id: 'tomorrow', task: 'Take bins out', dueDate: '2026-11-02', originalDueDate: '2026-11-02', isCompleted: false },
      ],
      rooms: [], templates: [], members: [],
    };
    const viewer = { uid: 'owner', email: 'alex@example.test' };
    const at = new Date('2026-11-01T04:30:00Z');
    const due = (day: 'today' | 'tomorrow') => choreWork(source, viewer, at, zone, day).filter((entry) => entry.due === 'today').map((entry) => entry.task);
    assert.deepEqual(due('today'), ['Water plants']);
    assert.deepEqual(due('tomorrow'), ['Take bins out']);
  });
});

describe('shopping wording decides before feeding words (QA3-1)', () => {
  const withDogFood: ReadingContext = { members, pets, lists: [...lists, { id: 'dog-food', name: 'Dog Food', type: 'Pets' }] };
  const topicOf = (text: string, context = withDogFood) => {
    const read = readCommand(text, context);
    return read.kind === 'question' ? { topic: read.topic, list: read.list?.id ?? null } : read.kind;
  };
  it('reads a named list, even one whose name holds a feeding word, as that list', () => {
    assert.deepEqual(topicOf("What's on the dog food list?"), { topic: 'shopping', list: 'dog-food' });
    assert.deepEqual(topicOf('what is on dog food'), { topic: 'shopping', list: 'dog-food' });
  });
  it('reads shopping wording with a feeding word as shopping', () => {
    assert.deepEqual(topicOf('do we need dog food?', reading), { topic: 'shopping', list: null });
    assert.deepEqual(topicOf("what's on the list for dinner?", reading), { topic: 'shopping', list: null });
  });
  it('still reads feeding questions as feedings', () => {
    assert.deepEqual(topicOf('Did anyone feed the dogs?'), { topic: 'feeding', list: null });
    assert.deepEqual(topicOf('when did Maple eat dinner?'), { topic: 'feeding', list: null });
  });
});

describe('chores answered only from reads that are known (QA3-1)', () => {
  const snap = (empty: boolean, fromCache: boolean) => ({ empty, metadata: { fromCache } });
  it('treats a failed read or an empty offline cache as unknown', () => {
    assert.equal(allReadable([snap(false, false), snap(true, false), snap(false, true)]), true);
    assert.equal(allReadable([snap(false, false), snap(true, true)]), false);
    assert.equal(allReadable([snap(false, false), null]), false);
  });
  it('says the chores could not be read rather than "Nothing due"', () => {
    assert.deepEqual(CHORES_UNREADABLE, { title: "Couldn't read the chores", detail: 'Open Chores to see what is due' });
  });
});
