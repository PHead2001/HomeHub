import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEVICE_CAPABILITIES,
  UNDO_PROVEN,
  isDeviceCapability,
  policyOf,
  requiredLevel,
  requiresOpId,
  stricterLevel,
  type DeviceCapability,
  type RequiredLevel,
} from '../../src/lib/devices/action-policy';
import { queueAllowed } from '../../src/lib/devices/offline-queue';
import { readTabletAiOutcome, tabletAiUnavailableCopy, TABLET_AI_UNAVAILABLE } from '../../src/lib/devices/tablet-ai';

// Audit 3 SH3-24 with owner decision OD-5: AI on wall tablets, under the five trust levels.

const ORDER: readonly RequiredLevel[] = ['device', 'face', 'pin', 'admin-pin', 'not_on_tablets', 'never'];
const atLeast = (level: RequiredLevel, floor: RequiredLevel) => ORDER.indexOf(level) >= ORDER.indexOf(floor);
const aiCapabilities = DEVICE_CAPABILITIES.filter((capability) => capability.startsWith('ai.'));

describe('OD-5: every AI capability has a trust level in the device policy', () => {
  it('each ai.* capability carries a level from 0 to 3 (4, prohibited direct execution, is never a capability)', () => {
    assert.ok(aiCapabilities.length >= 6);
    for (const capability of aiCapabilities) {
      const ai = policyOf(capability).ai;
      assert.ok(ai, capability);
      assert.ok([0, 1, 2, 3].includes(ai.trust), capability);
    }
    // And only AI capabilities carry one.
    for (const capability of DEVICE_CAPABILITIES) {
      if (!capability.startsWith('ai.')) assert.equal(policyOf(capability).ai, undefined, capability);
    }
  });

  it('the reviewed levels: aisle sorting 1 (on tablets), the palette reader 2, the overview 0, recipes, lookup and the maintenance summary 1', () => {
    assert.deepEqual(Object.fromEntries(aiCapabilities.map((capability) => [capability, policyOf(capability).ai?.trust])), {
      'ai.categorize': 1, 'ai.parse': 2, 'ai.overview': 0, 'ai.recipe': 1, 'ai.barcode': 1, 'ai.maintenanceSummary': 1,
    });
    assert.equal(policyOf('ai.categorize').levelClass, 'face');
    assert.deepEqual(policyOf('ai.categorize').permissions, ['shopping.edit'], 'the permission a phone\'s categorisation needs');
    assert.equal(policyOf('ai.categorize').section, 'shopping');
    // Recipes (level 1): face, the permission a phone's recipe needs, the Shopping section.
    assert.equal(policyOf('ai.recipe').levelClass, 'face');
    assert.deepEqual(policyOf('ai.recipe').permissions, ['shopping.view']);
    assert.equal(policyOf('ai.recipe').section, 'shopping');
    // The brief's rewrite (level 0, household facts only): a face all the same, because the
    // request is charged to that person; the permission a phone's overview needs.
    assert.equal(policyOf('ai.overview').levelClass, 'face');
    assert.deepEqual(policyOf('ai.overview').permissions, ['household.view']);
    assert.equal(policyOf('ai.overview').section, 'home');
    for (const capability of ['ai.parse', 'ai.barcode', 'ai.maintenanceSummary'] as const) {
      assert.equal(policyOf(capability).levelClass, 'not_on_tablets', capability);
    }
  });

  it('an underlying button names a real capability, and AI never needs less than it (every role, points setting and proof state)', () => {
    const proofs: ReadonlySet<DeviceCapability>[] = [UNDO_PROVEN, new Set()];
    for (const capability of aiCapabilities) {
      const underlying = policyOf(capability).ai?.underlying;
      if (!underlying) continue;
      assert.ok(isDeviceCapability(underlying), `${capability}: ${underlying}`);
      for (const pointsPin of ['off', 'kids', 'everyone'] as const) {
        for (const actorRole of ['owner', 'admin', 'member', 'child', 'guest'] as const) {
          for (const proven of proofs) {
            const context = { pointsPin, actorRole };
            assert.ok(atLeast(requiredLevel(capability, context, proven), requiredLevel(underlying, context, proven)), `${capability} ${pointsPin} ${actorRole}`);
          }
        }
      }
    }
    // Aisle sorting completes an add: a PIN when the add's Undo is not proven, face once it is.
    assert.equal(policyOf('ai.categorize').ai?.underlying, 'shopping.add');
    assert.equal(requiredLevel('ai.categorize', { pointsPin: 'off', actorRole: 'member' }, new Set()), 'pin');
    assert.equal(requiredLevel('ai.categorize', { pointsPin: 'everyone', actorRole: 'child' }), 'face');
  });

  it('stricterLevel orders device < face < pin < admin-pin < not offered', () => {
    assert.equal(stricterLevel('face', 'pin'), 'pin');
    assert.equal(stricterLevel('pin', 'face'), 'pin');
    assert.equal(stricterLevel('device', 'face'), 'face');
    assert.equal(stricterLevel('face', 'not_on_tablets'), 'not_on_tablets');
    assert.equal(stricterLevel('admin-pin', 'pin'), 'admin-pin');
  });

  it('an AI request takes no opId, has no Undo and never waits in the offline queue', () => {
    for (const capability of aiCapabilities) {
      assert.equal(requiresOpId(capability), false, capability);
      assert.equal(policyOf(capability).queueable, undefined, capability);
      assert.equal(queueAllowed(capability, { pointsPin: 'off', actorRole: 'owner' }), false, capability);
    }
  });
});

describe('the tablet\'s "AI unavailable" states', () => {
  it('each reason has its own words; the person is named for their own quota and permission', () => {
    const seen = new Set<string>();
    for (const reason of TABLET_AI_UNAVAILABLE) seen.add(tabletAiUnavailableCopy(reason, 'Sam'));
    assert.equal(seen.size, TABLET_AI_UNAVAILABLE.length);
    assert.equal(tabletAiUnavailableCopy('member_quota', 'Sam'), "Sam has used today's AI requests. They reset at midnight UTC.");
    assert.equal(tabletAiUnavailableCopy('tablet_cap'), "The wall tablets have used today's AI requests. They reset at midnight UTC.");
    assert.equal(tabletAiUnavailableCopy('household_quota'), "The household has used today's AI requests. They reset at midnight UTC.");
    assert.equal(tabletAiUnavailableCopy('not_allowed', ''), "This person can't use AI from this tablet.");
    assert.equal(tabletAiUnavailableCopy('unavailable'), "AI isn't available right now.");
  });

  it('reads only a known outcome back from an answer', () => {
    assert.deepEqual(readTabletAiOutcome({ status: 'used' }), { status: 'used' });
    assert.deepEqual(readTabletAiOutcome({ status: 'unavailable', reason: 'tablet_cap' }), { status: 'unavailable', reason: 'tablet_cap' });
    assert.equal(readTabletAiOutcome({ status: 'unavailable', reason: 'nope' }), null);
    assert.equal(readTabletAiOutcome(null), null);
    assert.equal(readTabletAiOutcome('used'), null);
  });
});
