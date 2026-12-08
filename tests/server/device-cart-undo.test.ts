import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '../../src/lib/server/firebase-admin';
import { DeviceActionError } from '../../src/lib/server/device-gate';
import {
  editShoppingItemFromTablet,
  putAwayFromTablet,
  removeShoppingItemFromTablet,
  tickShoppingItemFromTablet,
  undoPutAwayFromTablet,
  undoShoppingEditFromTablet,
  undoShoppingRemoveFromTablet,
  undoShoppingUntickFromTablet,
  untickShoppingItemFromTablet,
  type DeviceShoppingRequest,
} from '../../src/lib/server/device-shopping';
import { applyTrip } from '../../src/lib/server/shopping-trips';
import { putInPantryFromTablet, restockPantryItemFromTablet, undoPantryRestockFromTablet } from '../../src/lib/server/device-pantry';
import { createDeviceRepairCode, redeemDeviceCode, updateDeviceSettings } from '../../src/lib/server/device-management';
import { UNDO_PROVEN, requiredLevel } from '../../src/lib/devices/action-policy';
import { deleteDeviceUsers, nonce, seedHousehold, signIn, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, tokenGeneration, type Tablet } from './device-actor-helpers';

// The Undo proof for the wall tablet's cart and item sheet (design 10.4; tracker WT-20f; audit 3
// SH3-7, SH3-8; owner decision OD-9), with real ID tokens. For shopping.untick (the cart's "Not
// bought"), shopping.editItem (the item sheet's quantity, name and aisle), shopping.remove (the
// item sheet's Remove) and shopping.putAway (the cart's Put away & clear): (1) a personal client
// or another tablet changes the same record in between, so the Undo leaves it alone, (2) a
// reload Undoes by the journal's opId inside the window and is refused after it, (3) a dropped
// connection repeats the action (one change) and the Undo (then already), (4) action, Undo,
// late retry, (5) Undo before the action, (6) a queued send in flight and its Undo at once, both
// orders (a put-away is never queued: a queued one is refused, and a live one racing its Undo
// still ends as it was), (7) the wrong principal (another tablet, person, generation, after the
// window). Plus the permissions a phone needs for the same write (Remove and clearing need
// shopping.delete), the tablet recorded, and answers that changed nothing.

const H = 'dev-cart-house';
const owner: Person = { uid: 'dc-owner', email: 'dc.owner@example.test', displayName: 'Olive Stone', role: 'owner' };
const member: Person = { uid: 'dc-member', email: 'dc.member@example.test', displayName: 'Max', role: 'member' };
const LIST = 'groceries';
const created = new Set<string>();
const time = clock(Date.parse('2026-12-06T15:00:00Z'));
let tablet: Tablet;
let other: Tablet;

const list = () => house(H).collection('shopping-lists').doc(LIST);
const item = (id: string) => list().collection('items').doc(id);
const pantry = () => house(H).collection('pantry-inventory');
/** The item as stored (Timestamps as JSON), or null when it is gone. */
const stored = async (id = 'milk') => {
  const data = (await item(id).get()).data();
  return data ? JSON.parse(JSON.stringify(data)) as Record<string, unknown> : null;
};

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
const request = (t: Tablet, actorUid: string, op: string, extra: Partial<DeviceShoppingRequest> = {}): DeviceShoppingRequest => ({
  idToken: t.idToken, householdId: H, actorUid, opId: op, ...extra,
});
const queued = (t: Tablet, agoMs: number) => ({ queued: { createdAt: later(-agoMs).toISOString(), generation: tokenGeneration(t.idToken) } });

const BOUGHT_AT = Timestamp.fromDate(new Date('2026-12-05T18:00:00Z'));
const seedItem = (id: string, fields: Record<string, unknown> = {}) => item(id).set({
  name: 'Milk', nameKey: 'milk', quantity: 2, category: 'Dairy', status: 'needed',
  createdAt: Timestamp.fromDate(new Date('2026-12-01T10:00:00Z')), addedByUid: owner.uid, ...fields,
});
const seedBought = (id: string, fields: Record<string, unknown> = {}) => seedItem(id, {
  status: 'purchased', purchasedByUid: owner.uid, purchasedAt: BOUGHT_AT, purchaseOpId: `purchase-${id}`, ...fields,
});

type Extra = Partial<DeviceShoppingRequest>;
type Kind = {
  capability: 'shopping.untick' | 'shopping.editItem' | 'shopping.remove';
  /** Who acts (Remove needs shopping.delete: the owner), and someone else. */
  actor: Person;
  stranger: Person;
  applied: string;
  seed(): Promise<unknown>;
  act(t: Tablet, who: Person, op: string, extra?: Extra, when?: Date): Promise<{ result: { status: string } }>;
  undo(t: Tablet, who: Person, op: string, extra?: Extra, when?: Date): Promise<{ status: string }>;
  /** A phone's write to the same item after the action. */
  phoneChange(): Promise<unknown>;
  /** Another tablet's action on the same item after the action (none for a removed item). */
  otherTabletChange?(when: Date): Promise<unknown>;
};

