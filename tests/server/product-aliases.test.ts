import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '../../src/lib/server/firebase-admin';
import { AuthorizationError } from '../../src/lib/server/auth';
import { OperationError } from '../../src/lib/server/operation-errors';
import type { AddResult } from '../../src/lib/server/shopping-item-operations';
import { addShoppingItemsForMember, type PersonalScanRequest } from '../../src/lib/server/personal-scanner';
import { addShoppingItemsFromTablet, type DeviceShoppingRequest } from '../../src/lib/server/device-shopping';
import { forgetProductAliasForMember } from '../../src/lib/server/product-aliases';
import { MAX_HOUSEHOLD_ALIASES } from '../../src/lib/products/aliases';
import { buildShoppingListItem } from '../../src/lib/shopping-items';
import { deleteDeviceUsers, personToken, seedHousehold, type Person } from './device-test-helpers';
import { clock, house, opId, pairTablet, type Tablet } from './device-actor-helpers';

// SH3-4: household product aliases. A member's confirmed "Increase quantity" (an add entry with
// `mergeInto` and `rememberAlias`) stores the typed name as an alias of the item's product, in
// the SAME transaction as the merge, on a phone (the person's `shopping.add`) and on a wall
// tablet alike: only when the merge is written (never for a `target_changed` or `gone` add,
// never twice for a replayed opId), never for an item the automatic merge would have picked or a
// name that is already the product's own, bounded per household (the oldest pruned). Forgetting
// one is a server action for a member holding shopping.edit, in their own household only.

const H = 'alias-house';
const H2 = 'alias-other';
const owner: Person = { uid: 'al-owner', email: 'al.owner@example.test', displayName: 'Olive Stone', role: 'owner' };
const sam: Person = { uid: 'al-sam', email: 'al.sam@example.test', displayName: 'Sam', role: 'member' };
const viewer: Person = { uid: 'al-viewer', email: 'al.viewer@example.test', displayName: 'Vic', role: 'member', permissions: { 'shopping.edit': false } };
const otherOwner: Person = { uid: 'al-other-owner', email: 'al.other@example.test', displayName: 'Ola', role: 'owner' };
const LIST = 'groceries';
const created = new Set<string>();
const time = clock(Date.parse('2026-12-01T15:00:00Z'));
const tokens: Record<string, string> = {};
let tablet: Tablet;
let at: Date;
const later = (ms: number) => new Date(at.getTime() + ms);

const list = () => house(H).collection('shopping-lists').doc(LIST);
const item = (id: string) => list().collection('items').doc(id);
const aliases = (householdId = H) => house(householdId).collection('product-aliases');

type Surface = { name: string; add(who: Person, op: string, entries: unknown[], options?: { when?: Date; householdId?: string }): Promise<AddResult> };
const personal: Surface = {
  name: 'personal',
  add: (who, op, entries, options = {}) => addShoppingItemsForMember({
    idToken: tokens[who.uid], householdId: options.householdId ?? H, uid: who.uid, opId: op, listId: LIST, entries,
  } as PersonalScanRequest & { listId: string; entries: unknown[] }, { clock: () => options.when ?? at }),
};
const device: Surface = {
  name: 'device',
  add: async (who, op, entries, options = {}) => (await addShoppingItemsFromTablet({
    idToken: tablet.idToken, householdId: options.householdId ?? H, actorUid: who.uid, opId: op, listId: LIST, entries,
  } as DeviceShoppingRequest & { listId: string; entries: unknown[] }, { clock: () => options.when ?? at })).result,
};

/** A needed item on the list, as a phone saves it. */
const seedItem = async (name: string, quantity = 1, extra: Record<string, unknown> = {}) => {
  const { itemId, data } = buildShoppingListItem({ name, quantity, category: 'Dairy', categorySource: 'manual', addedByUid: owner.uid });
  await item(itemId).set({ ...data, createdAt: Timestamp.fromDate(at), ...extra });
  return itemId;
};

before(async () => {
  await seedHousehold(H, [owner, sam, viewer], { timeZone: 'America/Chicago' });
  await seedHousehold(H2, [otherOwner], { timeZone: 'America/Chicago' });
  tablet = await pairTablet(H, owner, created, 'Kitchen tablet');
  for (const person of [sam, viewer, otherOwner]) tokens[person.uid] = await personToken(person);
});

beforeEach(async () => {
  at = time.advance(61_000);
  await adminDb.recursiveDelete(list());
  await adminDb.recursiveDelete(aliases());
  await adminDb.recursiveDelete(aliases(H2));
  await list().set({ name: 'Groceries', type: 'Grocery' });
});

