import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { formatInterval, formatVehicleInterval, intervalSpan } from '../../src/lib/maintenance/interval';
import { ASSET_SCHEDULE_PRESETS, VEHICLE_SCHEDULE_PRESETS } from '../../src/lib/maintenance/presets';

describe('schedule intervals (MA3-4)', () => {
  test('one of a unit reads as the unit, more as a count', () => {
    assert.equal(formatInterval(1, 'months'), 'Every month');
    assert.equal(formatInterval(1, 'days'), 'Every day');
    assert.equal(formatInterval(1, 'weeks'), 'Every week');
    assert.equal(formatInterval(1, 'years'), 'Every year');
    assert.equal(formatInterval(3, 'months'), 'Every 3 months');
    assert.equal(formatInterval(2, 'weeks'), 'Every 2 weeks');
    assert.equal(formatInterval(5000, 'miles'), 'Every 5,000 miles');
    assert.equal(formatInterval(1, 'miles'), 'Every mile');
    assert.equal(formatInterval(1, 'month'), 'Every month');
  });

  test('nothing usable prints nothing', () => {
    for (const [value, unit] of [[0, 'months'], [undefined, 'months'], [3, undefined], [3, 'fortnights'], [-1, 'days'], [Number.NaN, 'days'], ['3', 'months']] as const) {
      assert.equal(formatInterval(value, unit), null);
    }
    assert.equal(intervalSpan(2, 'years'), '2 years');
  });

  test('a vehicle service by miles, months or both', () => {
    assert.equal(formatVehicleInterval(5000, 6), 'Every 5,000 miles or 6 months');
    assert.equal(formatVehicleInterval(7500, undefined), 'Every 7,500 miles');
    assert.equal(formatVehicleInterval(undefined, 1), 'Every month');
    assert.equal(formatVehicleInterval(undefined, 12), 'Every 12 months');
    assert.equal(formatVehicleInterval(1000, 1), 'Every 1,000 miles or every month');
    assert.equal(formatVehicleInterval(undefined, undefined), null);
    assert.equal(formatVehicleInterval(0, 0), null);
  });

  test('preset summaries read the way the formatter prints them', () => {
    for (const preset of Object.values(ASSET_SCHEDULE_PRESETS).flat()) {
      const printed = formatInterval(preset.intervalValue, preset.frequencyType);
      assert.ok(printed && preset.summary.startsWith(printed), `${preset.key}: ${preset.summary}`);
      if (!preset.anchor) assert.equal(preset.summary, printed);
    }
    for (const preset of VEHICLE_SCHEDULE_PRESETS) {
      assert.equal(preset.summary, formatVehicleInterval(preset.intervalMiles, preset.intervalMonths));
    }
  });
});