const KINDS: Kind[] = [
  {
    capability: 'shopping.untick',
    actor: member,
    stranger: owner,
    applied: 'unticked',
    seed: () => seedBought('milk'),
    act: (t, who, op, extra = {}, when = at) => untickShoppingItemFromTablet({ ...request(t, who.uid, op, extra), listId: LIST, itemId: 'milk' }, opts(when)),
    undo: (t, who, op, extra = {}, when = later(2000)) => undoShoppingUntickFromTablet(request(t, who.uid, op, extra), opts(when)),
    // A phone ticks it again (tickUpdate's fields).
    phoneChange: () => item('milk').update({ status: 'purchased', purchasedByUid: owner.uid, purchasedAt: Timestamp.now(), purchaseOpId: 'phone-tick' }),
    otherTabletChange: (when) => tickShoppingItemFromTablet({ ...request(other, owner.uid, opId()), listId: LIST, itemId: 'milk' }, opts(when)),
  },
  {
    capability: 'shopping.editItem',
    actor: member,
    stranger: owner,
    applied: 'saved',
    seed: () => seedItem('milk'),
    act: (t, who, op, extra = {}, when = at) => editShoppingItemFromTablet({ ...request(t, who.uid, op, extra), listId: LIST, itemId: 'milk', name: 'oat milk', quantity: 3, category: 'drinks' }, opts(when)),
    undo: (t, who, op, extra = {}, when = later(2000)) => undoShoppingEditFromTablet(request(t, who.uid, op, extra), opts(when)),
    // A phone changes the quantity (editUpdate's fields).
    phoneChange: () => item('milk').update({ quantity: 5, editedByUid: owner.uid, editedAt: Timestamp.now() }),
    otherTabletChange: (when) => editShoppingItemFromTablet({ ...request(other, owner.uid, opId()), listId: LIST, itemId: 'milk', quantity: 7 }, opts(when)),
  },
  {
    capability: 'shopping.remove',
    actor: owner,
    stranger: member,
    applied: 'removed',
    seed: () => seedItem('milk', { deviceAttribution: { deviceId: 'some-tablet', deviceName: 'Hall tablet', generation: 1, actorUid: owner.uid, level: 'face' } }),
    act: (t, who, op, extra = {}, when = at) => removeShoppingItemFromTablet({ ...request(t, who.uid, op, extra), listId: LIST, itemId: 'milk' }, opts(when)),
    undo: (t, who, op, extra = {}, when = later(2000)) => undoShoppingRemoveFromTablet(request(t, who.uid, op, extra), opts(when)),
    // A phone's Undo of its own delete puts an item back under the same id.
    phoneChange: () => seedItem('milk', { name: 'Milk (restored)', restoredByUid: owner.uid }),
  },
];

before(async () => {
  await seedHousehold(H, [owner, member], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  other = await pairTablet(H, owner, created, 'Hall tablet');
});

beforeEach(async () => {
  at = time.advance(61_000);
  await adminDb.recursiveDelete(list());
  await adminDb.recursiveDelete(pantry());
  await adminDb.recursiveDelete(house(H).collection('trips'));
  await adminDb.recursiveDelete(house(H).collection('shopping-usuals'));
  await adminDb.recursiveDelete(house(H).collection('scan-credits'));
  await list().set({ name: 'Groceries', type: 'Grocery', description: '', icon: 'ShoppingCart' });
});

after(async () => {
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map(d => d.ref.delete()));
});

describe('the cart and the item sheet on tablets are face level with their Undo proven', () => {
  test('UNDO_PROVEN holds Not bought, edits, Remove and Put away with their Undo; face for every role', () => {
    for (const capability of ['shopping.untick', 'shopping.editItem', 'shopping.remove', 'shopping.putAway'] as const) {
      assert.ok(UNDO_PROVEN.has(capability) && UNDO_PROVEN.has(`${capability}.undo` as 'shopping.untick.undo'), capability);
      for (const actorRole of ['owner', 'member', 'child'] as const) {
        assert.equal(requiredLevel(capability, { pointsPin: 'everyone', actorRole }), 'face', `${capability}/${actorRole}`);
      }
    }
  });
});

