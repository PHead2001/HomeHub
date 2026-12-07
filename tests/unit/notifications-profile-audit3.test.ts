import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mutesCategory, readPushPrefs, validatePushPrefs } from '../../functions/src/shared/push-prefs';
import { pushSwitchOn, shownMutedCategories, unsettledSwitches, validQuietTimes, withPushSwitch } from '../../src/lib/profile/push-switches';
import { cardSourceLabel } from '../../src/lib/dashboard/notification-display';
import { personalGreetingPreview } from '../../src/lib/profile/names';
import { buildMorningBrief } from '../../src/lib/dashboard/brief';
import { notificationCategories } from '../../src/lib/notifications';

// Audit 3: NO3-3 (no footer tag repeating the title), PR3-2 (positive push switches over the
// stored opt-out list) and PR3-3 (the personal greeting preview).
describe('PR3-2: push switches over the stored opt-out list', () => {
  test('a category turned off before stays off; every other one is on', () => {
    const prefs = readPushPrefs({ mutedCategories: ['shopping'], quietHours: null });
    assert.equal(pushSwitchOn(prefs.mutedCategories, 'shopping'), false);
    for (const category of notificationCategories.filter((c) => c !== 'shopping')) {
      assert.equal(pushSwitchOn(prefs.mutedCategories, category), true, category);
    }
  });

  test('with nothing stored every switch is on', () => {
    const prefs = readPushPrefs(undefined);
    assert.ok(notificationCategories.every((category) => pushSwitchOn(prefs.mutedCategories, category)));
  });

  test('changing one switch keeps every earlier choice, and the push function reads the result', () => {
    const before = readPushPrefs({ mutedCategories: ['shopping', 'automation'], quietHours: null });
    const muted = withPushSwitch(before.mutedCategories, 'chores', false);
    assert.deepEqual([...muted].sort(), ['automation', 'chores', 'shopping']);
    const saved = validatePushPrefs({ mutedCategories: muted, quietHours: null });
    assert.ok(saved);
    // What the push function decides from the stored list.
    assert.equal(mutesCategory(saved, 'shopping'), true);
    assert.equal(mutesCategory(saved, 'chores'), true);
    assert.equal(mutesCategory(saved, 'pets'), false);
  });

  test('turning a switch back on removes only that category, including ones the member cannot see', () => {
    // 'automation' stays even though this member's card may not show its switch.
    assert.deepEqual(withPushSwitch(['automation', 'shopping'], 'shopping', true), ['automation']);
    assert.deepEqual(withPushSwitch(['automation'], 'pets', true), ['automation']);
    assert.deepEqual(withPushSwitch([], 'pets', false), ['pets']);
    // Never listed twice.
    assert.deepEqual(withPushSwitch(['pets'], 'pets', false), ['pets']);
  });
});

describe('PR3-2: switches changed on this screen until the stored list shows them', () => {
  test('only the changed category is held; another device\'s change shows at once', () => {
    const pending = { chores: false };
    // This device turned Chores off; meanwhile another device turned Pets off. The
    // transaction kept both, so the stored list is not this screen's optimistic list.
    const stored = ['pets', 'chores'];
    assert.deepEqual(unsettledSwitches(stored, pending), {});
    assert.deepEqual(shownMutedCategories(['pets'], pending).sort(), ['chores', 'pets']);
  });

  test('an unsettled change stays shown over the stored copy, and settles on its own', () => {
    const pending = { shopping: true };
    assert.equal(unsettledSwitches(['shopping'], pending), pending);
    assert.deepEqual(shownMutedCategories(['shopping', 'automation'], pending), ['automation']);
    // A later snapshot from elsewhere still shows for every other category.
    assert.deepEqual(shownMutedCategories(['shopping', 'pets'], pending), ['pets']);
    assert.deepEqual(unsettledSwitches(['pets'], pending), {});
  });
});

describe('quiet hours that can be saved', () => {
  test('two different HH:mm times', () => {
    assert.equal(validQuietTimes('21:00', '07:00'), true);
    assert.equal(validQuietTimes('', '07:00'), false);
    assert.equal(validQuietTimes('07:00', '07:00'), false);
    assert.equal(validQuietTimes('24:00', '07:00'), false);
  });
});

describe('NO3-3: the card footer never repeats the title', () => {
  test('a source label equal to the title is dropped', () => {
    assert.equal(cardSourceLabel('Vehicle inspection', 'maintenance_vehicle_inspection'), null);
    assert.equal(cardSourceLabel('  vehicle  INSPECTION ', 'maintenance_vehicle_inspection'), null);
  });

  test('a source label that adds something is kept', () => {
    assert.equal(cardSourceLabel('Oil change due', 'maintenance_vehicle_service'), 'Vehicle service');
    assert.equal(cardSourceLabel(undefined, 'chore_reminder'), 'Chore reminder');
    assert.equal(cardSourceLabel('Anything', 'unknown-internal-source'), null);
  });
});

describe('PR3-3: the personal greeting preview', () => {
  test('uses the greeting name, else the display name, as the dashboard does', () => {
    assert.equal(personalGreetingPreview({ nickname: 'Grandpa', displayName: 'Sam Rivera' }, 'Good morning'), 'Good morning, Grandpa.');
    assert.equal(personalGreetingPreview({ nickname: '', displayName: 'Sam Rivera' }, 'Good evening'), 'Good evening, Sam.');
    assert.equal(personalGreetingPreview({ nickname: null, displayName: '' }, 'Hello'), 'Hello.');
  });

  test('matches the opening of the real brief', () => {
    const brief = buildMorningBrief({} as Parameters<typeof buildMorningBrief>[0], { greeting: 'Good afternoon', name: 'Grandpa' });
    assert.ok(brief.text.startsWith(`${personalGreetingPreview({ nickname: 'Grandpa' }, 'Good afternoon')} `));
  });
});
