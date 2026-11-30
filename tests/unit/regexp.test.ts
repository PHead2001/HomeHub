import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { escapeRegExp } from '../../src/lib/regexp';
import { findAssignee, findDate, parseQuickAdd, type QuickAddContext } from '../../src/lib/dashboard/quick-add';

// Saturday, 1 August 2026, local noon.
const now = new Date(2026, 7, 1, 12, 0, 0);

describe('escapeRegExp', () => {
  test('every syntax character matches only itself', () => {
    const text = 'a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o';
    const pattern = new RegExp(`^${escapeRegExp(text)}$`);
    assert.equal(pattern.test(text), true);
    assert.equal(pattern.test('aXb*c+d?e^f$g{h}i(j)k|l[m]n\\o'), false);
    assert.equal(new RegExp(escapeRegExp('(.*)+'), 'u').test('(.*)+'), true);
    assert.equal(escapeRegExp('plain words 12/3'), 'plain words 12/3');
  });
});

describe('quick add consumes matched text literally (CodeQL js/regex-injection)', () => {
  test('weekday, month and numeric dates are consumed as before', () => {
    const weekday = findDate('mow the lawn next Saturday', now);
    assert.equal(weekday?.consumed.source, '\\b(next |this |on |by |due )?saturday\\b');
    assert.equal(weekday?.consumed.test('mow NEXT SATURDAY'), true);
    const short = findDate('bins on wed', now);
    assert.equal(short?.consumed.exec('bins on wed')?.[0], 'on wed');
    const month = findDate('dentist on aug. 20', now);
    assert.equal(month?.consumed.exec('dentist on Aug. 20')?.[0], 'on Aug. 20');
    assert.equal(month?.consumed.test('dentist on augX 20'), false, 'the dot is literal');
    const numeric = findDate('vet 8/20', now);
    assert.equal(numeric?.consumed.exec('vet 8/20')?.[0], '8/20');
  });

  test('an @mention with regex characters is consumed literally', () => {
    const context: QuickAddContext = {
      now,
      viewer: { uid: 'owner', email: 'alex@example.test' },
      members: [{ uid: 'owner', email: 'alex@example.test', name: 'Alex Owner' }],
      pets: [],
      lists: [],
    };
    const found = findAssignee('clean gutters @alex.', context);
    assert.ok(found);
    assert.equal(found.consumed.test('@alex.'), true);
    assert.equal(found.consumed.test('@alexX'), false);
  });

  test('pet names with regex characters still list together', () => {
    const context: QuickAddContext = {
      now,
      viewer: { uid: 'owner', email: 'alex@example.test' },
      members: [{ uid: 'owner', email: 'alex@example.test', name: 'Alex Owner' }],
      pets: [{ id: 'a', name: 'Mr. (Bean)' }, { id: 'b', name: 'Oreo+' }],
      lists: [],
    };
    assert.doesNotThrow(() => parseQuickAdd('fed Mr. (Bean) and Oreo+', context));
  });
});