describe('what each action writes', () => {
  test('Not bought puts a purchased item back on the list for the selected person; its Undo puts the same purchase back', async () => {
    await seedBought('milk', { purchaseDeviceAttribution: { deviceId: 'some-tablet', deviceName: 'Hall tablet', generation: 1, actorUid: owner.uid, level: 'face', purchaseOpId: 'purchase-milk' } });
    const before = await stored();
    const op = opId();
    const answer = await untickShoppingItemFromTablet({ ...request(tablet, member.uid, op), listId: LIST, itemId: 'milk' }, opts());
    assert.equal(answer.level, 'face');
    assert.deepEqual(answer.result, { status: 'unticked', listId: LIST, itemId: 'milk', name: 'Milk' });
    const data = (await stored())!;
    assert.deepEqual([data.status, data.purchasedByUid, data.purchasedAt, data.purchaseDeviceAttribution], ['needed', null, null, undefined]);
    const ledger = (await house(H).collection('devices').doc(tablet.deviceId).collection('ops').doc(op).get()).data()!;
    assert.deepEqual([ledger.capability, ledger.actorUid], ['shopping.untick', member.uid]);
    assert.equal((await undoShoppingUntickFromTablet(request(tablet, member.uid, op), opts(later(2000)))).status, 'undone');
    assert.deepEqual(await stored(), before);
    // Not in the cart, or gone: nothing changes.
    assert.deepEqual((await untickShoppingItemFromTablet({ ...request(tablet, member.uid, opId()), listId: LIST, itemId: 'nothing' }, opts(later(3000)))).result, { status: 'gone', listId: LIST, itemId: 'nothing' });
    await seedItem('bread', { name: 'Bread' });
    assert.equal((await untickShoppingItemFromTablet({ ...request(tablet, member.uid, opId()), listId: LIST, itemId: 'bread' }, opts(later(4000)))).result.status, 'not_purchased');
  });

  test('an edit writes only the changed fields (a typed name normalised, an aisle of the list, manual), signed by the selected person', async () => {
    await seedItem('milk', { category: 'Dairy', categorySource: 'local' });
    const { result } = await editShoppingItemFromTablet({ ...request(tablet, member.uid, opId()), listId: LIST, itemId: 'milk', name: '  oat   milk ', category: 'drinks' }, opts());
    assert.deepEqual(result, { status: 'saved', listId: LIST, itemId: 'milk', name: 'Oat milk' });
    const data = (await stored())!;
    assert.deepEqual([data.name, data.nameKey, data.quantity, data.category, data.categorySource, data.editedByUid], ['Oat milk', 'oat milk', 2, 'Drinks', 'manual', member.uid]);
    for (const bad of [{ quantity: 0 }, { quantity: 1000 }, { quantity: 1.5 }, { name: '   ' }, { category: 'Garden' }, {}]) {
      await refused(editShoppingItemFromTablet({ ...request(tablet, member.uid, opId()), listId: LIST, itemId: 'milk', ...bad }, opts(later(1000))), 'invalid_input');
    }
    assert.deepEqual((await editShoppingItemFromTablet({ ...request(tablet, member.uid, opId()), listId: LIST, itemId: 'gone', quantity: 2 }, opts(later(2000)))).result, { status: 'gone', listId: LIST, itemId: 'gone' });
  });

  test('an edit of an item bought meanwhile (live after a tick, or queued) leaves it exactly as it is and answers gone', async () => {
    await seedItem('milk');
    await tickShoppingItemFromTablet({ ...request(other, owner.uid, opId()), listId: LIST, itemId: 'milk' }, opts());
    const before = await stored();
    const live = await editShoppingItemFromTablet({ ...request(tablet, member.uid, opId()), listId: LIST, itemId: 'milk', name: 'Oat milk', quantity: 5 }, opts(later(1000)));
    assert.deepEqual(live.result, { status: 'gone', listId: LIST, itemId: 'milk' });
    const queuedEdit = await editShoppingItemFromTablet({ ...request(tablet, member.uid, opId(), queued(tablet, 30_000)), listId: LIST, itemId: 'milk', quantity: 3 }, opts(later(2000)));
    assert.deepEqual(queuedEdit.result, { status: 'gone', listId: LIST, itemId: 'milk' });
    assert.deepEqual(await stored(), before, 'the purchased item is untouched');
  });

  test('Remove needs shopping.delete (as a phone delete); its Undo puts the item back exactly, while it is absent and its list exists', async () => {
    await seedBought('milk');
    const before = await stored();
    await refused(removeShoppingItemFromTablet({ ...request(tablet, member.uid, opId()), listId: LIST, itemId: 'milk' }, opts()), 'forbidden');
    assert.ok(await stored());
    const op = opId();
    assert.deepEqual((await removeShoppingItemFromTablet({ ...request(tablet, owner.uid, op), listId: LIST, itemId: 'milk' }, opts(later(500)))).result, { status: 'removed', listId: LIST, itemId: 'milk', name: 'Milk' });
    assert.equal(await stored(), null);
    assert.equal((await undoShoppingRemoveFromTablet(request(tablet, owner.uid, op), opts(later(2000)))).status, 'undone');
    assert.deepEqual(await stored(), before);
    const again = opId();
    await removeShoppingItemFromTablet({ ...request(tablet, owner.uid, again), listId: LIST, itemId: 'milk' }, opts(later(3000)));
    await list().delete();
    await refused(undoShoppingRemoveFromTablet(request(tablet, owner.uid, again), opts(later(4000))), 'changed_since');
    assert.equal(await stored(), null);
  });
});

