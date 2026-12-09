import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import {
  addOneToBatchFromTablet,
  deletePantryBatchesFromTablet,
  discardPantryFromTablet,
  editPantryBatchFromTablet,
  movePantryBatchesFromTablet,
  outOfPantryFromTablet,
  undoPantryDiscardFromTablet,
  undoPantryOutOfFromTablet,
  undoPantryRestockFromTablet,
  undoPantryTakeFromTablet,
  takeOneFromBatchFromTablet,
  type DevicePantryRequest,
} from '../../src/lib/server/device-pantry';
import { createDeviceRepairCode, redeemDeviceCode, updateDeviceSettings } from '../../src/lib/server/device-management';
import { UNDO_PROVEN, requiredLevel } from '../../src/lib/devices/action-policy';
import { setMyPin, verifyDevicePin } from '../../src/lib/server/pins';
import { deleteDeviceUsers, nonce, seedHousehold, signIn, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, tokenGeneration, type Tablet } from './device-actor-helpers';

// The Undo proof for the wall tablet's Pantry view (design 10.4; tracker WT-20f; audit 3 SH3-1,
// SH3-9; owner decisions OD-1, OD-9), with real ID tokens. For pantry.outOf (Out of this: every
// stocked batch of a product emptied) and pantry.discard (Log as discarded: a batch thrown away,
// recorded as a discard), the seven cases: (1) a personal client or another tablet changes an
// emptied batch in between, so the Undo leaves every batch alone (all or nothing), (2) a reload
// Undoes by the journal's opId inside the window and is refused after it, (3) a dropped connection
// repeats the action (one change) and the Undo (then already), (4) action, Undo, late retry, (5)
// Undo before the action, (6) a queued send in flight and its Undo at once, both orders, (7) the
// wrong principal (another tablet, person, generation, after the window). Plus Used one and +1 on
// the batch on screen (recorded as pantry.useUp / pantry.restock, with that Undo), and the PIN
// level of correcting, moving and deleting (WT-6), a delete needing shopping.delete.

const H = 'dev-pantry-view-house';
const owner: Person = { uid: 'dpv-owner', email: 'dpv.owner@example.test', displayName: 'Olive Stone', role: 'owner' };
const member: Person = { uid: 'dpv-member', email: 'dpv.member@example.test', displayName: 'Max', role: 'member' };
const noDelete: Person = { uid: 'dpv-nodelete', email: 'dpv.nodelete@example.test', displayName: 'Nell', role: 'admin', permissions: { 'shopping.delete': false } };
const PINS: Record<string, string> = { [owner.uid]: '3690', [member.uid]: '2580', [noDelete.uid]: '1470' };
const created = new Set<string>();
const time = clock(Date.parse('2026-12-04T15:00:00Z'));
let tablet: Tablet;
let other: Tablet;

const pantry = () => house(H).collection('pantry-inventory');
const batch = (id: string) => pantry().doc(id);
const packagesOf = async (id: string) => (await batch(id).get()).get('packages') as number | undefined;