after(async () => {
  await deleteDeviceUsers([...created]);
  await adminDb.recursiveDelete(house(H));
  await adminDb.recursiveDelete(house(H2));
  const codes = await adminDb.collection('deviceCodes').where('householdId', '==', H).get();
  await Promise.all(codes.docs.map((d) => d.ref.delete()));
  for (const person of [sam, viewer, otherOwner]) await adminAuth.deleteUser(person.uid).catch(() => undefined);
});

for (const surface of [personal, device]) {
  describe(`${surface.name} path: aliases learned from a confirmed merge`, () => {
    test('"Increase quantity" on a similar item raises it and remembers the typed name, in one add', async () => {
      const whole = await seedItem('Whole milk');
      const op = opId();
      const result = await surface.add(sam, op, [{ name: 'milk', quantity: 1, mergeInto: whole, rememberAlias: true }]);
      assert.equal(result.status, 'added');
      assert.ok(result.status === 'added');
      assert.deepEqual(result.aliases, ['milk']);
      assert.deepEqual(result.items, [{ itemId: whole, name: 'Whole milk', quantity: 1, created: false, before: 1, after: 2 }]);
      assert.equal((await item(whole).get()).get('quantity'), 2);
      const stored = (await aliases().doc('milk').get()).data()!;
      assert.equal(stored.alias, 'Milk');
      assert.equal(stored.name, 'Whole milk');
      assert.equal(stored.confirmedByUid, sam.uid);
      assert.equal((stored.confirmedAt as Timestamp).toMillis(), at.getTime());
      assert.deepEqual(Object.keys(stored).sort(), ['alias', 'confirmedAt', 'confirmedByUid', 'name']);
    });

    test('a replay of the same opId answers again and writes nothing more', async () => {
      const whole = await seedItem('Whole milk');
      const op = opId();
      const first = await surface.add(sam, op, [{ name: 'milk', quantity: 1, mergeInto: whole, rememberAlias: true }]);
      await aliases().doc('milk').delete();
      const replay = await surface.add(sam, op, [{ name: 'milk', quantity: 1, mergeInto: whole, rememberAlias: true }], { when: later(1000) });
      assert.deepEqual(replay, first);
      assert.equal((await item(whole).get()).get('quantity'), 2, 'raised once');
      assert.equal((await aliases().doc('milk').get()).exists, false, 'the replay wrote no alias');
    });

    test('nothing is remembered without the confirmation, for a new item, or for the automatic match', async () => {
      const whole = await seedItem('Whole milk');
      const plain = await seedItem('Eggs');
      // A merge chosen without rememberAlias (the scan card's "+1"), and "Add as a new item".
      await surface.add(sam, opId(), [{ name: 'milk', quantity: 1, mergeInto: whole }]);
      await surface.add(sam, opId(), [{ name: 'milk', quantity: 1, forceNew: true }], { when: later(1000) });
      // The item the automatic merge picks anyway, and a name that is already the product's own.
      const auto = await surface.add(sam, opId(), [{ name: 'egg', quantity: 1, mergeInto: plain, rememberAlias: true }], { when: later(2000) });
      const own = await surface.add(sam, opId(), [{ name: 'Whole milk 1 gallon', quantity: 1, mergeInto: whole, rememberAlias: true }], { when: later(3000) });
      assert.ok(auto.status === 'added' && own.status === 'added');
      assert.equal('aliases' in auto, false);
      assert.equal('aliases' in own, false);
      assert.equal((await aliases().get()).size, 0);
      assert.equal((await item(whole).get()).get('quantity'), 3, 'both merges were applied');
    });

    test('an item bought or removed meanwhile (target_changed) or a deleted list (gone) writes no alias', async () => {
      const bought = await seedItem('Whole milk', 1, { status: 'purchased' });
      const changed = await surface.add(sam, opId(), [{ name: 'milk', quantity: 1, mergeInto: bought, rememberAlias: true }]);
      assert.deepEqual(changed, { status: 'target_changed', listId: LIST, itemIds: [bought] });
      await adminDb.recursiveDelete(list());
      const gone = await surface.add(sam, opId(), [{ name: 'milk', quantity: 1, mergeInto: bought, rememberAlias: true }], { when: later(1000) });
      assert.deepEqual(gone, { status: 'gone', listId: LIST });
      assert.equal((await aliases().get()).size, 0);
    });

    test('confirming the same name for another product moves the alias; the cap prunes the oldest', async () => {
      const whole = await seedItem('Whole milk');
      const skim = await seedItem('Skim milk');
      await surface.add(sam, opId(), [{ name: 'milk', quantity: 1, mergeInto: whole, rememberAlias: true }]);
      await surface.add(sam, opId(), [{ name: 'Milk', quantity: 1, mergeInto: skim, rememberAlias: true }], { when: later(1000) });
      assert.equal((await aliases().doc('milk').get()).get('name'), 'Skim milk');
      // A full household: the oldest alias goes to make room, the one confirmed again stays.
      const writer = adminDb.bulkWriter();
      for (let index = 0; index < MAX_HOUSEHOLD_ALIASES; index += 1) {
        const key = `thing ${String(index).padStart(3, '0')}`;
        if (key === 'thing 000' || key === 'thing 001' || key === 'thing 002') {
          void writer.set(aliases().doc(key), { alias: key, name: 'Thing', confirmedByUid: owner.uid, confirmedAt: Timestamp.fromMillis(at.getTime() - 10_000_000 + index) });
        } else {
          void writer.set(aliases().doc(key), { alias: key, name: 'Thing', confirmedByUid: owner.uid, confirmedAt: Timestamp.fromMillis(at.getTime() - 1_000_000 + index) });
        }
      }
      await writer.close();
      await aliases().doc('milk').delete();
      const cream = await seedItem('Heavy whipping cream');
      const result = await surface.add(sam, opId(), [{ name: 'whipping cream', quantity: 1, mergeInto: cream, rememberAlias: true }], { when: later(2000) });
      assert.ok(result.status === 'added');
      assert.deepEqual(result.aliases, ['whipping cream']);
      const after = await aliases().get();
      assert.equal(after.size, MAX_HOUSEHOLD_ALIASES);
      assert.equal((await aliases().doc('thing 000').get()).exists, false, 'the oldest was pruned');
      assert.equal((await aliases().doc('thing 001').get()).exists, true);
      assert.equal((await aliases().doc('whipping cream').get()).get('name'), 'Heavy whipping cream');
    });

    test('another household is never reached', async () => {
      const whole = await seedItem('Whole milk');
      await assert.rejects(surface.add(sam, opId(), [{ name: 'milk', quantity: 1, mergeInto: whole, rememberAlias: true }], { householdId: H2 }));
      assert.equal((await aliases(H2).get()).size, 0);
      assert.equal((await aliases().get()).size, 0);
      assert.equal((await item(whole).get()).get('quantity'), 1);
    });
  });
}