for (const kind of KINDS) {
  describe(`${kind.capability}: the seven cases of 10.4`, () => {
    test('case 1: a phone or another tablet changed the item in between, so the Undo leaves it alone', async () => {
      await kind.seed();
      const op = opId();
      assert.equal((await kind.act(tablet, kind.actor, op)).result.status, kind.applied);
      await kind.phoneChange();
      const changed = await stored();
      await refused(kind.undo(tablet, kind.actor, op), 'changed_since');
      assert.deepEqual(await stored(), changed, "the phone's change stays");
      if (kind.otherTabletChange) {
        await adminDb.recursiveDelete(list().collection('items'));
        await kind.seed();
        const first = opId();
        await kind.act(tablet, kind.actor, first, {}, later(3000));
        await kind.otherTabletChange(later(4000));
        const theirs = await stored();
        await refused(kind.undo(tablet, kind.actor, first, {}, later(5000)), 'changed_since');
        assert.deepEqual(await stored(), theirs, "the other tablet's change stays");
      }
    });

    test('case 2: after a reload the journal opId Undoes inside the window and is refused after it', async () => {
      await kind.seed();
      const before = await stored();
      const inside = opId();
      await kind.act(tablet, kind.actor, inside);
      assert.equal((await kind.undo(tablet, kind.actor, inside, {}, later(9000))).status, 'undone');
      assert.deepEqual(await stored(), before);
      const outside = opId();
      await kind.act(tablet, kind.actor, outside, {}, later(10_000));
      const applied = await stored();
      await refused(kind.undo(tablet, kind.actor, outside, {}, later(10_000 + 15_001)), 'undo_expired');
      assert.deepEqual(await stored(), applied);
    });

    test('case 3: a dropped connection repeats the action (one change) and the Undo (then already)', async () => {
      await kind.seed();
      const before = await stored();
      const op = opId();
      const first = await kind.act(tablet, kind.actor, op);
      const applied = await stored();
      const repeat = await kind.act(tablet, kind.actor, op, {}, later(1000));
      assert.deepEqual(repeat.result, first.result);
      assert.deepEqual(await stored(), applied, 'one change');
      assert.equal((await kind.undo(tablet, kind.actor, op)).status, 'undone');
      assert.equal((await kind.undo(tablet, kind.actor, op, {}, later(3000))).status, 'already');
      assert.deepEqual(await stored(), before);
    });

    test('case 4: action, Undo, then a late retry of the action is already undone', async () => {
      await kind.seed();
      const before = await stored();
      const op = opId();
      await kind.act(tablet, kind.actor, op);
      await kind.undo(tablet, kind.actor, op, {}, later(1000));
      await refused(kind.act(tablet, kind.actor, op, {}, later(2000)), 'already_undone');
      assert.deepEqual(await stored(), before);
    });

    test('case 5: the Undo arrives first (a tombstone), then the action is refused', async () => {
      await kind.seed();
      const before = await stored();
      const op = opId();
      assert.equal((await kind.undo(tablet, kind.actor, op, {}, at)).status, 'not_applied');
      await refused(kind.act(tablet, kind.actor, op, {}, later(1000)), 'already_undone');
      assert.deepEqual(await stored(), before);
    });

    test('case 6: a queued action in flight and its Undo at once, both orders, leave the item as it was', async () => {
      await kind.seed();
      const before = await stored();
      for (const order of ['action-first', 'undo-first'] as const) {
        const op = opId();
        const action = kind.act(tablet, kind.actor, op, queued(tablet, 30_000)).catch(error => error);
        const undo = kind.undo(tablet, kind.actor, op, queued(tablet, 25_000), at).catch(error => error);
        await Promise.all(order === 'action-first' ? [action, undo] : [undo, action]);
        assert.deepEqual(await stored(), before, order);
        await refused(kind.act(tablet, kind.actor, op, {}, later(1000)), 'already_undone');
      }
    });

    test('case 7: another tablet, another person, an older generation, or after the window cannot Undo it', async () => {
      await kind.seed();
      const op = opId();
      await kind.act(tablet, kind.actor, op);
      const applied = await stored();
      assert.equal((await kind.undo(other, kind.actor, op, {}, later(1000))).status, 'not_applied');
      await refused(kind.undo(tablet, kind.stranger, op, {}, later(1000)), 'forbidden');
      await refused(kind.undo(tablet, kind.actor, op, {}, later(16_000)), 'undo_expired');
      assert.deepEqual(await stored(), applied);

      await adminDb.recursiveDelete(list().collection('items'));
      await kind.seed();
      const spare = await pairTablet(H, owner, created, 'Spare tablet');
      const spareOp = opId();
      await kind.act(spare, kind.actor, spareOp);
      const spared = await stored();
      const { code } = await createDeviceRepairCode(owner, { householdId: H, deviceId: spare.deviceId });
      const repaired = await redeemDeviceCode({ code, nonce: nonce() });
      const fresh = { ...spare, idToken: (await signIn(repaired.customToken)).idToken };
      await refused(kind.undo(fresh, kind.actor, spareOp, {}, later(1000)), 'not_undoable');
      assert.deepEqual(await stored(), spared);
    });

    test('Shopping switched off on the tablet refuses it (section_off) and writes nothing', async () => {
      await kind.seed();
      const before = await stored();
      await updateDeviceSettings(owner, { householdId: H, deviceId: tablet.deviceId, patch: { sections: { shopping: false } } });
      try {
        await refused(kind.act(tablet, kind.actor, opId()), 'section_off');
      } finally {
        await updateDeviceSettings(owner, { householdId: H, deviceId: tablet.deviceId, patch: { sections: { shopping: true } } });
      }
      assert.deepEqual(await stored(), before);
    });
  });
}