const refused = async (promise: Promise<unknown>, code: string) => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DeviceActionError, `expected DeviceActionError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
};

let at: Date;
const later = (ms: number) => new Date(at.getTime() + ms);
const opts = (when: Date = at) => ({ clock: () => when });
const request = (t: Tablet, actorUid: string, op: string, extra: Partial<DevicePantryRequest> = {}): DevicePantryRequest => ({
  idToken: t.idToken, householdId: H, actorUid, opId: op, ...extra,
});
const queued = (t: Tablet, agoMs: number) => ({ queued: { createdAt: later(-agoMs).toISOString(), generation: tokenGeneration(t.idToken) } });

/** A Pantry v2 batch, as the personal page writes it. */
const seedBatch = (id: string, fields: Record<string, unknown> = {}) => {
  const name = (fields.name as string | undefined) ?? 'Yogurt';
  return batch(id).set({
    name, nameKey: name.toLowerCase(), location: 'Fridge', unit: 'items', packages: 3, packageSize: null, expiryDate: '2026-12-05', quantity: 3,
    schemaVersion: 2, addedByUid: owner.uid, ...fields,
  });
};
const phoneAddsOne = async (id: string) => {
  const current = (await packagesOf(id)) ?? 0;
  await batch(id).update({ packages: current + 1, quantity: current + 1, updatedByUid: owner.uid });
};

/** Out of this and Log as discarded: one shape, two capabilities. */
const KINDS = [
  {
    capability: 'pantry.outOf' as const,
    act: (t: Tablet, actorUid: string, op: string, itemIds: string[], extra: Partial<DevicePantryRequest> = {}, when: Date = at) =>
      outOfPantryFromTablet({ ...request(t, actorUid, op, extra), itemIds }, opts(when)),
    undo: (t: Tablet, actorUid: string, op: string, extra: Partial<DevicePantryRequest> = {}, when: Date = later(2000)) =>
      undoPantryOutOfFromTablet(request(t, actorUid, op, extra), opts(when)),
    reason: 'used',
  },
  {
    capability: 'pantry.discard' as const,
    act: (t: Tablet, actorUid: string, op: string, itemIds: string[], extra: Partial<DevicePantryRequest> = {}, when: Date = at) =>
      discardPantryFromTablet({ ...request(t, actorUid, op, extra), itemIds }, opts(when)),
    undo: (t: Tablet, actorUid: string, op: string, extra: Partial<DevicePantryRequest> = {}, when: Date = later(2000)) =>
      undoPantryDiscardFromTablet(request(t, actorUid, op, extra), opts(when)),
    reason: 'discarded',
  },
];

before(async () => {
  await seedHousehold(H, [owner, member, noDelete], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  other = await pairTablet(H, owner, created, 'Hall tablet');
  await setMyPin(owner, { householdId: H, pin: PINS[owner.uid] });
  await setMyPin(member, { householdId: H, pin: PINS[member.uid] });
  await setMyPin(noDelete, { householdId: H, pin: PINS[noDelete.uid] });
});

beforeEach(async () => {
  at = time.advance(61_000);
  await adminDb.recursiveDelete(pantry());
});

after(async () => {
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map(d => d.ref.delete()));
});

describe('the Pantry view on tablets: consumption at face level with its Undo proven', () => {
  test('UNDO_PROVEN holds Out of this and Log as discarded with their Undo; correcting, moving and deleting stay PIN', () => {
    for (const capability of ['pantry.outOf', 'pantry.outOf.undo', 'pantry.discard', 'pantry.discard.undo'] as const) {
      assert.ok(UNDO_PROVEN.has(capability), capability);
      assert.equal(requiredLevel(capability, { pointsPin: 'everyone', actorRole: 'child' }), 'face', capability);
    }
    for (const capability of ['pantry.edit', 'pantry.move', 'pantry.delete'] as const) {
      assert.equal(requiredLevel(capability, { pointsPin: 'off', actorRole: 'owner' }), 'pin', capability);
    }
  });
});

describe('Used one and +1 on the batch on screen (pantry.useUp, pantry.restock)', () => {
  test('Used one takes a package from the chosen batch, says what is left of the product on that shelf, and its Undo puts it back', async () => {
    await seedBatch('yogurt-soon', { packages: 1, quantity: 1 });
    await seedBatch('yogurt-later', { packages: 2, quantity: 2, expiryDate: '2026-12-20' });
    await seedBatch('yogurt-freezer', { location: 'Freezer', packages: 4, quantity: 4 });
    const op = opId();
    const answer = await takeOneFromBatchFromTablet({ ...request(tablet, member.uid, op), itemId: 'yogurt-soon' }, opts());
    assert.equal(answer.level, 'face');
    assert.deepEqual(answer.result, { status: 'used', itemId: 'yogurt-soon', name: 'Yogurt', before: 1, after: 0, remaining: 2, askAddToList: false });
    const soon = (await batch('yogurt-soon').get()).data()!;
    assert.deepEqual([soon.packages, soon.quantity, soon.updatedByUid, soon.deviceAttribution], [0, 0, member.uid, undefined]);
    assert.equal((await undoPantryTakeFromTablet(request(tablet, member.uid, op), opts(later(2000)))).status, 'undone');
    assert.equal(await packagesOf('yogurt-soon'), 1);
  });

  test('the last package asks "Add to list?" (nothing added); a batch gone or empty is not stocked; an opId for another batch is a conflict', async () => {
    await seedBatch('milk', { name: 'Milk', packages: 1, quantity: 1 });
    const op = opId();
    const { result } = await takeOneFromBatchFromTablet({ ...request(tablet, member.uid, op), itemId: 'milk' }, opts());
    assert.ok(result.status === 'used' && result.askAddToList && result.remaining === 0);
    assert.equal((await house(H).collection('shopping-lists').get()).size, 0);
    assert.deepEqual((await takeOneFromBatchFromTablet({ ...request(tablet, member.uid, opId()), itemId: 'milk' }, opts(later(1000)))).result, { status: 'not_stocked', name: 'Milk' });
    assert.deepEqual((await takeOneFromBatchFromTablet({ ...request(tablet, member.uid, opId()), itemId: 'nothing-here' }, opts(later(2000)))).result, { status: 'not_stocked', name: '' });
    await seedBatch('cream', { name: 'Cream' });
    await refused(takeOneFromBatchFromTablet({ ...request(tablet, member.uid, op), itemId: 'cream' }, opts(later(3000))), 'conflict');
    await refused(takeOneFromBatchFromTablet({ ...request(tablet, member.uid, opId()), itemId: 'a/b' }, opts(later(4000))), 'invalid_input');
  });

  test('+1 adds a package to the chosen batch and its Undo takes it off; a batch removed meanwhile is gone; an older batch is left to a phone', async () => {
    await seedBatch('yogurt', { packages: 2, quantity: 2 });
    const op = opId();
    const answer = await addOneToBatchFromTablet({ ...request(tablet, member.uid, op), itemId: 'yogurt' }, opts());
    assert.deepEqual(answer.result, { status: 'restocked', itemId: 'yogurt', name: 'Yogurt', created: false, before: 2, after: 3 });
    assert.equal((await undoPantryRestockFromTablet(request(tablet, member.uid, op), opts(later(2000)))).status, 'undone');
    assert.equal(await packagesOf('yogurt'), 2);
    assert.deepEqual((await addOneToBatchFromTablet({ ...request(tablet, member.uid, opId()), itemId: 'gone' }, opts(later(3000)))).result, { status: 'gone' });
    await batch('legacy').set({ name: 'Rice', location: 'Pantry', unit: 'items', quantity: 4 });
    assert.equal((await addOneToBatchFromTablet({ ...request(tablet, member.uid, opId()), itemId: 'legacy' }, opts(later(4000)))).result.status, 'needs_phone');
    assert.equal((await batch('legacy').get()).get('quantity'), 4);
    await seedBatch('full', { name: 'Beans', packages: 10_000, quantity: 10_000 });
    assert.equal((await addOneToBatchFromTablet({ ...request(tablet, member.uid, opId()), itemId: 'full' }, opts(later(5000)))).result.status, 'needs_phone');
  });

  test('Used one, then +1 on the same batch: only the latest change can be undone (compare-and-revert)', async () => {
    await seedBatch('yogurt');
    const used = opId();
    await takeOneFromBatchFromTablet({ ...request(tablet, member.uid, used), itemId: 'yogurt' }, opts());
    await addOneToBatchFromTablet({ ...request(tablet, member.uid, opId()), itemId: 'yogurt' }, opts(later(1000)));
    await refused(undoPantryTakeFromTablet(request(tablet, member.uid, used), opts(later(2000))), 'changed_since');
    assert.equal(await packagesOf('yogurt'), 3);
  });
});

for (const kind of KINDS) {
  describe(kind.capability, () => {
    test('empties every chosen batch for the selected person (the documents stay), recorded with its reason; its Undo puts every package back', async () => {
      await seedBatch('yogurt-a', { packages: 2, quantity: 2 });
      await seedBatch('yogurt-b', { packages: 1, quantity: 1, expiryDate: '2026-12-09' });
      const op = opId();
      const answer = await kind.act(tablet, member.uid, op, ['yogurt-a', 'yogurt-b']);
      assert.equal(answer.level, 'face');
      assert.deepEqual(answer.result, {
        status: 'emptied', reason: kind.reason, name: 'Yogurt', batches: [{ itemId: 'yogurt-a', before: 2 }, { itemId: 'yogurt-b', before: 1 }], askAddToList: true,
      });
      for (const id of ['yogurt-a', 'yogurt-b']) {
        const data = (await batch(id).get()).data()!;
        assert.deepEqual([data.packages, data.quantity, data.updatedByUid], [0, 0, member.uid], id);
      }
      const ledger = (await house(H).collection('devices').doc(tablet.deviceId).collection('ops').doc(op).get()).data()!;
      assert.equal(ledger.capability, kind.capability);
      assert.equal(ledger.actorUid, member.uid);
      assert.equal((await kind.undo(tablet, member.uid, op)).status, 'undone');
      assert.equal(await packagesOf('yogurt-a'), 2);
      assert.equal(await packagesOf('yogurt-b'), 1);
    });

    test('other batches of the product left: no "Add to list?"; batches already empty or gone are skipped; none stocked is a no-op', async () => {
      await seedBatch('yogurt-a', { packages: 2, quantity: 2 });
      await seedBatch('yogurt-b', { packages: 1, quantity: 1 });
      await seedBatch('yogurt-empty', { packages: 0, quantity: 0 });
      const { result } = await kind.act(tablet, member.uid, opId(), ['yogurt-a', 'yogurt-empty', 'yogurt-gone']);
      assert.ok(result.status === 'emptied');
      assert.deepEqual(result.batches, [{ itemId: 'yogurt-a', before: 2 }]);
      assert.equal(result.askAddToList, false);
      assert.equal(await packagesOf('yogurt-b'), 1);
      const op = opId();
      assert.deepEqual((await kind.act(tablet, member.uid, op, ['yogurt-empty'], {}, later(1000))).result, { status: 'not_stocked', name: 'Yogurt' });
      assert.equal((await kind.undo(tablet, member.uid, op, {}, later(2000))).status, 'already');
    });

    test('an older batch among them leaves all of them to a phone; out-of-shape ids are invalid', async () => {
      await seedBatch('yogurt');
      await batch('legacy').set({ name: 'Yogurt', location: 'Fridge', unit: 'items', quantity: 4 });
      assert.equal((await kind.act(tablet, member.uid, opId(), ['yogurt', 'legacy'])).result.status, 'needs_phone');
      assert.equal(await packagesOf('yogurt'), 3);
      await refused(kind.act(tablet, member.uid, opId(), []), 'invalid_input');
      await refused(kind.act(tablet, member.uid, opId(), ['yogurt', 'yogurt']), 'invalid_input');
      await refused(kind.act(tablet, member.uid, opId(), Array.from({ length: 51 }, (_, index) => `b${index}`)), 'invalid_input');
    });

    test('case 1: a personal client or another tablet changed an emptied batch in between, so the Undo leaves all of them alone', async () => {
      await seedBatch('yogurt-a');
      await seedBatch('yogurt-b');
      const op = opId();
      await kind.act(tablet, member.uid, op, ['yogurt-a', 'yogurt-b']);
      await phoneAddsOne('yogurt-b');
      await refused(kind.undo(tablet, member.uid, op), 'changed_since');
      assert.equal(await packagesOf('yogurt-a'), 0, 'all or nothing');
      assert.equal(await packagesOf('yogurt-b'), 1);

      await seedBatch('cream', { name: 'Cream' });
      const first = opId();
      await kind.act(tablet, member.uid, first, ['cream'], {}, later(3000));
      await addOneToBatchFromTablet({ ...request(other, owner.uid, opId()), itemId: 'cream' }, opts(later(4000)));
      await refused(kind.undo(tablet, member.uid, first, {}, later(5000)), 'changed_since');
      assert.equal(await packagesOf('cream'), 1, "the other tablet's package stays");
    });

    test('case 1b: a batch the phone removed meanwhile is a change: the Undo writes nothing', async () => {
      await seedBatch('yogurt');
      const op = opId();
      await kind.act(tablet, member.uid, op, ['yogurt']);
      await batch('yogurt').delete();
      await refused(kind.undo(tablet, member.uid, op), 'changed_since');
      assert.equal((await batch('yogurt').get()).exists, false);
    });

    test('case 2: after a reload the journal opId Undoes inside the window and is refused after it', async () => {
      await seedBatch('yogurt');
      const inside = opId();
      await kind.act(tablet, member.uid, inside, ['yogurt']);
      assert.equal((await kind.undo(tablet, member.uid, inside, {}, later(9000))).status, 'undone');
      assert.equal(await packagesOf('yogurt'), 3);
      const outside = opId();
      await kind.act(tablet, member.uid, outside, ['yogurt'], {}, later(10_000));
      await refused(kind.undo(tablet, member.uid, outside, {}, later(10_000 + 15_001)), 'undo_expired');
      assert.equal(await packagesOf('yogurt'), 0);
    });

    test('case 3: a dropped connection repeats the action (one change) and the Undo (then already)', async () => {
      await seedBatch('yogurt');
      const op = opId();
      const first = await kind.act(tablet, member.uid, op, ['yogurt']);
      const repeat = await kind.act(tablet, member.uid, op, ['yogurt'], {}, later(1000));
      assert.deepEqual(repeat.result, first.result);
      assert.equal((await kind.undo(tablet, member.uid, op)).status, 'undone');
      assert.equal((await kind.undo(tablet, member.uid, op, {}, later(3000))).status, 'already');
      assert.equal(await packagesOf('yogurt'), 3);
    });

    test('case 4: action, Undo, then a late retry of the action is already undone', async () => {
      await seedBatch('yogurt');
      const op = opId();
      await kind.act(tablet, member.uid, op, ['yogurt']);
      await kind.undo(tablet, member.uid, op, {}, later(1000));
      await refused(kind.act(tablet, member.uid, op, ['yogurt'], {}, later(2000)), 'already_undone');
      assert.equal(await packagesOf('yogurt'), 3);
    });

    test('case 5: the Undo arrives first (a tombstone), then the action is refused', async () => {
      await seedBatch('yogurt');
      const op = opId();
      assert.equal((await kind.undo(tablet, member.uid, op, {}, at)).status, 'not_applied');
      await refused(kind.act(tablet, member.uid, op, ['yogurt'], {}, later(1000)), 'already_undone');
      assert.equal(await packagesOf('yogurt'), 3);
    });

    test('case 6: a queued action in flight and its Undo at once, both orders, leave the stock as it was', async () => {
      await seedBatch('yogurt');
      for (const order of ['action-first', 'undo-first'] as const) {
        const op = opId();
        const action = kind.act(tablet, member.uid, op, ['yogurt'], queued(tablet, 30_000)).catch(error => error);
        const undo = kind.undo(tablet, member.uid, op, queued(tablet, 25_000), at).catch(error => error);
        await Promise.all(order === 'action-first' ? [action, undo] : [undo, action]);
        assert.equal(await packagesOf('yogurt'), 3, order);
        await refused(kind.act(tablet, member.uid, op, ['yogurt'], {}, later(1000)), 'already_undone');
      }
    });

    test('case 7: another tablet, another person, an older generation, or after the window cannot Undo it', async () => {
      await seedBatch('yogurt');
      const op = opId();
      await kind.act(tablet, member.uid, op, ['yogurt']);
      assert.equal((await kind.undo(other, member.uid, op, {}, later(1000))).status, 'not_applied');
      await refused(kind.undo(tablet, owner.uid, op, {}, later(1000)), 'forbidden');
      await refused(kind.undo(tablet, member.uid, op, {}, later(16_000)), 'undo_expired');
      assert.equal(await packagesOf('yogurt'), 0);

      await seedBatch('cream', { name: 'Cream' });
      const spare = await pairTablet(H, owner, created, 'Spare tablet');
      const spareOp = opId();
      await kind.act(spare, member.uid, spareOp, ['cream']);
      const { code } = await createDeviceRepairCode(owner, { householdId: H, deviceId: spare.deviceId });
      const repaired = await redeemDeviceCode({ code, nonce: nonce() });
      const fresh = { ...spare, idToken: (await signIn(repaired.customToken)).idToken };
      await refused(kind.undo(fresh, member.uid, spareOp, {}, later(1000)), 'not_undoable');
      assert.equal(await packagesOf('cream'), 0);
    });

    test('Shopping switched off on the tablet refuses it (section_off) and writes nothing', async () => {
      await seedBatch('yogurt');
      await updateDeviceSettings(owner, { householdId: H, deviceId: tablet.deviceId, patch: { sections: { shopping: false } } });
      try {
        await refused(kind.act(tablet, member.uid, opId(), ['yogurt']), 'section_off');
      } finally {
        await updateDeviceSettings(owner, { householdId: H, deviceId: tablet.deviceId, patch: { sections: { shopping: true } } });
      }
      assert.equal(await packagesOf('yogurt'), 3);
    });
  });
}

describe('correcting, moving and deleting are PIN level (WT-6)', () => {
  const pinFor = async (who: Person) => (await verifyDevicePin({ idToken: tablet.idToken, householdId: H, actorUid: who.uid, pin: PINS[who.uid] })).pinSessionId;

  test('a face alone is refused; with the PIN the batch is corrected (name, count, expiry) for that person', async () => {
    await seedBatch('yogurt');
    await refused(editPantryBatchFromTablet({ ...request(tablet, member.uid, opId()), itemId: 'yogurt', packages: 5 }, opts()), 'pin_required');
    assert.equal(await packagesOf('yogurt'), 3);
    const pinSessionId = await pinFor(member);
    const { result } = await editPantryBatchFromTablet({ ...request(tablet, member.uid, opId(), { pinSessionId }), itemId: 'yogurt', name: 'Greek yogurt', packages: 5, expiryDate: null }, opts(later(1000)));
    const data = (await batch('yogurt').get()).data()!;
    assert.deepEqual(result, { status: 'saved', itemId: 'yogurt', name: 'Greek yogurt', at: data.updatedAt.toMillis() });
    assert.deepEqual([data.name, data.nameKey, data.packages, data.quantity, data.expiryDate, data.updatedByUid, data.addedByUid], ['Greek yogurt', 'greek yogurt', 5, 5, null, member.uid, owner.uid]);
    await refused(editPantryBatchFromTablet({ ...request(tablet, member.uid, opId(), { pinSessionId }), itemId: 'yogurt', packages: 0 }, opts(later(2000))), 'invalid_input');
    await refused(editPantryBatchFromTablet({ ...request(tablet, member.uid, opId(), { pinSessionId }), itemId: 'yogurt', expiryDate: '2026-02-30' }, opts(later(3000))), 'invalid_input');
    await refused(editPantryBatchFromTablet({ ...request(tablet, member.uid, opId(), { pinSessionId }), itemId: 'yogurt' }, opts(later(4000))), 'invalid_input');
    assert.deepEqual((await editPantryBatchFromTablet({ ...request(tablet, member.uid, opId(), { pinSessionId }), itemId: 'gone', packages: 2 }, opts(later(5000)))).result, { status: 'gone' });
  });

  test('moving takes every chosen batch to the shelf; a face alone is refused', async () => {
    await seedBatch('yogurt-a');
    await seedBatch('yogurt-b');
    await refused(movePantryBatchesFromTablet({ ...request(tablet, member.uid, opId()), itemIds: ['yogurt-a'], location: 'Freezer' }, opts()), 'pin_required');
    const pinSessionId = await pinFor(member);
    const { result } = await movePantryBatchesFromTablet({ ...request(tablet, member.uid, opId(), { pinSessionId }), itemIds: ['yogurt-a', 'yogurt-b'], location: 'Freezer' }, opts(later(1000)));
    assert.deepEqual(result, { status: 'moved', name: 'Yogurt', count: 2, location: 'Freezer' });
    for (const id of ['yogurt-a', 'yogurt-b']) assert.equal((await batch(id).get()).get('location'), 'Freezer');
    await refused(movePantryBatchesFromTablet({ ...request(tablet, member.uid, opId(), { pinSessionId }), itemIds: ['yogurt-a'], location: 'Garage' }, opts(later(2000))), 'invalid_input');
  });

  test('deleting removes the batches for good with the PIN and shopping.delete; without that permission it is forbidden', async () => {
    await seedBatch('yogurt-a');
    await seedBatch('yogurt-b');
    await refused(deletePantryBatchesFromTablet({ ...request(tablet, owner.uid, opId()), itemIds: ['yogurt-a'] }, opts()), 'pin_required');
    await refused(deletePantryBatchesFromTablet({ ...request(tablet, noDelete.uid, opId(), { pinSessionId: await pinFor(noDelete) }), itemIds: ['yogurt-a'] }, opts(later(500))), 'forbidden');
    assert.equal((await batch('yogurt-a').get()).exists, true);
    const pinSessionId = await pinFor(owner);
    const { result } = await deletePantryBatchesFromTablet({ ...request(tablet, owner.uid, opId(), { pinSessionId }), itemIds: ['yogurt-a', 'yogurt-b'] }, opts(later(1000)));
    assert.deepEqual(result, { status: 'deleted', name: 'Yogurt', count: 2 });
    assert.equal((await pantry().get()).size, 0);
  });
});