describe('rememberAlias is checked as part of the entry', () => {
  test('without mergeInto, or not true: the add is out of shape and nothing is written', async () => {
    await seedItem('Whole milk');
    for (const entry of [{ name: 'milk', quantity: 1, rememberAlias: true }, { name: 'milk', quantity: 1, forceNew: true, rememberAlias: true }]) {
      await assert.rejects(personal.add(sam, opId(), [entry]), (error: unknown) => error instanceof OperationError && error.code === 'invalid');
    }
    assert.equal((await aliases().get()).size, 0);
  });
});

describe('forgetting an alias ("Not the same? Forget")', () => {
  const seedAlias = () => aliases().doc('milk').set({ alias: 'Milk', name: 'Whole milk', confirmedByUid: sam.uid, confirmedAt: Timestamp.fromDate(at) });

  test('a member with shopping.edit removes it; again is harmless', async () => {
    await seedAlias();
    assert.deepEqual(await forgetProductAliasForMember({ idToken: tokens[sam.uid], householdId: H, aliasKey: 'milk' }), { status: 'forgotten', aliasKey: 'milk' });
    assert.equal((await aliases().doc('milk').get()).exists, false);
    assert.deepEqual(await forgetProductAliasForMember({ idToken: tokens[sam.uid], householdId: H, aliasKey: 'milk' }), { status: 'absent', aliasKey: 'milk' });
  });

  test('refused without shopping.edit, for another household, and for a key that is not one', async () => {
    await seedAlias();
    await assert.rejects(forgetProductAliasForMember({ idToken: tokens[viewer.uid], householdId: H, aliasKey: 'milk' }), AuthorizationError);
    await assert.rejects(forgetProductAliasForMember({ idToken: tokens[otherOwner.uid], householdId: H, aliasKey: 'milk' }), AuthorizationError);
    await assert.rejects(forgetProductAliasForMember({ idToken: tokens[sam.uid], householdId: H, aliasKey: 'a/b' }), (error: unknown) => error instanceof OperationError && error.code === 'invalid');
    await assert.rejects(forgetProductAliasForMember({ idToken: 'not-a-token', householdId: H, aliasKey: 'milk' }), AuthorizationError);
    assert.equal((await aliases().doc('milk').get()).exists, true);
    // The other household's owner forgetting in their own household never touches this one.
    assert.deepEqual(await forgetProductAliasForMember({ idToken: tokens[otherOwner.uid], householdId: H2, aliasKey: 'milk' }), { status: 'absent', aliasKey: 'milk' });
    assert.equal((await aliases().doc('milk').get()).exists, true);
  });
});