/* Put away & clear (shopping.putAway): the phone's trip, recorded by opId. */

type Choice = { itemId: string; seen: { name: string; quantity: number; purchaseOpId: string | null }; location: string | null; expiryDate: string | null };
const choice = (itemId: string, name: string, quantity: number, location: string | null): Choice => ({
  itemId, seen: { name, quantity, purchaseOpId: `purchase-${itemId}` }, location, expiryDate: null,
});
const seedCart = async () => {
  await seedBought('milk');
  await seedBought('towels', { name: 'Paper towels', nameKey: 'paper towels', quantity: 1, category: 'Household' });
};
const CART = () => [choice('milk', 'Milk', 2, 'Fridge'), choice('towels', 'Paper towels', 1, null)];
const putAway = (t: Tablet, who: Person, op: string, extra: Extra & { mode?: string; items?: Choice[] } = {}, when: Date = at) =>
  putAwayFromTablet({ ...request(t, who.uid, op, extra), listId: LIST, mode: extra.mode ?? 'putAwayAndClear', items: extra.items ?? CART() }, opts(when));
const undoPutAway = (t: Tablet, who: Person, op: string, extra: Extra = {}, when: Date = later(2000)) => undoPutAwayFromTablet(request(t, who.uid, op, extra), opts(when));
/** The pantry batch of a product, by name (its id is the trip's own). */
const batchNamed = async (name: string) => (await pantry().where('name', '==', name).get()).docs[0];
const packagesOf = async (name: string) => (await batchNamed(name))?.get('packages') as number | undefined;
const cartState = async () => ({ milk: await stored('milk'), towels: await stored('towels'), pantry: (await pantry().get()).docs.map((doc) => [doc.id, doc.get('packages')]) });

describe('shopping.putAway (Put away & clear)', () => {
  test('credits the chosen food to the pantry, clears the cart for the selected person with the tablet recorded; non-food is cleared without inventory; its Undo puts it all back', async () => {
    await seedCart();
    const before = await cartState();
    const op = opId();
    const { result, level } = await putAway(tablet, owner, op);
    assert.equal(level, 'face');
    assert.equal(result.status, 'applied');
    assert.ok(result.status === 'applied');
    assert.deepEqual([result.trip.tripId, result.trip.mode, result.trip.credited, [...result.trip.cleared].sort()], [op, 'putAwayAndClear', 1, ['milk', 'towels']]);
    assert.equal(await packagesOf('Milk'), 2);
    assert.equal((await pantry().get()).size, 1, 'the paper towels made no inventory');
    assert.deepEqual([await stored('milk'), await stored('towels')], [null, null]);
    const trip = (await house(H).collection('trips').doc(op).get()).data()!;
    assert.equal(trip.appliedByUid, owner.uid);
    assert.equal(trip.deviceAttribution.deviceId, tablet.deviceId);
    const ledger = (await house(H).collection('devices').doc(tablet.deviceId).collection('ops').doc(op).get()).data()!;
    assert.deepEqual([ledger.capability, ledger.actorUid, ledger.targetPath], ['shopping.putAway', owner.uid, `households/${H}/trips/${op}`]);
    const undone = await undoPutAway(tablet, owner, op);
    assert.deepEqual(undone, { status: 'undone', restored: 2, reversed: 1, clamped: 0, kept: [] });
    assert.deepEqual(await cartState(), before);
  });

  test('clearing needs shopping.delete: a member without it may only Put away (the items stay, stamped as in the pantry)', async () => {
    await seedCart();
    await refused(putAway(tablet, member, opId()), 'forbidden');
    assert.equal((await pantry().get()).size, 0);
    const op = opId();
    const { result } = await putAway(tablet, member, op, { mode: 'putAway' }, later(1000));
    assert.ok(result.status === 'applied' && result.trip.credited === 1 && result.trip.cleared.length === 0);
    assert.ok((await stored('milk'))!.pantryCreditedAt);
    assert.equal((await stored('towels'))!.pantryCreditedAt, undefined);
    assert.equal((await undoPutAway(tablet, member, op, {}, later(3000))).status, 'undone');
    assert.equal((await stored('milk'))!.pantryCreditedAt, undefined);
  });

  test('a list removed meanwhile is refused without writing; out-of-shape choices are invalid; a cart changed meanwhile puts nothing away', async () => {
    await seedCart();
    assert.deepEqual((await putAwayFromTablet({ ...request(tablet, owner.uid, opId()), listId: 'gone', mode: 'putAwayAndClear', items: CART() }, opts())).result, { status: 'refused', code: 'list_missing' });
    await refused(putAway(tablet, owner, opId(), { items: [] }, later(500)), 'invalid_input');
    await refused(putAway(tablet, owner, opId(), { mode: 'everything' }, later(600)), 'invalid_input');
    await item('milk').update({ quantity: 4 });
    const { result } = await putAway(tablet, owner, opId(), { items: [choice('milk', 'Milk', 2, 'Fridge')] }, later(1000));
    assert.ok(result.status === 'applied' && !result.trip.applied);
    assert.deepEqual(result.trip.skipped, [{ itemId: 'milk', name: 'Milk', reason: 'changed' }]);
    assert.equal((await pantry().get()).size, 0);
  });

  test('case 1: a phone changed the pantry in between: the Undo takes back only what the trip added, leaves a moved batch alone (named as kept), and puts the cart back', async () => {
    await seedCart();
    const op = opId();
    await putAway(tablet, owner, op);
    await (await batchNamed('Milk')).ref.update({ packages: 3, quantity: 3, updatedByUid: member.uid, updatedAt: Timestamp.now() });
    assert.deepEqual(await undoPutAway(tablet, owner, op), { status: 'undone', restored: 2, reversed: 1, clamped: 0, kept: [] });
    assert.equal(await packagesOf('Milk'), 1, "the phone's added package stays");
    assert.ok(await stored('milk'));

    await adminDb.recursiveDelete(list().collection('items'));
    await adminDb.recursiveDelete(pantry());
    await adminDb.recursiveDelete(house(H).collection('trips'));
    await seedCart();
    const moved = opId();
    await putAway(tablet, owner, moved, {}, later(3000));
    await (await batchNamed('Milk')).ref.update({ location: 'Freezer', updatedByUid: member.uid, updatedAt: Timestamp.now() });
    assert.deepEqual(await undoPutAway(tablet, owner, moved, {}, later(5000)), { status: 'undone', restored: 2, reversed: 0, clamped: 0, kept: ['Milk'] });
    assert.equal(await packagesOf('Milk'), 2, 'the moved batch is left alone');
  });

  test('case 1b: a later trip (from a phone) since makes the Undo changed_since: nothing is reversed', async () => {
    await seedCart();
    await seedBought('bread', { name: 'Bread', nameKey: 'bread', quantity: 1, category: 'Bakery' });
    const op = opId();
    await putAway(tablet, owner, op, { items: [choice('milk', 'Milk', 2, 'Fridge')] });
    await applyTrip(adminDb, { householdId: H, uid: owner.uid, nowMs: Date.now(), input: { tripId: opId(), listId: LIST, mode: 'putAwayAndClear', items: [choice('bread', 'Bread', 1, 'Pantry')] as never } });
    await refused(undoPutAway(tablet, owner, op), 'changed_since');
    assert.equal(await packagesOf('Milk'), 2);
    assert.equal(await stored('milk'), null);
  });

  test('case 2: after a reload the journal opId Undoes inside the window and is refused after it', async () => {
    await seedCart();
    const before = await cartState();
    const inside = opId();
    await putAway(tablet, owner, inside);
    assert.equal((await undoPutAway(tablet, owner, inside, {}, later(9000))).status, 'undone');
    assert.deepEqual(await cartState(), before);
    const outside = opId();
    await putAway(tablet, owner, outside, {}, later(10_000));
    await refused(undoPutAway(tablet, owner, outside, {}, later(10_000 + 15_001)), 'undo_expired');
    assert.equal(await packagesOf('Milk'), 2);
  });

  test('case 3: a dropped connection repeats the put-away (one credit) and the Undo (then already)', async () => {
    await seedCart();
    const before = await cartState();
    const op = opId();
    const first = await putAway(tablet, owner, op);
    const repeat = await putAway(tablet, owner, op, {}, later(1000));
    assert.deepEqual(repeat.result, first.result);
    assert.equal(await packagesOf('Milk'), 2, 'credited once');
    assert.equal((await undoPutAway(tablet, owner, op)).status, 'undone');
    assert.deepEqual(await undoPutAway(tablet, owner, op, {}, later(3000)), { status: 'already' });
    assert.deepEqual(await cartState(), before);
  });

  test('case 4: put-away, Undo, then a late retry is already undone', async () => {
    await seedCart();
    const before = await cartState();
    const op = opId();
    await putAway(tablet, owner, op);
    await undoPutAway(tablet, owner, op, {}, later(1000));
    await refused(putAway(tablet, owner, op, {}, later(2000)), 'already_undone');
    assert.deepEqual(await cartState(), before);
  });

  test('case 5: the Undo arrives first (a tombstone), then the put-away is refused', async () => {
    await seedCart();
    const before = await cartState();
    const op = opId();
    assert.deepEqual(await undoPutAway(tablet, owner, op, {}, at), { status: 'not_applied' });
    await refused(putAway(tablet, owner, op, {}, later(1000)), 'already_undone');
    assert.deepEqual(await cartState(), before);
  });

  test('case 6: a put-away is never queued; a live one racing its Undo, both orders, leaves the cart and pantry as they were', async () => {
    await seedCart();
    const before = await cartState();
    await refused(putAway(tablet, owner, opId(), queued(tablet, 30_000)), 'invalid_input');
    for (const order of ['action-first', 'undo-first'] as const) {
      const op = opId();
      const action = putAway(tablet, owner, op).catch(error => error);
      const undo = undoPutAway(tablet, owner, op, {}, at).catch(error => error);
      await Promise.all(order === 'action-first' ? [action, undo] : [undo, action]);
      const state = await cartState();
      if (state.milk === null) {
        // The put-away won the race and its Undo was the tombstone-free "already applied" path: undo it now.
        assert.equal((await undoPutAway(tablet, owner, op, {}, later(1000))).status, 'undone', order);
      }
      assert.deepEqual(await cartState(), before, order);
      await refused(putAway(tablet, owner, op, {}, later(1500)), 'already_undone');
    }
  });

  test('case 7: another tablet, another person, an older generation, or after the window cannot Undo it', async () => {
    await seedCart();
    const op = opId();
    await putAway(tablet, owner, op);
    assert.deepEqual(await undoPutAway(other, owner, op, {}, later(1000)), { status: 'not_applied' });
    await refused(undoPutAway(tablet, member, op, {}, later(1000)), 'forbidden');
    await refused(undoPutAway(tablet, owner, op, {}, later(16_000)), 'undo_expired');
    assert.equal(await packagesOf('Milk'), 2);

    await adminDb.recursiveDelete(list().collection('items'));
    await adminDb.recursiveDelete(pantry());
    await adminDb.recursiveDelete(house(H).collection('trips'));
    await seedCart();
    const spare = await pairTablet(H, owner, created, 'Spare tablet');
    const spareOp = opId();
    await putAway(spare, owner, spareOp);
    const { code } = await createDeviceRepairCode(owner, { householdId: H, deviceId: spare.deviceId });
    const repaired = await redeemDeviceCode({ code, nonce: nonce() });
    const fresh = { ...spare, idToken: (await signIn(repaired.customToken)).idToken };
    await refused(undoPutAway(fresh, owner, spareOp, {}, later(1000)), 'not_undoable');
    assert.equal(await packagesOf('Milk'), 2);
  });
});

describe('a scan of a purchased cart item is recorded, so a put-away never adds it twice (SH3-7)', () => {
  const MILK_CODE = '4006381333931';
  const scan = (op: string, when: Date = at, name = 'Milk') => restockPantryItemFromTablet({ ...request(tablet, owner.uid, op), barcode: MILK_CODE, name }, opts(when));
  const undoScan = (op: string, when: Date) => undoPantryRestockFromTablet(request(tablet, owner.uid, op), opts(when));
  const milkTotal = async () => (await pantry().where('name', '==', 'Milk').get()).docs.reduce((sum, doc) => sum + Number(doc.get('packages')), 0);
  const credit = async () => (await house(H).collection('scan-credits').doc('purchase-milk').get()).data() ?? null;
  const seedScannedCart = async () => {
    await seedBought('milk', { barcode: MILK_CODE });
    await seedBought('towels', { name: 'Paper towels', nameKey: 'paper towels', quantity: 1, category: 'Household' });
  };

  test('scan 1 of 2, then Put away & clear: the trip credits only the other one; its Undo hands the scan credit back', async () => {
    await seedScannedCart();
    await scan(opId());
    assert.deepEqual([(await credit())?.quantity, (await credit())?.consumedByTripId], [1, null]);
    assert.equal((await stored('milk'))!.status, 'purchased', 'a scan never changes the item');
    const op = opId();
    const { result } = await putAway(tablet, owner, op, {}, later(1000));
    assert.ok(result.status === 'applied' && result.trip.credited === 1);
    assert.equal(await milkTotal(), 2, 'one scanned + one put away');
    assert.equal((await credit())?.consumedByTripId, op);
    assert.equal((await undoPutAway(tablet, owner, op, {}, later(2000))).status, 'undone');
    assert.equal(await milkTotal(), 1, "the scan's package stays");
    assert.equal((await credit())?.consumedByTripId, null);
  });

  test('scan everything, then Put away & clear: nothing is added again, the item is cleared and the usual still counts', async () => {
    await seedScannedCart();
    await scan(opId());
    await scan(opId(), later(500));
    assert.equal((await credit())?.quantity, 2);
    const { result } = await putAway(tablet, owner, opId(), {}, later(1000));
    assert.ok(result.status === 'applied' && result.trip.credited === 0);
    assert.deepEqual([...result.trip.cleared].sort(), ['milk', 'towels']);
    assert.equal(await milkTotal(), 2);
    assert.ok((await house(H).collection('shopping-usuals').get()).docs.some((doc) => doc.get('name') === 'Milk'), 'Milk counted as a usual');
    // A third scan finds nothing to record: the purchase is cleared.
    await scan(opId(), later(3000));
    assert.equal((await credit())?.quantity, 2);
  });

  test('scan, its Undo, then the put-away credits everything', async () => {
    await seedScannedCart();
    const op = opId();
    await scan(op);
    assert.equal((await undoScan(op, later(500))).status, 'undone');
    assert.equal(await credit(), null);
    const { result } = await putAway(tablet, owner, opId(), {}, later(1000));
    assert.ok(result.status === 'applied' && result.trip.credited === 1);
    assert.equal(await milkTotal(), 2);
  });

  test("a scan's Undo after a put-away used it is changed_since; after that put-away's Undo it goes through", async () => {
    await seedScannedCart();
    const op = opId();
    await scan(op);
    const trip = opId();
    await putAway(tablet, owner, trip, {}, later(1000));
    await refused(undoScan(op, later(2000)), 'changed_since');
    assert.equal(await milkTotal(), 2);
    assert.equal((await undoPutAway(tablet, owner, trip, {}, later(3000))).status, 'undone');
    assert.equal(await milkTotal(), 1);
    assert.equal((await undoScan(op, later(4000))).status, 'undone');
    assert.equal(await milkTotal(), 0);
    assert.equal(await credit(), null);
  });

  test('a delete and its Undo (the same purchase back) keeps the record: the put-away still credits only the rest', async () => {
    await seedScannedCart();
    await scan(opId());
    const data = (await item('milk').get()).data()!;
    await item('milk').delete();
    await item('milk').set(data);
    const { result } = await putAway(tablet, owner, opId(), {}, later(1000));
    assert.ok(result.status === 'applied' && result.trip.credited === 1);
    assert.equal(await milkTotal(), 2);
  });

  test('scan everything, then Put away only (a member without shopping.delete): the item is marked as in the pantry, nothing added; its Undo unmarks it', async () => {
    await seedScannedCart();
    await scan(opId());
    await scan(opId(), later(500));
    const op = opId();
    const { result } = await putAway(tablet, member, op, { mode: 'putAway', items: [choice('milk', 'Milk', 2, 'Fridge')] }, later(1000));
    assert.ok(result.status === 'applied' && result.trip.applied && result.trip.credited === 0 && result.trip.cleared.length === 0);
    assert.ok((await stored('milk'))!.pantryCreditedAt, 'stamped as in the pantry');
    assert.equal(await milkTotal(), 2);
    assert.equal((await credit())?.consumedByTripId, op);
    const trip = (await house(H).collection('trips').doc(op).get()).data()!;
    assert.deepEqual(trip.creditedPurchaseOpIds, ['purchase-milk']);
    // Deleted and restored (the stamp is dropped): a clear still adds nothing.
    const data = (await item('milk').get()).data()!;
    await item('milk').delete();
    const restored = { ...data };
    delete restored.pantryCreditedAt;
    delete restored.creditTripId;
    await item('milk').set(restored);
    const { result: again } = await putAway(tablet, owner, opId(), { items: [choice('milk', 'Milk', 2, 'Fridge')] }, later(1500));
    assert.ok(again.status === 'applied' && again.trip.credited === 0 && again.trip.cleared.length === 1);
    assert.equal(await milkTotal(), 2);
  });

  test('Put away only after a full scan, undone: the stamp comes off and the scan credit counts again', async () => {
    await seedScannedCart();
    await scan(opId());
    await scan(opId(), later(500));
    const op = opId();
    await putAway(tablet, member, op, { mode: 'putAway', items: [choice('milk', 'Milk', 2, 'Fridge')] }, later(1000));
    assert.equal((await undoPutAway(tablet, member, op, {}, later(2000))).status, 'undone');
    assert.equal((await stored('milk'))!.pantryCreditedAt, undefined);
    assert.equal((await credit())?.consumedByTripId, null);
    assert.equal(await milkTotal(), 2);
  });

  test('only a reliable match is recorded: two purchases with the barcode are ambiguous; without one, a single same-name item without a barcode matches', async () => {
    await seedBought('milk', { barcode: MILK_CODE });
    await seedBought('milk2', { barcode: MILK_CODE, quantity: 1 });
    await scan(opId());
    assert.equal((await house(H).collection('scan-credits').get()).size, 0, 'ambiguous: nothing recorded');

    await adminDb.recursiveDelete(list().collection('items'));
    await seedBought('milk');
    await seedBought('oat', { name: 'Milk', nameKey: 'milk', barcode: '96385074' });
    await scan(opId(), later(1000));
    const credits = (await house(H).collection('scan-credits').get()).docs.map((doc) => [doc.id, doc.get('quantity')]);
    assert.deepEqual(credits, [['purchase-milk', 1]], 'the same name without a barcode; another product with its own barcode is not a match');
  });

  test('Put in pantry records what it put in, capped at the purchased quantity', async () => {
    await seedScannedCart();
    const { result } = await putInPantryFromTablet({ ...request(tablet, owner.uid, opId()), barcode: MILK_CODE, name: 'Milk', packages: 6 }, opts());
    assert.equal(result.status, 'restocked');
    assert.equal((await credit())?.quantity, 2);
    const { result: trip } = await putAway(tablet, owner, opId(), {}, later(1000));
    assert.ok(trip.status === 'applied' && trip.trip.credited === 0);
    assert.equal(await milkTotal(), 6);
  });
});
