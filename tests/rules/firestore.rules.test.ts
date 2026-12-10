import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  Timestamp,
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  deleteField,
  increment,
  limit,
  orderBy,
  query,
  where,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { restoreItemData } from '../../src/lib/shopping/items';
import { restoreDocument } from '../../src/lib/shopping/item-writes';

const projectId = 'demo-homehub-e2e';
const householdA = 'household-a-e2e';
const householdB = 'household-b-e2e';
let environment: RulesTestEnvironment;

type Identity = { uid: string; email: string };

const users = {
  owner: { uid: 'owner-a', email: 'owner.a@example.test' },
  admin: { uid: 'admin-a', email: 'admin.a@example.test' },
  member: { uid: 'member-a', email: 'member.a@example.test' },
  child: { uid: 'child-a', email: 'child.a@example.test' },
  guest: { uid: 'guest-a', email: 'guest.a@example.test' },
  denied: { uid: 'denied-a', email: 'denied.a@example.test' },
  pending: { uid: 'pending-a', email: 'pending.a@example.test' },
  // Listed in memberEmails but has no membership record (legacy compatibility field only).
  legacy: { uid: 'legacy-a', email: 'legacy.a@example.test' },
  ownerB: { uid: 'owner-b', email: 'owner.b@example.test' },
  stranger: { uid: 'stranger', email: 'stranger@example.test' },
  lonerA: { uid: 'loner-a', email: 'loner.a@example.test' },
  lonerB: { uid: 'loner-b', email: 'loner.b@example.test' },
} satisfies Record<string, Identity>;

const dbFor = (user: Identity) => environment
  .authenticatedContext(user.uid, { email: user.email })
  .firestore();

const now = () => Timestamp.fromDate(new Date('2026-08-01T12:00:00.000Z'));
// Notifications and invites are checked against the real request time.
const inMinutes = (minutes: number) => Timestamp.fromMillis(Date.now() + minutes * 60_000);

// The audience a producer derives (notificationAudience): [targetUserUid],
// [] for an email-only target, otherwise ['*'].
const derivedAudience = (overrides: Record<string, unknown>) => {
  if (typeof overrides.targetUserUid === 'string') return [overrides.targetUserUid];
  if (typeof overrides.targetUserEmail === 'string') return [];
  return ['*'];
};

// A notification document. `audience` defaults to the derived value; pass
// `audience: undefined` for a document written before the field existed.
const notification = (overrides: Record<string, unknown> = {}) => Object.fromEntries(Object.entries({
  householdId: householdA,
  category: 'chores',
  title: 'New chore assigned',
  message: 'You have a new chore.',
  createdAt: inMinutes(0),
  expiresAt: inMinutes(7 * 24 * 60),
  deepLink: '/chores',
  readBy: {},
  dismissedBy: {},
  audience: derivedAudience(overrides),
  ...overrides,
}).filter(([, value]) => value !== undefined));

const seed = async () => {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    const memberEmails = [
      users.owner, users.admin, users.member, users.child, users.guest, users.denied, users.pending, users.legacy,
    ].map(user => user.email);
    await setDoc(doc(db, 'households', householdA), {
      name: 'Household A',
      ownerUid: users.owner.uid,
      ownerEmail: users.owner.email,
      memberEmails,
    });
    await setDoc(doc(db, 'households', householdB), {
      name: 'Household B',
      ownerUid: users.ownerB.uid,
      ownerEmail: users.ownerB.email,
      memberEmails: [users.ownerB.email],
    });

    const memberships: Array<[keyof typeof users, string, string, Record<string, boolean>?]> = [
      ['owner', 'owner', 'active'],
      ['admin', 'admin', 'active'],
      ['member', 'member', 'active'],
      ['child', 'child', 'active'],
      ['guest', 'guest', 'active'],
      ['denied', 'member', 'active', { 'shopping.view': false, 'shopping.edit': false }],
      ['pending', 'newuser', 'pending'],
    ];
    for (const [key, role, status, permissions] of memberships) {
      const user = users[key];
      await setDoc(doc(db, 'households', householdA, 'members', user.uid), {
        uid: user.uid,
        email: user.email,
        role,
        status,
        ...(permissions ? { permissions } : {}),
      });
      await setDoc(doc(db, 'users', user.email), {
        email: user.email,
        householdId: householdA,
        role,
        permissions: permissions ?? {},
      });
    }
    await setDoc(doc(db, 'households', householdB, 'members', users.ownerB.uid), {
      ...users.ownerB,
      role: 'owner',
      status: 'active',
    });
    await setDoc(doc(db, 'users', users.ownerB.email), { email: users.ownerB.email, householdId: householdB, role: 'owner' });
    await setDoc(doc(db, 'users', users.legacy.email), {
      email: users.legacy.email,
      householdId: householdA,
      role: 'super-admin',
      permissions: { 'household.delete': true },
    });
    await setDoc(doc(db, 'users', users.stranger.email), { email: users.stranger.email, householdId: null, role: 'member' });
    await setDoc(doc(db, 'users', users.lonerA.email), { email: users.lonerA.email, householdId: null, role: 'member' });
    await setDoc(doc(db, 'users', users.lonerB.email), {
      email: users.lonerB.email, householdId: null, role: 'member', birthday: '2000-02-02',
    });

    await setDoc(doc(db, 'households', householdA, 'shopping-lists', 'groceries'), { name: 'A groceries' });
    await setDoc(doc(db, 'households', householdB, 'shopping-lists', 'groceries'), { name: 'B groceries' });
    await setDoc(doc(db, 'households', householdA, 'chores', 'task'), { task: 'A task', isCompleted: false });
    await setDoc(doc(db, 'households', householdA, 'home-assets', 'asset'), { name: 'A asset' });
    await setDoc(doc(db, 'households', householdA, 'home-automation', 'credentials'), {
      url: 'https://ha.example.test', accessToken: 'fake-token',
    });
    await setDoc(doc(db, 'households', householdA, 'notifications', 'existing'), notification());
    await setDoc(doc(db, 'inviteCodes', 'AAAA-BBBB-CC'), {
      code: 'AAAA-BBBB-CC',
      householdId: householdA,
      createdByUid: users.owner.uid,
      createdByEmail: users.owner.email,
      createdAt: '2026-08-01T12:00:00.000Z',
      expiresAt: '2026-08-01T12:30:00.000Z',
      maxUses: 1,
      useCount: 0,
    });
  });
};

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync(process.env.HOMEHUB_FIRESTORE_RULES ?? 'firestore.rules', 'utf8') },
  });
});

beforeEach(seed);

after(async () => environment?.cleanup());

describe('household modules', () => {
  test('member can use allowed shopping operations but cannot delete', async () => {
    const db = dbFor(users.member);
    await assertSucceeds(getDoc(doc(db, 'households', householdA, 'shopping-lists', 'groceries')));
    await assertSucceeds(setDoc(doc(db, 'households', householdA, 'shopping-lists', 'hardware'), { name: 'Hardware' }));
    await assertFails(deleteDoc(doc(db, 'households', householdA, 'shopping-lists', 'hardware')));
  });

  test('one household cannot read or write another', async () => {
    const db = dbFor(users.owner);
    await assertFails(getDoc(doc(db, 'households', householdB, 'shopping-lists', 'groceries')));
    await assertFails(setDoc(doc(db, 'households', householdB, 'shopping-lists', 'attack'), { name: 'Denied' }));
    await assertFails(getDoc(doc(db, 'households', householdB)));
  });

  test('permission overrides, pending status and guest/child presets are enforced', async () => {
    await assertFails(getDoc(doc(dbFor(users.denied), 'households', householdA, 'shopping-lists', 'groceries')));
    await assertFails(getDoc(doc(dbFor(users.pending), 'households', householdA, 'chores', 'task')));
    await assertSucceeds(getDoc(doc(dbFor(users.guest), 'households', householdA, 'shopping-lists', 'groceries')));
    await assertFails(setDoc(doc(dbFor(users.guest), 'households', householdA, 'shopping-lists', 'guest-write'), { name: 'Denied' }));
    await assertSucceeds(updateDoc(doc(dbFor(users.child), 'households', householdA, 'chores', 'task'), {
      isCompleted: true,
      completedAt: '2026-08-04T12:00:00.000Z',
      completedAtServer: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(dbFor(users.child), 'households', householdA, 'chores', 'task'), { task: 'Renamed' }));
  });

  test('owners keep destructive access and unknown collections are denied', async () => {
    const db = dbFor(users.owner);
    await assertSucceeds(deleteDoc(doc(db, 'households', householdA, 'home-assets', 'asset')));
    await assertFails(setDoc(doc(db, 'households', householdA, 'future-module', 'document'), { unsafe: true }));
    await assertFails(getDoc(doc(db, 'households', householdA, 'settings', 'legacy')));
  });

  test('unauthenticated callers are denied everywhere', async () => {
    const db = environment.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, 'households', householdA)));
    await assertFails(getDoc(doc(db, 'households', householdA, 'chores', 'task')));
    await assertFails(getDoc(doc(db, 'users', users.owner.email)));
    await assertFails(getDoc(doc(db, 'inviteCodes', 'AAAA-BBBB-CC')));
  });
});

describe('membership is authoritative; legacy fields grant nothing', () => {
  test('a memberEmails-only identity has no access and cannot backfill itself', async () => {
    const db = dbFor(users.legacy);
    await assertFails(getDoc(doc(db, 'households', householdA)));
    await assertFails(getDoc(doc(db, 'households', householdA, 'shopping-lists', 'groceries')));
    for (const role of ['member', 'admin', 'owner']) {
      await assertFails(setDoc(doc(db, 'households', householdA, 'members', users.legacy.uid), {
        uid: users.legacy.uid, email: users.legacy.email, role, status: 'active',
      }));
    }
  });

  test('a pending member reads their own record (not the household), and cannot delete or rewrite either', async () => {
    const db = dbFor(users.pending);
    // Release D: the household document is for approved members only.
    await assertFails(getDoc(doc(db, 'households', householdA)));
    await assertSucceeds(getDoc(doc(db, 'households', householdA, 'members', users.pending.uid)));
    await assertFails(getDoc(doc(db, 'households', householdA, 'members', users.owner.uid)));
    await assertFails(getDocs(collection(db, 'households', householdA, 'members')));
    await assertFails(getDoc(doc(db, 'households', householdA, 'chores', 'task')));
    await assertFails(deleteDoc(doc(db, 'households', householdA, 'members', users.pending.uid)));
    await assertFails(setDoc(doc(db, 'households', householdA, 'members', users.pending.uid), {
      uid: users.pending.uid, email: users.pending.email, role: 'member', status: 'active',
    }));
  });

  test('a pending member cannot promote themselves or edit the member list', async () => {
    const db = dbFor(users.pending);
    await assertFails(updateDoc(doc(db, 'households', householdA, 'members', users.pending.uid), {
      role: 'member', status: 'active',
    }));
    await assertFails(updateDoc(doc(db, 'households', householdA), {
      memberEmails: [users.owner.email, users.pending.email, users.stranger.email],
      updatedAt: '2026-08-01T12:00:00.000Z',
    }));
  });

  test('nobody can create a membership in an existing household from the client', async () => {
    await assertFails(setDoc(doc(dbFor(users.stranger), 'households', householdA, 'members', users.stranger.uid), {
      uid: users.stranger.uid, email: users.stranger.email, role: 'newuser', status: 'pending',
    }));
    await assertFails(setDoc(doc(dbFor(users.owner), 'households', householdA, 'members', users.stranger.uid), {
      uid: users.stranger.uid, email: users.stranger.email, role: 'member', status: 'active',
    }));
  });

  test('approved members list and read membership records', async () => {
    // Audit 3 HH-07: members who do not manage membership list the approved roles only.
    for (const user of [users.owner, users.admin, users.member, users.child, users.guest]) {
      await assertSucceeds(getDocs(query(collection(dbFor(user), 'households', householdA, 'members'), where('role', 'in', ['owner', 'admin', 'member', 'child', 'guest']))));
      await assertSucceeds(getDoc(doc(dbFor(user), 'households', householdA, 'members', users.owner.uid)));
    }
    for (const user of [users.owner, users.admin]) {
      await assertSucceeds(getDocs(collection(dbFor(user), 'households', householdA, 'members')));
    }
    for (const user of [users.member, users.child, users.guest]) {
      await assertFails(getDocs(collection(dbFor(user), 'households', householdA, 'members')));
    }
    await assertFails(getDocs(collection(dbFor(users.ownerB), 'households', householdA, 'members')));
  });

  test('households cannot be listed', async () => {
    await assertFails(getDocs(collection(dbFor(users.owner), 'households')));
  });
});

describe('household creation is server-only', () => {
  test('a new user cannot create a household, even together with their owner record', async () => {
    const db = dbFor(users.stranger);
    const batch = writeBatch(db);
    batch.set(doc(db, 'households', 'new-house'), {
      name: 'New House',
      ownerUid: users.stranger.uid,
      createdAt: '2026-08-01T12:00:00.000Z',
      updatedAt: '2026-08-01T12:00:00.000Z',
    });
    batch.set(doc(db, 'households', 'new-house', 'members', users.stranger.uid), {
      uid: users.stranger.uid, role: 'owner', status: 'active', permissions: {},
    });
    await assertFails(batch.commit());
    await assertFails(setDoc(doc(db, 'households', 'orphan'), {
      name: 'Orphan', ownerUid: users.stranger.uid, ownerEmail: users.stranger.email, memberEmails: [],
    }));
    await assertFails(setDoc(doc(db, 'households', 'lone-owner', 'members', users.stranger.uid), {
      uid: users.stranger.uid, email: users.stranger.email, role: 'owner', status: 'active', permissions: {},
    }));
  });

  test('a household the server created works for its owner straight away', async () => {
    // What createHousehold (Admin SDK) writes: the household, the owner record and the profile cache.
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'households', 'new-house'), {
        name: 'New House', ownerUid: users.stranger.uid, ownerEmail: users.stranger.email,
        memberEmails: [users.stranger.email], timeZone: 'America/Chicago',
      });
      await setDoc(doc(db, 'households', 'new-house', 'members', users.stranger.uid), {
        uid: users.stranger.uid, email: users.stranger.email, role: 'owner', status: 'active', permissions: {},
      });
      await updateDoc(doc(db, 'users', users.stranger.email), { householdId: 'new-house', role: 'owner', permissions: {} });
    });
    const db = dbFor(users.stranger);
    await assertSucceeds(getDoc(doc(db, 'households', 'new-house')));
    await assertSucceeds(getDoc(doc(db, 'households', 'new-house', 'members', users.stranger.uid)));
    await assertSucceeds(setDoc(doc(db, 'households', 'new-house', 'shopping-lists', 'first'), { name: 'First' }));
  });
});

describe('membership and household writes are server-only', () => {
  test('nobody approves, changes roles or permissions, or removes members from the client', async () => {
    for (const actor of [users.owner, users.admin, users.member]) {
      const db = dbFor(actor);
      await assertFails(updateDoc(doc(db, 'households', householdA, 'members', users.pending.uid), {
        role: 'member', status: 'active',
      }));
      await assertFails(updateDoc(doc(db, 'households', householdA, 'members', users.member.uid), { role: 'admin' }));
      await assertFails(updateDoc(doc(db, 'households', householdA, 'members', users.child.uid), {
        permissions: { 'shopping.edit': false },
      }));
      await assertFails(deleteDoc(doc(db, 'households', householdA, 'members', users.guest.uid)));
    }
  });

  test('nobody edits or deletes their own record from the client (leaving is a server operation)', async () => {
    for (const actor of [users.owner, users.admin, users.member, users.child, users.pending]) {
      const db = dbFor(actor);
      await assertFails(updateDoc(doc(db, 'households', householdA, 'members', actor.uid), { displayName: 'New name' }));
      await assertFails(deleteDoc(doc(db, 'households', householdA, 'members', actor.uid)));
    }
  });

  test('ownership cannot be transferred from the client', async () => {
    const db = dbFor(users.owner);
    const batch = writeBatch(db);
    batch.update(doc(db, 'households', householdA), {
      ownerUid: users.admin.uid, updatedAt: '2026-08-01T12:00:00.000Z',
    });
    batch.update(doc(db, 'households', householdA, 'members', users.admin.uid), { role: 'owner', status: 'active', permissions: {} });
    batch.update(doc(db, 'households', householdA, 'members', users.owner.uid), { role: 'admin', status: 'active', permissions: {} });
    await assertFails(batch.commit());
    await assertFails(updateDoc(doc(db, 'households', householdA), { ownerUid: users.admin.uid }));
    await assertFails(updateDoc(doc(db, 'households', householdA), { ownerEmail: users.admin.email }));
  });

  test('nobody renames the household or edits memberEmails from the client', async () => {
    for (const actor of [users.owner, users.admin, users.member]) {
      const db = dbFor(actor);
      await assertFails(updateDoc(doc(db, 'households', householdA), { name: 'Renamed', updatedAt: 'x' }));
      await assertFails(updateDoc(doc(db, 'households', householdA), {
        memberEmails: [users.owner.email, users.stranger.email], updatedAt: 'x',
      }));
    }
    // The legacy permanent invite code is not a client field either.
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { inviteCode: deleteField(), updatedAt: 'x' }));
  });

  test('a role change the server wrote takes effect for the member', async () => {
    // changeMemberRole (Admin SDK) approves the pending person.
    await environment.withSecurityRulesDisabled(context =>
      updateDoc(doc(context.firestore(), 'households', householdA, 'members', users.pending.uid), { role: 'member', status: 'active' }));
    await assertSucceeds(getDoc(doc(dbFor(users.pending), 'households', householdA, 'chores', 'task')));
    await assertSucceeds(getDocs(query(collection(dbFor(users.pending), 'households', householdA, 'members'), where('role', 'in', ['owner', 'admin', 'member', 'child', 'guest']))));
  });

  test('a household without ownerUid (legacy) keeps module access', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'households', householdA), {
        name: 'Legacy', ownerEmail: users.owner.email, memberEmails: [users.owner.email],
      });
    });
    // Module access depends only on membership records.
    await assertSucceeds(getDoc(doc(dbFor(users.member), 'households', householdA, 'chores', 'task')));
  });
});

describe('independent review regressions', () => {
  test('owners and admins set the household timezone; members save their own', async () => {
    await assertSucceeds(updateDoc(doc(dbFor(users.admin), 'households', householdA), { timeZone: 'America/New_York' }));
    await assertSucceeds(updateDoc(doc(dbFor(users.owner), 'households', householdA), { timeZone: 'UTC', updatedAt: 'x' }));
    await assertFails(updateDoc(doc(dbFor(users.member), 'households', householdA), { timeZone: 'UTC' }));
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { timeZone: 'x'.repeat(100) }));
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { timeZone: 7 }));
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { name: 'Fine', timeZone: 'UTC' }));
    await assertSucceeds(updateDoc(doc(dbFor(users.member), 'users', users.member.email), { timeZone: 'America/Denver' }));
  });

  test('owners and admins set the week start (CA-16); nobody else, and only Sunday or Monday', async () => {
    await assertSucceeds(updateDoc(doc(dbFor(users.owner), 'households', householdA), { weekStartsOn: 0, updatedAt: 'x' }));
    await assertSucceeds(updateDoc(doc(dbFor(users.admin), 'households', householdA), { weekStartsOn: 1 }));
    await assertFails(updateDoc(doc(dbFor(users.member), 'households', householdA), { weekStartsOn: 0 }));
    await assertFails(updateDoc(doc(dbFor(users.child), 'households', householdA), { weekStartsOn: 0 }));
    await assertFails(updateDoc(doc(dbFor(users.guest), 'households', householdA), { weekStartsOn: 0 }));
    await assertFails(updateDoc(doc(dbFor(users.ownerB), 'households', householdA), { weekStartsOn: 0 }));
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { weekStartsOn: 2 }));
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { weekStartsOn: '0' }));
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { weekStartsOn: 0, name: 'Renamed' }));
    // A week-start change never needs a time zone in the same write.
    await assertSucceeds(updateDoc(doc(dbFor(users.owner), 'households', householdA), { weekStartsOn: 0 }));
    // A write that changes neither setting is not a settings change (CI: the legacy inviteCode test).
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { updatedAt: 'y' }));
  });

  test('calendar Undo records are server-only (CA-15, CA-27)', async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'calendar-ops', 'op1'), { kind: 'move', choreId: 'c', createdByUid: users.owner.uid });
    });
    for (const user of [users.owner, users.admin, users.member]) {
      await assertFails(getDoc(doc(dbFor(user), 'households', householdA, 'calendar-ops', 'op1')));
      await assertFails(setDoc(doc(dbFor(user), 'households', householdA, 'calendar-ops', 'forged'), { kind: 'move', choreId: 'c', createdByUid: user.uid }));
    }
  });

  test('the phone calendar feed secret is server-only (CA-25)', async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'calendar-feed', 'current'), { token: 't', tokenHash: 'h' });
      await setDoc(doc(context.firestore(), 'calendarFeeds', 'h'), { householdId: householdA });
    });
    for (const user of [users.owner, users.admin, users.member]) {
      await assertFails(getDoc(doc(dbFor(user), 'households', householdA, 'calendar-feed', 'current')));
      await assertFails(setDoc(doc(dbFor(user), 'households', householdA, 'calendar-feed', 'current'), { token: 'mine' }));
      await assertFails(getDoc(doc(dbFor(user), 'calendarFeeds', 'h')));
      await assertFails(setDoc(doc(dbFor(user), 'calendarFeeds', 'forged'), { householdId: householdA }));
    }
  });

  test('households cannot be deleted from the client', async () => {
    await assertFails(deleteDoc(doc(dbFor(users.owner), 'households', householdA)));
  });

  test('no client creates a notification, whatever it says (audit 3 HH-06)', async () => {
    const col = (user: Identity) => collection(dbFor(user), 'households', householdA, 'notifications');
    const assignment = (overrides: Record<string, unknown> = {}) => notification({
      sourceType: 'chore-assignment', sourceId: 'task', targetUserUid: users.owner.uid, ...overrides,
    });
    for (const user of [users.owner, users.admin, users.member, users.child, users.guest]) {
      await assertFails(addDoc(col(user), assignment()));
      await assertFails(addDoc(col(user), notification()));
      await assertFails(addDoc(col(user), notification({ category: 'system' })));
      await assertFails(addDoc(col(user), notification({ sourceType: 'chore-reminder', sourceId: 'r', targetUserUid: user.uid })));
      await assertFails(setDoc(doc(col(user), 'fixed-id'), assignment({ createdByUid: user.uid })));
    }
  });

  test('a Google sign-up profile without householdId can be created', async () => {
    const newcomer = { uid: 'google-newcomer', email: 'google.newcomer@example.test' };
    await assertSucceeds(setDoc(doc(dbFor(newcomer), 'users', newcomer.email), {
      email: newcomer.email, displayName: 'New', role: 'member', forcePasswordChange: false,
    }));
  });

  test('departure records cannot be written from the client, even while deleting your own record', async () => {
    const audit = (user: Identity) => ({
      actorUid: user.uid, actorEmail: user.email, actorName: 'X', action: 'member.left',
      targetUid: user.uid, targetEmail: user.email, targetName: 'X', createdAt: 'x',
    });
    const notice = (user: Identity) => notification({
      category: 'system', title: 'Member left household', message: 'X left the household.',
      deepLink: '/household?tab=members', sourceType: 'household-member-left', sourceId: user.uid,
    });
    for (const user of [users.admin, users.member]) {
      const db = dbFor(user);
      await assertFails(addDoc(collection(db, 'households', householdA, 'auditLogs'), audit(user)));
      // Admins may send system notifications in general; members may not.
      if (user === users.member) await assertFails(addDoc(collection(db, 'households', householdA, 'notifications'), notice(user)));
      const batch = writeBatch(db);
      batch.delete(doc(db, 'households', householdA, 'members', user.uid));
      batch.set(doc(collection(db, 'households', householdA, 'auditLogs')), audit(user));
      batch.set(doc(collection(db, 'households', householdA, 'notifications')), notice(user));
      await assertFails(batch.commit());
    }
    // Whatever its audience, a client batch that leaves and writes the notice is refused.
    for (const audience of [undefined, [], [users.member.uid], [users.owner.uid], ['*']]) {
      const db = dbFor(users.member);
      const batch = writeBatch(db);
      batch.delete(doc(db, 'households', householdA, 'members', users.member.uid));
      batch.set(doc(collection(db, 'households', householdA, 'auditLogs')), audit(users.member));
      batch.set(doc(collection(db, 'households', householdA, 'notifications')), notification({ ...notice(users.member), audience }));
      await assertFails(batch.commit());
    }
  });

  test('reading a missing profile is a plain denial', async () => {
    await assertFails(getDoc(doc(dbFor(users.member), 'users', 'nobody@example.test')));
  });
});

describe('invite codes', () => {
  const invite = (creator: Identity, code: string, household = householdA) => ({
    code, householdId: household, createdByUid: creator.uid, createdByEmail: creator.email,
    createdAt: 'x', expiresAt: inMinutes(30), maxUses: 1, useCount: 0,
  });
  const grantChild = (permissions: Record<string, boolean>) => environment.withSecurityRulesDisabled(context =>
    updateDoc(doc(context.firestore(), 'households', householdA, 'members', users.child.uid), { permissions }));
  const householdCodes = (user: Identity, household = householdA) =>
    getDocs(query(collection(dbFor(user), 'inviteCodes'), where('householdId', '==', household)));

  test('nobody creates invite codes from the client', async () => {
    for (const actor of [users.owner, users.admin, users.member]) {
      await assertFails(setDoc(doc(dbFor(actor), 'inviteCodes', 'ZZZZ-YYYY-XX'), invite(actor, 'ZZZZ-YYYY-XX')));
    }
    await grantChild({ 'household.manageInvites': true });
    await assertFails(setDoc(doc(dbFor(users.child), 'inviteCodes', 'CCCC-CCCC-CC'), invite(users.child, 'CCCC-CCCC-CC')));
    await assertFails(setDoc(doc(dbFor(users.ownerB), 'inviteCodes', 'BBBB-BBBB-BB'), invite(users.ownerB, 'BBBB-BBBB-BB', householdB)));
  });

  test('nobody revokes, redeems or resets invite codes from the client', async () => {
    for (const actor of [users.owner, users.admin, users.stranger]) {
      const ref = doc(dbFor(actor), 'inviteCodes', 'AAAA-BBBB-CC');
      await assertFails(updateDoc(ref, { revokedAt: 'now' }));
      await assertFails(updateDoc(ref, { useCount: 1, usedByUid: actor.uid, usedAt: 'now' }));
      await assertFails(updateDoc(ref, { maxUses: 10 }));
      await assertFails(deleteDoc(ref));
    }
  });

  test('holders of household.manageInvites list and read their household’s codes', async () => {
    await assertSucceeds(householdCodes(users.owner));
    await assertSucceeds(householdCodes(users.admin));
    await assertSucceeds(getDoc(doc(dbFor(users.admin), 'inviteCodes', 'AAAA-BBBB-CC')));
    // An override counts both ways.
    await grantChild({ 'household.manageInvites': true });
    await assertSucceeds(householdCodes(users.child));
    await assertSucceeds(getDoc(doc(dbFor(users.child), 'inviteCodes', 'AAAA-BBBB-CC')));
    await environment.withSecurityRulesDisabled(context =>
      updateDoc(doc(context.firestore(), 'households', householdA, 'members', users.admin.uid), {
        permissions: { 'household.manageInvites': false },
      }));
    await assertFails(householdCodes(users.admin));
  });

  test('everyone else cannot read codes, and nobody probes for free ones', async () => {
    for (const reader of [users.member, users.child, users.guest, users.pending, users.legacy, users.ownerB, users.stranger]) {
      await assertFails(householdCodes(reader));
      await assertFails(getDoc(doc(dbFor(reader), 'inviteCodes', 'AAAA-BBBB-CC')));
    }
    await assertFails(householdCodes(users.owner, householdB));
    await assertFails(getDoc(doc(dbFor(users.owner), 'inviteCodes', 'FREE-CODE-00')));
  });

  test('a code the server created appears for invite managers', async () => {
    // createInvite (Admin SDK) writes the code.
    await environment.withSecurityRulesDisabled(context =>
      setDoc(doc(context.firestore(), 'inviteCodes', 'SRVR-MADE-01'), invite(users.admin, 'SRVR-MADE-01')));
    const snapshot = await assertSucceeds(householdCodes(users.owner));
    assert.ok(snapshot.docs.some(d => d.id === 'SRVR-MADE-01'));
  });
});

describe('profiles', () => {
  test('an owner cannot point someone else’s profile at their household', async () => {
    await assertFails(updateDoc(doc(dbFor(users.ownerB), 'users', users.stranger.email), {
      householdId: householdB, role: 'owner', permissions: {},
    }));
    await assertFails(getDoc(doc(dbFor(users.ownerB), 'users', users.stranger.email)));
  });

  test('nobody updates or clears another person’s household fields from the client', async () => {
    for (const actor of [users.owner, users.admin]) {
      const db = dbFor(actor);
      await assertFails(updateDoc(doc(db, 'users', users.member.email), { role: 'admin', permissions: {} }));
      await assertFails(updateDoc(doc(db, 'users', users.guest.email), { householdId: null, role: 'member', permissions: {} }));
      await assertFails(updateDoc(doc(db, 'users', users.ownerB.email), { role: 'member' }));
      await assertFails(updateDoc(doc(db, 'users', users.member.email), { householdId: householdB }));
    }
  });

  test('users cannot point their own profile at a household, even one they belong to', async () => {
    await assertFails(updateDoc(doc(dbFor(users.stranger), 'users', users.stranger.email), {
      householdId: householdA, role: 'member', permissions: {},
    }));
    // A member's profile cache is written by the server; re-pointing it from the client is denied.
    await environment.withSecurityRulesDisabled(context =>
      updateDoc(doc(context.firestore(), 'users', users.member.email), { householdId: null, role: 'member', permissions: {} }));
    await assertFails(updateDoc(doc(dbFor(users.member), 'users', users.member.email), {
      householdId: householdA, role: 'member', permissions: {},
    }));
    await assertFails(updateDoc(doc(dbFor(users.member), 'users', users.member.email), { role: 'admin' }));
    await assertFails(updateDoc(doc(dbFor(users.member), 'users', users.member.email), { permissions: { 'household.manageMembers': true } }));
  });

  test('users clear their own stale household pointer, and only to the defaults', async () => {
    const ref = (user: Identity) => doc(dbFor(user), 'users', user.email);
    // What AuthProvider writes when the membership record is gone.
    await assertSucceeds(setDoc(ref(users.member), { householdId: null, role: 'member', permissions: {} }, { merge: true }));
    await assertSucceeds(updateDoc(ref(users.child), { householdId: null, role: 'member' }));
    await assertFails(updateDoc(ref(users.guest), { householdId: null, role: 'owner', permissions: {} }));
    await assertFails(updateDoc(ref(users.denied), { householdId: null, role: 'member', permissions: { 'household.delete': true } }));
    await assertFails(updateDoc(doc(dbFor(users.owner), 'users', users.admin.email), { householdId: null, role: 'member', permissions: {} }));
  });

  test('people without a household cannot read each other', async () => {
    await assertFails(getDoc(doc(dbFor(users.lonerA), 'users', users.lonerB.email)));
    await assertSucceeds(getDoc(doc(dbFor(users.lonerA), 'users', users.lonerA.email)));
  });

  test('housemates, pending people and outsiders cannot read each other’s profiles', async () => {
    await assertFails(getDoc(doc(dbFor(users.member), 'users', users.owner.email)));
    await assertFails(getDoc(doc(dbFor(users.pending), 'users', users.owner.email)));
    await assertFails(getDoc(doc(dbFor(users.ownerB), 'users', users.owner.email)));
  });

  test('users create their own profile only, without a household', async () => {
    const newcomer = { uid: 'newcomer', email: 'newcomer@example.test' };
    await assertSucceeds(setDoc(doc(dbFor(newcomer), 'users', newcomer.email), {
      email: newcomer.email, uid: newcomer.uid, householdId: null, role: 'member',
    }));
    await assertFails(setDoc(doc(dbFor(newcomer), 'users', 'someone@example.test'), {
      email: 'someone@example.test', householdId: null, role: 'member',
    }));
    await assertFails(setDoc(doc(dbFor(users.stranger), 'users', 'x@example.test'), {
      email: 'x@example.test', householdId: householdA, role: 'owner',
    }));
  });

  test('the forced password change flag can no longer be written by its owner (PR-8)', async () => {
    const ref = (user: Identity) => doc(dbFor(user), 'users', user.email);
    await assertFails(updateDoc(ref(users.member), { forcePasswordChange: true }));
    await assertFails(updateDoc(ref(users.member), { forcePasswordChange: false }));
    // A legacy profile that still holds it stays editable; only an ops script clears it.
    await environment.withSecurityRulesDisabled(context =>
      updateDoc(doc(context.firestore(), 'users', users.member.email), { forcePasswordChange: true }));
    await assertSucceeds(updateDoc(ref(users.member), { displayName: 'Member A' }));
    await assertFails(updateDoc(ref(users.member), { forcePasswordChange: deleteField() }));
  });

  test('a theme change merges only the changed keys into the stored theme (PR-6)', async () => {
    const ref = doc(dbFor(users.member), 'users', users.member.email);
    await assertSucceeds(setDoc(ref, { theme: { version: 2, mode: 'dark', darkPreset: 'hearth', lightPreset: 'light', reduceMotion: false } }, { merge: true }));
    await assertSucceeds(setDoc(ref, { theme: { version: 2, reduceMotion: true } }, { merge: true }));
    const stored = (await getDoc(ref)).get('theme');
    assert.deepEqual(stored, { version: 2, mode: 'dark', darkPreset: 'hearth', lightPreset: 'light', reduceMotion: true });
  });

  test('a person may set a short nickname on their own profile only (PR-25)', async () => {
    const ref = (user: Identity, owner: Identity = user) => doc(dbFor(user), 'users', owner.email);
    await assertSucceeds(updateDoc(ref(users.member), { nickname: 'Mom' }));
    await assertSucceeds(updateDoc(ref(users.member), { nickname: null }));
    await assertFails(updateDoc(ref(users.member), { nickname: 'x'.repeat(21) }));
    await assertFails(updateDoc(ref(users.member), { nickname: 42 }));
    await assertFails(updateDoc(ref(users.owner, users.member), { nickname: 'Boss' }));
  });

  test('member colours and birthdays are server-written: nobody writes them from a client (PR-24, PR-25)', async () => {
    for (const actor of [users.member, users.owner]) {
      const db = dbFor(actor);
      await assertFails(updateDoc(doc(db, 'households', householdA, 'members', actor.uid), { color: 3 }));
      await assertFails(updateDoc(doc(db, 'households', householdA, 'members', actor.uid), { birthday: { month: 5, day: 4 } }));
    }
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA, 'members', users.member.uid), { color: 2 }));
  });

  test('per-user notification inboxes cannot be written by others', async () => {
    await assertFails(setDoc(doc(dbFor(users.owner), 'users', users.member.email, 'notifications', 'n'), { message: 'hi' }));
  });
});

describe('profile demographics (no longer collected)', () => {
  const seedLegacyDemographics = () => environment.withSecurityRulesDisabled(async context => {
    await updateDoc(doc(context.firestore(), 'users', users.member.email), { birthday: '2/2', gender: 'female' });
  });

  test('a profile that still holds birthday and gender stays readable and updatable', async () => {
    await seedLegacyDemographics();
    await assertSucceeds(getDoc(doc(dbFor(users.member), 'users', users.member.email)));
    await assertSucceeds(updateDoc(doc(dbFor(users.member), 'users', users.member.email), { displayName: 'Still works' }));
    await assertSucceeds(setDoc(doc(dbFor(users.member), 'users', users.member.email), { timeZone: 'America/Chicago' }, { merge: true }));
  });

  test('the owner may remove them but nobody may change them', async () => {
    await seedLegacyDemographics();
    const ref = doc(dbFor(users.member), 'users', users.member.email);
    await assertFails(updateDoc(ref, { birthday: '3/3' }));
    await assertFails(updateDoc(ref, { gender: 'male' }));
    await assertSucceeds(updateDoc(ref, { birthday: deleteField(), gender: deleteField() }));
  });

  test('new writes cannot add birthday or gender', async () => {
    const ref = doc(dbFor(users.member), 'users', users.member.email);
    await assertFails(updateDoc(ref, { birthday: '2/2' }));
    await assertFails(updateDoc(ref, { gender: 'female' }));
    await assertFails(setDoc(ref, { displayName: 'x', gender: 'female' }, { merge: true }));
    const newcomer = { uid: 'demo-newcomer', email: 'demo.newcomer@example.test' };
    await assertFails(setDoc(doc(dbFor(newcomer), 'users', newcomer.email), {
      email: newcomer.email, householdId: null, role: 'member', birthday: '1/1',
    }));
    await assertFails(setDoc(doc(dbFor(newcomer), 'users', newcomer.email), {
      email: newcomer.email, householdId: null, role: 'member', gender: 'female',
    }));
  });
});

describe('member contact documents', () => {
  const contactDoc = (reader: Identity, subject: Identity, id = 'contact', household = householdA) =>
    doc(dbFor(reader), 'households', household, 'members', subject.uid, 'private', id);

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      for (const user of [users.member, users.pending, users.guest]) {
        await setDoc(doc(db, 'households', householdA, 'members', user.uid, 'private', 'contact'), {
          email: user.email, updatedAt: '2026-08-01T12:00:00.000Z',
        });
      }
      await setDoc(doc(db, 'households', householdA, 'members', users.member.uid, 'private', 'other'), { email: users.member.email });
    });
  });

  test('the person reads their own, including while pending', async () => {
    await assertSucceeds(getDoc(contactDoc(users.member, users.member)));
    await assertSucceeds(getDoc(contactDoc(users.pending, users.pending)));
  });

  test('owners, admins and members granted household.manageMembers read anyone’s', async () => {
    await assertSucceeds(getDoc(contactDoc(users.owner, users.member)));
    await assertSucceeds(getDoc(contactDoc(users.admin, users.pending)));
    await environment.withSecurityRulesDisabled(context =>
      updateDoc(doc(context.firestore(), 'households', householdA, 'members', users.child.uid), {
        role: 'member', permissions: { 'household.manageMembers': true },
      }));
    await assertSucceeds(getDoc(contactDoc(users.child, users.guest)));
  });

  test('housemates without household.manageMembers, pending people and outsiders cannot', async () => {
    for (const reader of [users.guest, users.child, users.denied, users.pending, users.legacy, users.ownerB, users.stranger]) {
      await assertFails(getDoc(contactDoc(reader, users.member)));
    }
    await environment.withSecurityRulesDisabled(context =>
      updateDoc(doc(context.firestore(), 'households', householdA, 'members', users.admin.uid), {
        permissions: { 'household.manageMembers': false },
      }));
    await assertFails(getDoc(contactDoc(users.admin, users.member)));
    await assertFails(getDoc(contactDoc(users.owner, users.member, 'contact', householdB)));
  });

  test('nobody lists them, reads other private documents, or writes them from a client', async () => {
    await assertFails(getDocs(collection(dbFor(users.owner), 'households', householdA, 'members', users.member.uid, 'private')));
    await assertFails(getDoc(contactDoc(users.member, users.member, 'other')));
    await assertFails(getDoc(contactDoc(users.owner, users.member, 'other')));
    for (const writer of [users.member, users.owner, users.admin]) {
      await assertFails(setDoc(contactDoc(writer, users.member), { email: 'spoof@example.test', updatedAt: 'now' }));
      await assertFails(updateDoc(contactDoc(writer, users.member), { email: 'spoof@example.test' }));
      await assertFails(deleteDoc(contactDoc(writer, users.member)));
    }
    await assertFails(setDoc(contactDoc(users.lonerA, users.lonerA), { email: users.lonerA.email, updatedAt: 'now' }));
  });
});

describe('push tokens', () => {
  const pushDoc = (reader: Identity, owner: Identity = reader, id = 'push') =>
    doc(dbFor(reader), 'users', owner.email, 'private', id);

  test('the owner saves, reads and clears their own push tokens', async () => {
    await assertSucceeds(setDoc(pushDoc(users.member), { fcmTokens: ['token-1'], updatedAt: serverTimestamp() }, { merge: true }));
    await assertSucceeds(getDoc(pushDoc(users.member)));
    await assertSucceeds(updateDoc(pushDoc(users.member), { fcmTokens: ['token-1', 'token-2'] }));
    await assertSucceeds(deleteDoc(pushDoc(users.member)));
  });

  test('housemates, managers and outsiders can neither read nor write them', async () => {
    await assertSucceeds(setDoc(pushDoc(users.member), { fcmTokens: ['token-1'] }));
    for (const user of [users.owner, users.admin, users.child, users.guest, users.pending, users.ownerB, users.stranger]) {
      await assertFails(getDoc(pushDoc(user, users.member)));
      await assertFails(setDoc(pushDoc(user, users.member), { fcmTokens: ['hijack'] }));
      await assertFails(deleteDoc(pushDoc(user, users.member)));
    }
    await assertFails(getDocs(collection(dbFor(users.owner), 'users', users.member.email, 'private')));
  });

  test('only the push document exists and it holds only bounded tokens', async () => {
    await assertFails(setDoc(pushDoc(users.member, users.member, 'other'), { fcmTokens: [] }));
    await assertFails(setDoc(pushDoc(users.member), { fcmTokens: ['a'], extra: true }));
    await assertFails(setDoc(pushDoc(users.member), { fcmTokens: 'not-a-list' }));
    await assertFails(setDoc(pushDoc(users.member), { fcmTokens: Array.from({ length: 21 }, (_, i) => `t${i}`) }));
    await assertFails(setDoc(pushDoc(users.member), { fcmTokens: ['a'], updatedAt: Timestamp.fromDate(new Date('2020-01-01')) }));
  });

  test('a full list can be replaced by a trimmed one that adds a new device', async () => {
    const full = Array.from({ length: 20 }, (_, i) => `t${i}`);
    await assertSucceeds(setDoc(pushDoc(users.member), { fcmTokens: full, updatedAt: serverTimestamp() }));
    await assertSucceeds(setDoc(pushDoc(users.member), { fcmTokens: [...full.slice(1), 'new'], updatedAt: serverTimestamp() }));
    await assertFails(setDoc(pushDoc(users.member), { fcmTokens: [...full, 'new'], updatedAt: serverTimestamp() }));
  });

  test('legacy profile tokens may only shrink or be removed', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), 'users', users.member.email), { fcmTokens: ['old-1', 'old-2'] });
    });
    const profile = doc(dbFor(users.member), 'users', users.member.email);
    await assertFails(updateDoc(profile, { fcmTokens: ['old-1', 'old-2', 'new'] }));
    await assertFails(updateDoc(profile, { fcmTokens: ['other'] }));
    await assertSucceeds(updateDoc(profile, { fcmTokens: ['old-1'] }));
    await assertSucceeds(updateDoc(profile, { fcmTokens: deleteField() }));
    await assertFails(updateDoc(profile, { fcmTokens: ['new'] }));
    // Moving tokens into the private document and dropping the field is one batch.
    await environment.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), 'users', users.member.email), { fcmTokens: ['old-1'] });
    });
    const db = dbFor(users.member);
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', users.member.email, 'private', 'push'), { fcmTokens: ['old-1', 'new'], updatedAt: serverTimestamp() }, { merge: true });
    batch.update(doc(db, 'users', users.member.email), { fcmTokens: deleteField() });
    await assertSucceeds(batch.commit());
  });

  test('new profiles cannot carry push tokens', async () => {
    const newcomer = { uid: 'push-newcomer', email: 'push.newcomer@example.test' };
    await assertFails(setDoc(doc(dbFor(newcomer), 'users', newcomer.email), {
      email: newcomer.email, householdId: null, role: 'member', fcmTokens: ['t'],
    }));
  });
});

describe('notifications', () => {
  test('even a well-formed notice from an approved member is refused: the server creates them (HH-06)', async () => {
    await assertFails(addDoc(collection(dbFor(users.member), 'households', householdA, 'notifications'), notification({
      targetUserUid: users.owner.uid,
      sourceType: 'chore-assignment',
      sourceId: 'task',
    })));
  });

  test('external and protocol-relative links are rejected', async () => {
    const db = dbFor(users.member);
    for (const deepLink of ['https://evil.example', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '/\t/evil.example', '/\n/evil.example', '/chores\u0000']) {
      await assertFails(addDoc(collection(db, 'households', householdA, 'notifications'), notification({ deepLink })));
    }
  });

  test('targets outside the household are rejected', async () => {
    const db = dbFor(users.member);
    await assertFails(addDoc(collection(db, 'households', householdA, 'notifications'), notification({
      targetUserEmail: users.ownerB.email,
    })));
    await assertFails(addDoc(collection(db, 'households', householdA, 'notifications'), notification({
      targetUserUid: users.ownerB.uid,
    })));
  });

  test('unknown fields, wrong households and pending or outside senders are rejected', async () => {
    await assertFails(addDoc(collection(dbFor(users.member), 'households', householdA, 'notifications'), notification({ pushTo: 'all' })));
    await assertFails(addDoc(collection(dbFor(users.member), 'households', householdA, 'notifications'), notification({ householdId: householdB })));
    await assertFails(addDoc(collection(dbFor(users.pending), 'households', householdA, 'notifications'), notification()));
    await assertFails(addDoc(collection(dbFor(users.legacy), 'households', householdA, 'notifications'), notification()));
    await assertFails(addDoc(collection(dbFor(users.ownerB), 'households', householdA, 'notifications'), notification()));
  });

  test('restricted members can list with the bell category filter', async () => {
    // The bell, center and dashboard tile filter categories in the query for
    // members who cannot see every module, next to the audience filter every
    // list query carries (see notification-query.ts).
    const bellQuery = query(
      collection(dbFor(users.child), 'households', householdA, 'notifications'),
      where('audience', 'array-contains-any', [users.child.uid, '*']),
      where('category', 'in', ['chores', 'pets', 'system', 'general']),
      where('createdAt', '>=', Timestamp.fromDate(new Date(Date.now() - 7 * 86400000))),
      orderBy('createdAt', 'desc'),
      limit(30),
    );
    await assertSucceeds(getDocs(bellQuery));
    await assertFails(getDocs(query(
      collection(dbFor(users.pending), 'households', householdA, 'notifications'),
      where('audience', 'array-contains-any', [users.pending.uid, '*']),
      where('category', 'in', ['system', 'general']),
    )));
  });

  test('members dismiss only their own state', async () => {
    const db = dbFor(users.member);
    await assertSucceeds(updateDoc(doc(db, 'households', householdA, 'notifications', 'existing'), {
      readBy: { [users.member.uid]: { at: now(), uid: users.member.uid } },
    }));
    await assertFails(updateDoc(doc(db, 'households', householdA, 'notifications', 'existing'), {
      readBy: { [users.owner.uid]: { at: now(), uid: users.owner.uid } },
    }));
    await assertFails(updateDoc(doc(db, 'households', householdA, 'notifications', 'existing'), { message: 'changed' }));
  });

  test('audience is required on create and must match the targeting', async () => {
    const col = collection(dbFor(users.member), 'households', householdA, 'notifications');
    const targeted = (overrides: Record<string, unknown> = {}) => notification({
      targetUserUid: users.owner.uid, sourceType: 'chore-assignment', sourceId: 'task', ...overrides,
    });
    // Since HH-06 no client creates a notice, well formed or not; these stay refused.
    await assertFails(addDoc(col, targeted({ audience: [users.owner.uid] })));
    await assertFails(addDoc(col, notification({ targetUserUid: users.owner.uid, sourceType: 'chore-assignment', audience: [users.owner.uid] })));
    await assertFails(addDoc(col, notification({ audience: ['*'] })));
    // Missing: clients cached from before the field existed are refused.
    await assertFails(addDoc(col, targeted({ audience: undefined })));
    await assertFails(addDoc(col, notification({ audience: undefined })));
    // Wrong on a targeted document.
    await assertFails(addDoc(col, targeted({ audience: ['*'] })));
    await assertFails(addDoc(col, targeted({ audience: [users.member.uid] })));
    await assertFails(addDoc(col, targeted({ audience: [users.owner.uid, users.member.uid] })));
    await assertFails(addDoc(col, targeted({ audience: [users.owner.uid, '*'] })));
    await assertFails(addDoc(col, targeted({ audience: [] })));
    await assertFails(addDoc(col, targeted({ audience: users.owner.uid })));
    await assertFails(addDoc(col, targeted({ audience: { 0: users.owner.uid } })));
    await assertFails(addDoc(col, targeted({ audience: [users.owner.email] })));
    // Wrong on a household-wide document.
    await assertFails(addDoc(col, notification({ audience: [users.member.uid] })));
    await assertFails(addDoc(col, notification({ audience: ['*', users.member.uid] })));
    await assertFails(addDoc(col, notification({ audience: [] })));
    await assertFails(addDoc(col, notification({ audience: '*' })));
    await assertFails(addDoc(col, notification({ audience: [1] })));
    await assertFails(addDoc(col, notification({ audience: null })));
    // An email target is not accepted, with or without an audience.
    for (const audience of [[], ['*'], [users.owner.uid]]) {
      await assertFails(addDoc(col, notification({ targetUserEmail: users.owner.email, audience })));
    }
    // '*' is not a member uid.
    await assertFails(addDoc(col, notification({ targetUserUid: '*', audience: ['*'] })));
  });

  test('clients cannot change, add or remove audience on update', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'notifications', 'with-audience'),
        notification({ category: 'maintenance', audience: ['*'] }));
      await setDoc(doc(context.firestore(), 'households', householdA, 'notifications', 'legacy-maintenance'),
        notification({ category: 'maintenance', audience: undefined }));
    });
    const state = { at: now(), uid: users.member.uid };
    const resolved = { resolvedAt: now(), resolvedBy: state };
    for (const user of [users.member, users.owner]) {
      const withAudience = doc(dbFor(user), 'households', householdA, 'notifications', 'with-audience');
      const legacy = doc(dbFor(user), 'households', householdA, 'notifications', 'legacy-maintenance');
      await assertFails(updateDoc(withAudience, { audience: [user.uid] }));
      await assertFails(updateDoc(withAudience, { audience: ['*', user.uid] }));
      await assertFails(updateDoc(withAudience, { audience: deleteField() }));
      await assertFails(updateDoc(legacy, { audience: ['*'] }));
      await assertFails(updateDoc(legacy, { audience: [user.uid] }));
    }
    // Not alongside the two updates clients may make.
    const db = dbFor(users.member);
    await assertFails(updateDoc(doc(db, 'households', householdA, 'notifications', 'with-audience'), {
      [`dismissedBy.${users.member.uid}`]: state, audience: [users.member.uid],
    }));
    await assertFails(updateDoc(doc(db, 'households', householdA, 'notifications', 'with-audience'), {
      ...resolved, audience: [users.member.uid],
    }));
    await assertFails(updateDoc(doc(db, 'households', householdA, 'notifications', 'legacy-maintenance'), {
      ...resolved, audience: ['*'],
    }));
    // Those updates still work and leave audience as it was.
    await assertSucceeds(updateDoc(doc(db, 'households', householdA, 'notifications', 'with-audience'), {
      [`dismissedBy.${users.member.uid}`]: state,
    }));
    await assertSucceeds(updateDoc(doc(db, 'households', householdA, 'notifications', 'with-audience'), resolved));
  });
});

// Notification get and list need `resource.data.audience` to name the caller
// or everyone ('*'), on top of `notifications.view`. These cases also record
// which query shapes the rules engine accepts under that rule.
describe('notification reads and updates are limited by audience', () => {
  const as = (user: Identity) => collection(dbFor(user), 'households', householdA, 'notifications');
  const since = () => where('createdAt', '>=', Timestamp.fromDate(new Date(Date.now() - 7 * 86400000)));
  const ids = (snapshot: { docs: Array<{ id: string }> }) => snapshot.docs.map(d => d.id).sort();
  const childCategories = ['chores', 'pets', 'system', 'general'];
  const audienceOf = (user: Identity) => where('audience', 'array-contains-any', [user.uid, '*']);

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await deleteDoc(doc(db, 'households', householdA, 'notifications', 'existing'));
      const put = (id: string, minutesAgo: number, overrides: Record<string, unknown>) =>
        setDoc(doc(db, 'households', householdA, 'notifications', id), notification({ createdAt: inMinutes(-minutesAgo), ...overrides }));
      await put('everyone-chores', 1, { audience: ['*'] });
      await put('everyone-shopping', 2, { category: 'shopping', audience: ['*'] });
      await put('for-member', 3, { targetUserUid: users.member.uid, audience: [users.member.uid] });
      await put('for-child', 4, { targetUserUid: users.child.uid, audience: [users.child.uid] });
      await put('for-child-shopping', 5, { category: 'shopping', targetUserUid: users.child.uid, audience: [users.child.uid] });
      await put('for-owner', 6, { category: 'system', targetUserUid: users.owner.uid, audience: [users.owner.uid] });
      await put('legacy-no-audience', 7, { audience: undefined });
      await put('unresolvable', 8, { targetUserEmail: 'gone@example.test', audience: [] });
      await put('maintenance-for-member', 9, { category: 'maintenance', targetUserUid: users.member.uid, audience: [users.member.uid] });
    });
  });

  test('array-contains-any [uid, "*"] with the createdAt window and limit returns only the caller\'s documents', async () => {
    const snapshot = await assertSucceeds(getDocs(query(
      as(users.member), audienceOf(users.member), since(), orderBy('createdAt', 'desc'), limit(30))));
    assert.deepEqual(ids(snapshot), ['everyone-chores', 'everyone-shopping', 'for-member', 'maintenance-for-member']);
  });

  test('the same combined with the category "in" filter, and one array-contains query per value', async () => {
    // `array-contains-any` and `in` are accepted together in one query, by the
    // SDK and by the rules engine (2 audience values x up to 6 categories stays
    // under Firestore's limit of 30 disjunctions). The emulator does not
    // enforce composite indexes, so the index this needs is only checked
    // against live Firestore.
    const combined = await assertSucceeds(getDocs(query(
      as(users.child), audienceOf(users.child),
      where('category', 'in', childCategories), since(), orderBy('createdAt', 'desc'), limit(30))));
    assert.deepEqual(ids(combined), ['everyone-chores', 'for-child']);
    const perValue = async (value: string) => ids(await assertSucceeds(getDocs(query(
      as(users.child), where('audience', 'array-contains', value),
      where('category', 'in', childCategories), since(), orderBy('createdAt', 'desc'), limit(30)))));
    assert.deepEqual(await perValue(users.child.uid), ['for-child']);
    assert.deepEqual(await perValue('*'), ['everyone-chores']);
  });

  test('lists that do not name the caller\'s audience are refused', async () => {
    await assertFails(getDocs(as(users.member)));
    await assertFails(getDocs(query(as(users.member), since(), orderBy('createdAt', 'desc'), limit(30))));
    await assertFails(getDocs(query(as(users.member), where('category', 'in', childCategories), since(), orderBy('createdAt', 'desc'))));
    // Owners and admins are no exception.
    await assertFails(getDocs(query(as(users.owner), since(), orderBy('createdAt', 'desc'), limit(30))));
    await assertFails(getDocs(as(users.admin)));
    // Someone else's uid, alone or next to '*'.
    await assertFails(getDocs(query(as(users.member), where('audience', 'array-contains', users.child.uid))));
    await assertFails(getDocs(query(as(users.member), where('audience', 'array-contains-any', [users.child.uid, '*']))));
    await assertFails(getDocs(query(as(users.member), where('audience', 'array-contains-any', [users.member.uid, users.child.uid, '*']))));
    // The audience filter does not replace membership or the view permission.
    await assertFails(getDocs(query(as(users.pending), audienceOf(users.pending))));
    await assertFails(getDocs(query(as(users.ownerB), audienceOf(users.ownerB))));
    await assertFails(getDocs(query(as(users.stranger), audienceOf(users.stranger))));
  });

  test('the Maintenance Center resolver shapes (sourceType ==/in, sourceId in) are accepted', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      const put = (id: string, overrides: Record<string, unknown>) =>
        setDoc(doc(db, 'households', householdA, 'notifications', id), notification({ category: 'maintenance', ...overrides }));
      await put('asset-schedule', { sourceType: 'maintenance_asset_schedule', sourceId: 'asset-1:filter', audience: ['*'] });
      await put('asset-legacy', { sourceType: 'maintenance_asset_schedule', sourceId: 'asset-1-0:overdue', audience: ['*'] });
      await put('asset-warranty', { sourceType: 'maintenance_asset_warranty', sourceId: 'asset-1', audience: ['*'] });
      await put('asset-other', { sourceType: 'maintenance_asset_schedule', sourceId: 'asset-2:filter', audience: ['*'] });
      await put('asset-no-audience', { sourceType: 'maintenance_asset_schedule', sourceId: 'asset-1:filter', audience: undefined });
    });
    // The query shape of older pages' resolveMaintenanceNotifications (one sourceType, the schedule id plus
    // legacy ids); completion and snooze now resolve on the server, record deletion still queries this way.
    const resolver = await assertSucceeds(getDocs(query(
      as(users.member), audienceOf(users.member),
      where('sourceType', '==', 'maintenance_asset_schedule'),
      where('sourceId', 'in', ['asset-1:filter', 'asset-1-0:due_soon', 'asset-1-0:due_today', 'asset-1-0:overdue']))));
    assert.deepEqual(ids(resolver), ['asset-legacy', 'asset-schedule']);
    // deleteRegistryRecord: the record's source types; the id prefix is matched by the client.
    const registry = await assertSucceeds(getDocs(query(
      as(users.member), audienceOf(users.member),
      where('sourceType', 'in', ['maintenance_asset_schedule', 'maintenance_asset_warranty']))));
    assert.deepEqual(ids(registry), ['asset-legacy', 'asset-other', 'asset-schedule', 'asset-warranty']);
    // Without the audience filter the same lookup is refused.
    await assertFails(getDocs(query(as(users.member), where('sourceType', '==', 'maintenance_asset_schedule'))));
  });

  test('a single document is readable only by its audience', async () => {
    const at = (user: Identity, id: string) => doc(as(user), id);
    await assertSucceeds(getDoc(at(users.member, 'for-member')));
    await assertSucceeds(getDoc(at(users.member, 'everyone-chores')));
    await assertSucceeds(getDoc(at(users.child, 'for-child')));
    // Someone else's targeted document, whatever the reader's role.
    await assertFails(getDoc(at(users.member, 'for-child')));
    await assertFails(getDoc(at(users.owner, 'for-member')));
    await assertFails(getDoc(at(users.admin, 'for-owner')));
    // An empty audience names nobody; a document without the field is unreadable.
    await assertFails(getDoc(at(users.member, 'unresolvable')));
    await assertFails(getDoc(at(users.member, 'legacy-no-audience')));
    await assertFails(getDoc(at(users.owner, 'legacy-no-audience')));
    // A household-wide document still needs membership and the view permission.
    await assertFails(getDoc(at(users.pending, 'everyone-chores')));
    await assertFails(getDoc(at(users.ownerB, 'everyone-chores')));
  });

  test('server code (rules bypassed) still reads every document', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const found = ids(await getDocs(collection(context.firestore(), 'households', householdA, 'notifications')));
      assert.ok(found.includes('legacy-no-audience'));
      assert.ok(found.includes('for-child'));
    });
  });

  test('only members in the audience mark read, dismiss or resolve', async () => {
    const at = (user: Identity, id: string) => doc(as(user), id);
    const mark = (user: Identity) => ({ at: now(), uid: user.uid });
    // In the audience: read, dismiss and undo the dismissal.
    await assertSucceeds(updateDoc(at(users.child, 'for-child'), { [`readBy.${users.child.uid}`]: mark(users.child) }));
    await assertSucceeds(updateDoc(at(users.child, 'for-child'), { [`dismissedBy.${users.child.uid}`]: mark(users.child) }));
    await assertSucceeds(updateDoc(at(users.child, 'for-child'), { [`dismissedBy.${users.child.uid}`]: deleteField() }));
    await assertSucceeds(updateDoc(at(users.member, 'everyone-chores'), { [`readBy.${users.member.uid}`]: mark(users.member) }));
    // Outside the audience: even their own state on someone else's document is refused.
    await assertFails(updateDoc(at(users.member, 'for-child'), { [`readBy.${users.member.uid}`]: mark(users.member) }));
    await assertFails(updateDoc(at(users.member, 'for-child'), { [`dismissedBy.${users.member.uid}`]: mark(users.member) }));
    await assertFails(updateDoc(at(users.owner, 'for-member'), { [`readBy.${users.owner.uid}`]: mark(users.owner) }));
    await assertFails(updateDoc(at(users.admin, 'for-owner'), { [`dismissedBy.${users.admin.uid}`]: mark(users.admin) }));
    // No audience, or an empty one: nobody.
    await assertFails(updateDoc(at(users.member, 'legacy-no-audience'), { [`readBy.${users.member.uid}`]: mark(users.member) }));
    await assertFails(updateDoc(at(users.member, 'unresolvable'), { [`dismissedBy.${users.member.uid}`]: mark(users.member) }));
    // Resolving a maintenance reminder follows the same audience.
    const resolved = (user: Identity) => ({ resolvedAt: now(), resolvedBy: mark(user) });
    await assertFails(updateDoc(at(users.owner, 'maintenance-for-member'), resolved(users.owner)));
    await assertSucceeds(updateDoc(at(users.member, 'maintenance-for-member'), resolved(users.member)));
  });
});

describe('audit log', () => {
  const col = (user: Identity) => collection(dbFor(user), 'households', householdA, 'auditLogs');
  const entry = (user: Identity, action: string) => ({
    actorUid: user.uid, actorEmail: user.email, action, createdAt: '2026-08-01T12:00:00.000Z',
  });

  beforeEach(async () => {
    // Entries are written by the server actions (Admin SDK).
    await environment.withSecurityRulesDisabled(context =>
      setDoc(doc(context.firestore(), 'households', householdA, 'auditLogs', 'created'), entry(users.owner, 'household.created')));
  });

  test('nobody writes, edits or deletes audit entries from the client', async () => {
    for (const user of [users.owner, users.admin, users.member, users.child, users.guest, users.pending]) {
      await assertFails(addDoc(col(user), entry(user, 'invite.generated')));
      await assertFails(updateDoc(doc(col(user), 'created'), { action: 'member.removed' }));
      await assertFails(deleteDoc(doc(col(user), 'created')));
    }
  });

  test('holders of household.manageMembers read the log; everyone else cannot', async () => {
    await assertSucceeds(getDocs(col(users.owner)));
    await assertSucceeds(getDocs(col(users.admin)));
    await assertSucceeds(getDoc(doc(col(users.admin), 'created')));
    for (const user of [users.member, users.child, users.guest, users.denied, users.pending, users.legacy, users.ownerB, users.stranger]) {
      await assertFails(getDocs(col(user)));
    }
    // An override counts both ways.
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await updateDoc(doc(db, 'households', householdA, 'members', users.member.uid), { permissions: { 'household.manageMembers': true } });
      await updateDoc(doc(db, 'households', householdA, 'members', users.admin.uid), { permissions: { 'household.manageMembers': false } });
    });
    await assertSucceeds(getDocs(col(users.member)));
    await assertFails(getDocs(col(users.admin)));
  });
});

describe('household.view gates the Household Manager reads (HO-2a)', () => {
  const managerAll = { 'household.manageInvites': true, 'household.manageMembers': true };
  const setPermissions = (user: Identity, permissions: Record<string, boolean>, extra: Record<string, unknown> = {}) =>
    environment.withSecurityRulesDisabled(context =>
      updateDoc(doc(context.firestore(), 'households', householdA, 'members', user.uid), { permissions, ...extra }));
  const codes = (user: Identity, household = householdA) =>
    getDocs(query(collection(dbFor(user), 'inviteCodes'), where('householdId', '==', household)));
  const code = (user: Identity) => getDoc(doc(dbFor(user), 'inviteCodes', 'AAAA-BBBB-CC'));
  const auditList = (user: Identity, household = householdA) =>
    getDocs(collection(dbFor(user), 'households', household, 'auditLogs'));
  const auditEntry = (user: Identity) => getDoc(doc(dbFor(user), 'households', householdA, 'auditLogs', 'created'));
  const contact = (reader: Identity, subject: Identity, household = householdA) =>
    getDoc(doc(dbFor(reader), 'households', household, 'members', subject.uid, 'private', 'contact'));

  // Someone else's contact document (your own is always readable).
  const otherThan = (user: Identity) => (user.uid === users.guest.uid ? users.member : users.guest);
  const managerReadsSucceed = async (user: Identity) => {
    await assertSucceeds(codes(user));
    await assertSucceeds(code(user));
    await assertSucceeds(auditList(user));
    await assertSucceeds(auditEntry(user));
    await assertSucceeds(contact(user, otherThan(user)));
  };
  const managerReadsFail = async (user: Identity) => {
    await assertFails(codes(user));
    await assertFails(code(user));
    await assertFails(auditList(user));
    await assertFails(auditEntry(user));
    await assertFails(contact(user, otherThan(user)));
  };
  // What every approved member keeps whatever household.view says: the household
  // document, the member list (names for attribution and pickers), their own record
  // and contact document.
  const sharedReadsSucceed = async (user: Identity) => {
    const db = dbFor(user);
    await assertSucceeds(getDoc(doc(db, 'households', householdA)));
    await assertSucceeds(getDocs(query(collection(db, 'households', householdA, 'members'), where('role', 'in', ['owner', 'admin', 'member', 'child', 'guest']))));
    await assertSucceeds(getDoc(doc(db, 'households', householdA, 'members', user.uid)));
    await assertSucceeds(contact(user, user));
  };

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'households', householdA, 'auditLogs', 'created'), {
        actorUid: users.owner.uid, action: 'household.created', createdAt: '2026-08-01T12:00:00.000Z',
      });
      for (const user of [users.owner, users.admin, users.member, users.child, users.guest, users.pending]) {
        await setDoc(doc(db, 'households', householdA, 'members', user.uid, 'private', 'contact'), {
          email: user.email, updatedAt: '2026-08-01T12:00:00.000Z',
        });
      }
    });
  });

  test('owners and admins (household.view by role) read invites, the log and contacts', async () => {
    await managerReadsSucceed(users.owner);
    await managerReadsSucceed(users.admin);
  });

  test('the owner keeps them even with household.view unticked (owners hold everything)', async () => {
    await setPermissions(users.owner, { 'household.view': false });
    await managerReadsSucceed(users.owner);
  });

  test('an admin with household.view unticked reads none of them but keeps the shared reads', async () => {
    await setPermissions(users.admin, { 'household.view': false });
    await managerReadsFail(users.admin);
    await sharedReadsSucceed(users.admin);
  });

  test('a member granted the manager permissions reads them only while household.view holds', async () => {
    await setPermissions(users.member, managerAll);
    await managerReadsSucceed(users.member);
    await setPermissions(users.member, { ...managerAll, 'household.view': false });
    await managerReadsFail(users.member);
    await sharedReadsSucceed(users.member);
  });

  test('household.view alone (member, child and guest defaults) grants none of them', async () => {
    for (const user of [users.member, users.child, users.guest]) {
      await managerReadsFail(user);
    }
  });

  test('member, child and guest defaults keep the shared reads', async () => {
    for (const user of [users.member, users.child, users.guest]) {
      await sharedReadsSucceed(user);
    }
  });

  test('a child granted the manager permissions reads them only while household.view holds', async () => {
    await setPermissions(users.child, { ...managerAll, 'household.view': false });
    await managerReadsFail(users.child);
    await setPermissions(users.child, { ...managerAll, 'household.view': true });
    await assertSucceeds(codes(users.child));
    await assertSucceeds(code(users.child));
  });

  test('a child granted the manager permissions with household.view reads the log and contacts', async () => {
    await setPermissions(users.child, { ...managerAll, 'household.view': true });
    await assertSucceeds(auditList(users.child));
    await assertSucceeds(auditEntry(users.child));
    await assertSucceeds(contact(users.child, users.guest));
  });

  test('pending people, legacy identities and other households read none of them', async () => {
    // A pending record's overrides grant nothing.
    await setPermissions(users.pending, { ...managerAll, 'household.view': true });
    for (const user of [users.pending, users.legacy, users.ownerB, users.stranger]) {
      await managerReadsFail(user);
    }
    // The pending person still reads their own record and contact document.
    await assertSucceeds(getDoc(doc(dbFor(users.pending), 'households', householdA, 'members', users.pending.uid)));
    await assertSucceeds(contact(users.pending, users.pending));
    // Household B's owner reads nothing of A, and A's owner nothing of B.
    await assertFails(codes(users.owner, householdB));
    await assertFails(auditList(users.owner, householdB));
    await assertFails(contact(users.owner, users.ownerB, householdB));
  });
});

describe('AI usage counters', () => {
  test('no client can read, create or reset AI quota counters', async () => {
    for (const user of [users.owner, users.admin, users.member]) {
      const ref = doc(dbFor(user), 'aiUsage', `user_${user.uid}_2026-08-01`);
      await assertFails(getDoc(ref));
      await assertFails(setDoc(ref, { count: 0 }));
    }
    await assertFails(getDocs(collection(dbFor(users.owner), 'aiUsage')));
  });
});

describe('Durable rate budgets (audit 3 HH-09)', () => {
  test('no client can read, create, reset or delete a rate budget', async () => {
    for (const user of [users.owner, users.admin, users.member]) {
      const ref = doc(dbFor(user), 'rateBudgets', `ha-control:interactive:household:${householdA}`);
      await assertFails(getDoc(ref));
      await assertFails(setDoc(ref, { hits: [] }));
      await assertFails(deleteDoc(ref));
    }
    await assertFails(getDocs(collection(dbFor(users.owner), 'rateBudgets')));
  });

  test('no client can read or change a scheduled job\'s progress (AU3-10)', async () => {
    for (const user of [users.owner, users.admin, users.member]) {
      const ref = doc(dbFor(user), 'serverJobs', 'ha-alert-sweep');
      await assertFails(getDoc(ref));
      await assertFails(setDoc(ref, { lastStarted: householdA }));
      await assertFails(deleteDoc(ref));
    }
    await assertFails(getDocs(collection(dbFor(users.owner), 'serverJobs')));
  });
});

describe('Home Assistant credentials', () => {
  // Only the server (Admin SDK, after authorizing the caller) touches these.
  const everyone = [
    users.owner, users.admin, users.member, users.child, users.guest, users.denied, users.pending,
    users.legacy, users.ownerB, users.stranger,
  ];
  const credentials = (user: Identity, id = 'credentials') =>
    doc(dbFor(user), 'households', householdA, 'home-automation', id);

  test('no client can read the stored token, owners included', async () => {
    for (const user of everyone) {
      await assertFails(getDoc(credentials(user)));
      await assertFails(getDocs(collection(dbFor(user), 'households', householdA, 'home-automation')));
    }
    await assertFails(getDoc(doc(environment.unauthenticatedContext().firestore(), 'households', householdA, 'home-automation', 'credentials')));
  });

  test('no client can save, change or clear credentials, owners included', async () => {
    const data = { url: 'https://ha.example.test', accessToken: 'new-token' };
    for (const user of everyone) {
      await assertFails(setDoc(credentials(user), data));
      await assertFails(updateDoc(credentials(user), { accessToken: 'swapped' }));
      await assertFails(deleteDoc(credentials(user)));
      await assertFails(setDoc(credentials(user, 'other'), data));
    }
  });
});

describe('chore completion stamps and chore settings', () => {
  const chore = (user: Identity, id = 'task') => doc(dbFor(user), 'households', householdA, 'chores', id);

  test('a completion stamp must be the server time', async () => {
    // A client-chosen (backdated) stamp is denied, for completers and editors alike.
    await assertFails(updateDoc(chore(users.child), {
      isCompleted: true,
      completedAt: '2026-07-01T12:00:00.000Z',
      completedAtServer: Timestamp.fromDate(new Date('2026-07-01T12:00:00.000Z')),
    }));
    await assertFails(updateDoc(chore(users.owner), {
      isCompleted: true,
      completedAtServer: Timestamp.fromDate(new Date('2026-07-01T12:00:00.000Z')),
    }));
    await assertSucceeds(updateDoc(chore(users.child), {
      isCompleted: true,
      completedAt: '2026-08-04T12:00:00.000Z',
      completedAtServer: serverTimestamp(),
      completedSubTasks: [],
    }));
  });

  test('a completed chore keeps its stamp; undo removes it', async () => {
    await assertSucceeds(updateDoc(chore(users.child), {
      isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z', completedAtServer: serverTimestamp(),
    }));
    // Rewriting the stamp of a completed chore is denied, even for editors.
    await assertFails(updateDoc(chore(users.owner), { completedAtServer: Timestamp.fromDate(new Date('2026-07-01T12:00:00.000Z')) }));
    await assertFails(updateDoc(chore(users.child), { completedAtServer: deleteField() }));
    // Editors may still change other fields of a completed chore.
    await assertSucceeds(updateDoc(chore(users.owner), { task: 'Renamed after completion' }));
    // Undo: reopen and clear the completion fields.
    await assertSucceeds(updateDoc(chore(users.child), {
      isCompleted: false, completedAt: deleteField(), completedSubTasks: deleteField(), completedAtServer: deleteField(),
    }));
  });

  test('a completion without a server stamp is denied', async () => {
    await assertFails(updateDoc(chore(users.child), { isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z' }));
    await assertFails(updateDoc(chore(users.owner), { isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z' }));
    await assertFails(setDoc(doc(dbFor(users.member), 'households', householdA, 'chores', 'unstamped-done'), {
      task: 'Unstamped', isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z',
    }));
  });

  test('a chore completed before stamps existed can still be edited and reopened', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'chores', 'legacy-done'), {
        task: 'Legacy done', isCompleted: true, completedAt: '2026-07-01T12:00:00.000Z',
      });
    });
    await assertSucceeds(updateDoc(chore(users.owner, 'legacy-done'), { task: 'Legacy done (renamed)' }));
    await assertSucceeds(updateDoc(chore(users.child, 'legacy-done'), { isCompleted: false, completedAt: deleteField() }));
  });

  test('chores cannot be created already completed with a client-chosen stamp', async () => {
    const db = dbFor(users.member);
    await assertFails(setDoc(doc(db, 'households', householdA, 'chores', 'fake-done'), {
      task: 'Fake', isCompleted: true, completedAt: '2026-07-01T12:00:00.000Z',
      completedAtServer: Timestamp.fromDate(new Date('2026-07-01T12:00:00.000Z')),
    }));
    await assertSucceeds(setDoc(doc(db, 'households', householdA, 'chores', 'open-task'), {
      task: 'Open', isCompleted: false,
    }));
  });

  test('only owners and admins change chore preferences; chore viewers read them', async () => {
    const prefs = (user: Identity, id = 'preferences') => doc(dbFor(user), 'households', householdA, 'chore-settings', id);
    await assertSucceeds(setDoc(prefs(users.owner), { leaderboardEnabled: false, updatedAt: '2026-08-01T12:00:00.000Z' }));
    await assertSucceeds(setDoc(prefs(users.admin), { leaderboardEnabled: true }));
    await assertFails(setDoc(prefs(users.member), { leaderboardEnabled: false }));
    await assertFails(setDoc(prefs(users.child), { leaderboardEnabled: false }));
    await assertFails(setDoc(prefs(users.owner), { leaderboardEnabled: 'no' }));
    await assertFails(setDoc(prefs(users.owner), { leaderboardEnabled: true, points: 9000 }));
    await assertFails(setDoc(prefs(users.owner, 'other'), { leaderboardEnabled: true }));
    await assertFails(deleteDoc(prefs(users.owner)));
    await assertSucceeds(getDoc(prefs(users.child)));
    await assertSucceeds(getDoc(prefs(users.guest)));
    await assertFails(getDoc(prefs(users.pending)));
    await assertFails(getDoc(doc(dbFor(users.ownerB), 'households', householdA, 'chore-settings', 'preferences')));
  });
});

describe('chore completion attribution and occurrence keys (H3, rules stage R1)', () => {
  const chore = (user: Identity, id = 'task') => doc(dbFor(user), 'households', householdA, 'chores', id);
  const serverWrite = (id: string, data: Record<string, unknown>) => environment.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), 'households', householdA, 'chores', id), data);
  });

  test('clients cannot write who completed a chore or the completion id', async () => {
    for (const field of ['completedByUid', 'completedByEmail', 'completedByName', 'completionId']) {
      const value = field === 'completedByUid' ? users.member.uid : field === 'completedByEmail' ? users.member.email : 'forged';
      // Not with a completion, not on its own, not by editors, not on create.
      await assertFails(updateDoc(chore(users.child), {
        isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z', completedAtServer: serverTimestamp(), [field]: value,
      }));
      await assertFails(updateDoc(chore(users.owner), { [field]: value }));
      await assertFails(setDoc(doc(dbFor(users.member), 'households', householdA, 'chores', `forged-${field}`), {
        task: 'Forged', isCompleted: false, [field]: value,
      }));
    }
  });

  test('attribution written by the server cannot be changed or removed by clients', async () => {
    await serverWrite('server-done', {
      task: 'Server done', isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z',
      completedAtServer: Timestamp.fromDate(new Date('2026-08-04T12:00:00.000Z')),
      completedByUid: users.member.uid, completedByEmail: users.member.email, completedByName: 'Member', completionId: 'c-1',
    });
    await assertFails(updateDoc(chore(users.owner, 'server-done'), { completedByEmail: users.owner.email }));
    await assertFails(updateDoc(chore(users.owner, 'server-done'), { completedByUid: deleteField() }));
    await assertFails(updateDoc(chore(users.owner, 'server-done'), { completionId: 'c-2' }));
    // Other edits of a server-completed chore keep working.
    await assertSucceeds(updateDoc(chore(users.owner, 'server-done'), { task: 'Server done (renamed)' }));
    // An older release can still reopen it with client writes (R1 is compatible) ...
    await assertSucceeds(updateDoc(chore(users.child, 'server-done'), {
      isCompleted: false, completedAt: deleteField(), completedAtServer: deleteField(),
    }));
    // ... but not complete it again while it carries someone's attribution.
    await assertFails(updateDoc(chore(users.child, 'server-done'), {
      isCompleted: true, completedAt: '2026-08-04T13:00:00.000Z', completedAtServer: serverTimestamp(),
    }));
  });

  test('client completions without attribution still work in stage R1', async () => {
    await assertSucceeds(updateDoc(chore(users.child), {
      isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z', completedAtServer: serverTimestamp(),
    }));
  });

  test('occurrenceKey is set only by the server and is immutable for clients', async () => {
    await assertFails(setDoc(doc(dbFor(users.member), 'households', householdA, 'chores', 'forged-occurrence'), {
      task: 'Forged occurrence', isCompleted: false, occurrenceKey: 'trash|general|2026-08-05',
    }));
    await serverWrite('generated', {
      task: 'Trash', isCompleted: false, templateId: 'trash', originalDueDate: '2026-08-04',
      dueDate: '2026-08-04T05:00:00.000Z', roomIds: [], occurrenceKey: 'trash|general|2026-08-04',
    });
    await assertFails(updateDoc(chore(users.owner, 'generated'), { occurrenceKey: 'trash|general|2026-08-05' }));
    await assertFails(updateDoc(chore(users.owner, 'generated'), { occurrenceKey: deleteField() }));
    await assertFails(updateDoc(chore(users.owner, 'task'), { occurrenceKey: 'trash|general|2026-08-06' }));
    // Moving the chore keeps its occurrence identity.
    await assertSucceeds(updateDoc(chore(users.owner, 'generated'), { originalDueDate: '2026-08-06', dueDate: '2026-08-06T17:00:00.000Z' }));
  });
});

describe('yearly chore stats', () => {
  const stats = (user: Identity, household = householdA) => doc(dbFor(user), 'households', household, 'stats', 'chores-2026');

  test('members who can view chores read stats; nobody else does and no client writes', async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'stats', 'chores-2026'), {
        year: 2026, completed: 3, byAssignee: { member_a_x: 3 }, names: { member_a_x: 'Member A' },
      });
    });
    await assertSucceeds(getDoc(stats(users.member)));
    await assertSucceeds(getDoc(stats(users.child)));
    await assertFails(getDoc(stats(users.pending)));
    await assertFails(getDoc(stats(users.ownerB)));
    await assertFails(getDoc(doc(environment.unauthenticatedContext().firestore(), 'households', householdA, 'stats', 'chores-2026')));
    for (const user of [users.owner, users.admin, users.member]) {
      await assertFails(setDoc(stats(user), { year: 2026, completed: 999 }));
      await assertFails(updateDoc(stats(user), { completed: 0 }));
      await assertFails(deleteDoc(stats(user)));
    }
    await assertFails(setDoc(doc(dbFor(users.owner), 'households', householdA, 'stats', 'anything-else'), { completed: 1 }));
  });

  test('PF-5: the maintained streak days are read like the stats and written by no client', async () => {
    const streakDays = (user: Identity) => doc(dbFor(user), 'households', householdA, 'stats', 'streak-days');
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'stats', 'streak-days'), {
        kind: 'streak-days', version: 1, through: '2026-08-04', household: {}, members: {}, completed: {}, lastDone: {},
      });
    });
    await assertSucceeds(getDoc(streakDays(users.member)));
    await assertSucceeds(getDoc(streakDays(users.child)));
    await assertFails(getDoc(streakDays(users.pending)));
    await assertFails(getDoc(streakDays(users.ownerB)));
    for (const user of [users.owner, users.admin, users.member]) {
      await assertFails(setDoc(streakDays(user), { kind: 'streak-days', version: 1, through: '2026-08-05' }));
      await assertFails(updateDoc(streakDays(user), { through: '2026-08-05' }));
      await assertFails(deleteDoc(streakDays(user)));
    }
  });
});

// Content shapes (QA-8). Every accepted fixture is built from a real client
// writer (file noted per fixture); the rest are the shapes that must be refused.
describe('content shapes: chores and templates', () => {
  const noAssign = { uid: 'no-assign-a', email: 'no.assign.a@example.test' };
  const chores = (user: Identity) => collection(dbFor(user), 'households', householdA, 'chores');
  const chore = (user: Identity, id: string) => doc(dbFor(user), 'households', householdA, 'chores', id);
  const template = (user: Identity, id: string) => doc(dbFor(user), 'households', householdA, 'chore-templates', id);

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      // A member whose chores.assign is switched off: may create, edit, complete.
      await setDoc(doc(db, 'households', householdA, 'members', noAssign.uid), {
        uid: noAssign.uid, email: noAssign.email, role: 'member', status: 'active', permissions: { 'chores.assign': false },
      });
      // Shape the server upkeep writes (functions/src/reminders.ts), plus a legacy field.
      await setDoc(doc(db, 'households', householdA, 'chores', 'generated'), {
        task: 'Generated', assignedToEmail: users.member.email, assignedToDisplayName: 'Member A',
        dueDate: '2026-08-01T05:00:00.000Z', isCompleted: false, notes: '', subTasks: ['One'], completedSubTasks: [],
        templateId: 'tpl', originalDueDate: '2026-08-01', roomIds: [], legacyPriority: 'high',
      });
      await setDoc(doc(db, 'households', householdA, 'chore-templates', 'existing'), {
        task: 'Existing', notes: '', roomIds: ['kitchen'], subTasks: [], legacyColor: 'red',
        assignedToEmail: users.member.email,
        recurrence: { frequency: 'daily', interval: 1, assignedToEmail: users.member.email, dailyOptions: { excludeWeekends: false } },
      });
    });
  });

  // chore-chart-client.tsx handleCreateChore / quick-add-actions.ts createOneTimeChore
  const oneTime = (assignedToEmail: string, overrides: Record<string, unknown> = {}) => ({
    task: 'Water plants', notes: '', assignedToEmail, assignedToDisplayName: 'Someone',
    dueDate: '2026-08-02T12:00:00.000Z', originalDueDate: '2026-08-02', roomIds: [], isCompleted: false,
    completedSubTasks: [], sourceType: 'temporary', ...overrides,
  });
  // chore-chart-client.tsx handleAssignChores (one-time library assignment)
  const fromLibrary = (assignedToEmail: string) => ({
    task: 'Vacuum', assignedToEmail, assignedToDisplayName: 'Someone', dueDate: '2026-08-02T12:00:00.000Z',
    isCompleted: false, notes: '', subTasks: ['Rugs'], completedSubTasks: [], templateId: 'vacuum',
    sourceType: 'template', originalDueDate: '2026-08-02', roomIds: ['kitchen'],
  });

  test('every shipped chore write shape is accepted', async () => {
    await assertSucceeds(addDoc(chores(users.member), oneTime(users.owner.email)));
    await assertSucceeds(addDoc(chores(users.member), fromLibrary(users.child.email)));
    // Old clients: no sourceType, deterministic id over an existing chore.
    const { sourceType: _unused, ...legacy } = fromLibrary(users.member.email);
    void _unused;
    await assertSucceeds(setDoc(chore(users.member, 'generated'), legacy));
    await assertSucceeds(updateDoc(chore(users.child, 'task'), { completedSubTasks: ['Wipe'] }));
    // completion.ts completionUpdate / undoCompletionUpdate
    await assertSucceeds(updateDoc(chore(users.child, 'task'), {
      isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z', completedAtServer: serverTimestamp(), completedSubTasks: [],
    }));
    await assertSucceeds(updateDoc(chore(users.child, 'task'), {
      isCompleted: false, completedAt: deleteField(), completedSubTasks: deleteField(), completedAtServer: deleteField(),
    }));
    // household-calendar.tsx moveChore; template edit propagation
    await assertSucceeds(updateDoc(chore(users.member, 'generated'), { dueDate: '2026-08-05T12:00:00.000Z', originalDueDate: '2026-08-05' }));
    await assertSucceeds(updateDoc(chore(users.member, 'generated'), { task: 'Renamed', notes: 'n', subTasks: [] }));
    // chore-chart-client.tsx handleReassign; household-management-client.tsx member removal
    await assertSucceeds(updateDoc(chore(users.member, 'generated'), { assignedToEmail: users.child.email, assignedToDisplayName: 'Child A' }));
    await assertSucceeds(updateDoc(chore(users.owner, 'generated'), { assignedToEmail: '', assignedToDisplayName: 'Unassigned' }));
  });

  test('a chore with a legacy field stays updatable on its other fields', async () => {
    await assertSucceeds(updateDoc(chore(users.member, 'generated'), { notes: 'Still editable' }));
    await assertSucceeds(updateDoc(chore(users.child, 'generated'), {
      isCompleted: true, completedAt: '2026-08-04T12:00:00.000Z', completedAtServer: serverTimestamp(),
    }));
    // ...but a client cannot add a new unknown field or rewrite the legacy one.
    await assertFails(updateDoc(chore(users.member, 'generated'), { legacyPriority: 'low' }));
  });

  test('unknown fields, wrong types and over-long strings are refused', async () => {
    await assertFails(addDoc(chores(users.member), oneTime(users.member.email, { points: 9000 })));
    await assertFails(addDoc(chores(users.member), oneTime(users.member.email, { isCompleted: 'no' })));
    await assertFails(addDoc(chores(users.member), oneTime(users.member.email, { roomIds: 'kitchen' })));
    await assertFails(addDoc(chores(users.member), oneTime(users.member.email, { task: 'x'.repeat(501) })));
    await assertFails(addDoc(chores(users.member), oneTime(users.member.email, { task: '' })));
    await assertFails(addDoc(chores(users.member), oneTime(users.member.email, { sourceType: 'server' })));
    const { task: _task, ...noTask } = oneTime(users.member.email);
    void _task;
    await assertFails(addDoc(chores(users.member), noTask));
    await assertFails(updateDoc(chore(users.member, 'task'), { notes: 'x'.repeat(5001) }));
    await assertFails(updateDoc(chore(users.child, 'task'), { completedSubTasks: 'all' }));
  });

  test('assigning a chore to someone else needs chores.assign', async () => {
    await assertFails(addDoc(chores(noAssign), oneTime(users.member.email)));
    await assertSucceeds(addDoc(chores(users.member), oneTime(users.owner.email)));
    // chores.create alone: yourself or unassigned.
    await assertSucceeds(addDoc(chores(noAssign), oneTime(noAssign.email)));
    await assertSucceeds(addDoc(chores(noAssign), oneTime('')));
    // Changing the assignee needs chores.assign, even to yourself.
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToEmail: users.child.email, assignedToDisplayName: 'Child A' }));
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToEmail: noAssign.email }));
    await assertSucceeds(updateDoc(chore(noAssign, 'generated'), { task: 'Edited without reassigning' }));
  });

  // chore-chart-client.tsx handleCreateChore (repeat) / quick-add-writes.ts repeatingChoreTemplate
  const repeating = (assignedToEmail: string, recurrence: Record<string, unknown> = { frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [1, 3] } }) => ({
    task: 'Trash night', notes: '', roomIds: [], subTasks: [], recurrence: { ...recurrence, assignedToEmail }, assignedToEmail,
  });

  test('every shipped template write shape is accepted', async () => {
    await assertSucceeds(setDoc(template(users.member, 'weekly'), repeating(users.owner.email)));
    await assertSucceeds(setDoc(template(users.member, 'biweekly'), repeating(users.member.email,
      { frequency: 'biweekly', interval: 2, weeklyOptions: { daysOfWeek: [6] }, startDate: '2026-07-20' })));
    await assertSucceeds(setDoc(template(users.member, 'monthly'), repeating(users.member.email,
      { frequency: 'monthly', interval: 1, monthlyOptions: { mode: 'nthWeekday', nthWeekday: { week: 2, dayOfWeek: 3 } } })));
    await assertSucceeds(setDoc(template(users.member, 'daily'), repeating(users.member.email,
      { frequency: 'daily', interval: 1, dailyOptions: { excludeWeekends: true } })));
    // Library chore (chore-dialogs.tsx handleSave), then edited with merge.
    await assertSucceeds(setDoc(template(users.member, 'library'), { task: 'Dust', notes: '', roomIds: ['kitchen'], subTasks: ['Shelves'] }));
    await assertSucceeds(setDoc(template(users.member, 'existing'), { task: 'Existing (renamed)', notes: 'n', roomIds: [], subTasks: [] }, { merge: true }));
    // handleAssignChores (recurring, merge), handleUpdateRecurringTask, handleDeleteRecurringTask, handleDeleteRoom
    await assertSucceeds(setDoc(template(users.member, 'existing'), {
      recurrence: { frequency: 'monthly', interval: 1, monthlyOptions: { mode: 'dayOfMonth', dayOfMonth: 15 }, assignedToEmail: users.child.email },
      assignedToEmail: users.child.email,
    }, { merge: true }));
    await assertSucceeds(updateDoc(template(users.member, 'existing'), {
      assignedToEmail: users.member.email, recurrence: { frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [2] }, assignedToEmail: users.member.email },
    }));
    await assertSucceeds(updateDoc(template(users.member, 'existing'), { roomIds: [] }));
    await assertSucceeds(updateDoc(template(users.member, 'existing'), { recurrence: null, assignedToEmail: null }));
  });

  test('template shapes are validated, including the recurrence map', async () => {
    await assertFails(setDoc(template(users.member, 'bad1'), { ...repeating(users.member.email), points: 5 }));
    await assertFails(setDoc(template(users.member, 'bad2'), { ...repeating(users.member.email), subTasks: 'one' }));
    await assertFails(setDoc(template(users.member, 'bad3'), { ...repeating(users.member.email), task: 'x'.repeat(501) }));
    await assertFails(setDoc(template(users.member, 'bad4'), repeating(users.member.email, { frequency: 'hourly', interval: 1 })));
    await assertFails(setDoc(template(users.member, 'bad5'), repeating(users.member.email, { frequency: 'daily', interval: 1, cron: '* * *' })));
    await assertFails(setDoc(template(users.member, 'bad6'), repeating(users.member.email, { frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6, 0] } })));
    await assertFails(setDoc(template(users.member, 'bad7'), { notes: 'No task' }));
    // A legacy field does not block edits of the other fields.
    await assertSucceeds(updateDoc(template(users.member, 'existing'), { notes: 'Edited' }));
  });

  test('setting a template assignee other than yourself needs chores.assign', async () => {
    await assertFails(setDoc(template(noAssign, 'other'), repeating(users.member.email)));
    await assertSucceeds(setDoc(template(noAssign, 'mine'), repeating(noAssign.email)));
    await assertSucceeds(setDoc(template(noAssign, 'lib'), { task: 'Dust', notes: '', roomIds: [], subTasks: [] }));
    // Only the recurrence assignee changed to someone else: still refused.
    await assertFails(updateDoc(template(noAssign, 'existing'), {
      recurrence: { frequency: 'daily', interval: 1, assignedToEmail: users.child.email },
    }));
    await assertFails(setDoc(template(noAssign, 'existing'), { recurrence: repeating(users.child.email).recurrence, assignedToEmail: users.child.email }, { merge: true }));
    // Keeping the current assignee or switching to yourself (EditRecurringTaskDialog) is allowed.
    await assertSucceeds(updateDoc(template(noAssign, 'existing'), {
      assignedToEmail: users.member.email, recurrence: { frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [1] }, assignedToEmail: users.member.email },
    }));
    await assertSucceeds(updateDoc(template(noAssign, 'existing'), {
      assignedToEmail: noAssign.email, recurrence: { frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [1] }, assignedToEmail: noAssign.email },
    }));
    await assertSucceeds(setDoc(template(users.member, 'assigned'), repeating(users.child.email)));
  });

  // Member privacy release A dual-writes the uid assignee next to the email.
  test('the uid assignee is accepted and guarded like the email', async () => {
    // chore-chart-client.tsx handleCreateChore (release A): email and uid together.
    await assertSucceeds(addDoc(chores(users.member), oneTime(users.owner.email, { assignedToUid: users.owner.uid })));
    await assertSucceeds(addDoc(chores(noAssign), oneTime(noAssign.email, { assignedToUid: noAssign.uid })));
    await assertSucceeds(addDoc(chores(noAssign), oneTime('', { assignedToUid: '' })));
    // Someone else's uid needs chores.assign, even with your own email beside it.
    await assertFails(addDoc(chores(noAssign), oneTime(noAssign.email, { assignedToUid: users.member.uid })));
    await assertFails(addDoc(chores(users.member), oneTime(users.member.email, { assignedToUid: 7 })));
    await assertFails(addDoc(chores(users.member), oneTime(users.member.email, { assignedToUid: 'x'.repeat(129) })));
    // Membership records carry no email to match, so filling in someone else's uid needs chores.assign.
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToUid: users.member.uid }));
    // Once a uid is set, changing it to someone else needs chores.assign.
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToUid: users.child.uid }));
    // Review finding on #115: a uid that does not belong to the email beside it is refused,
    // whether filled into an empty slot, written after clearing, or created that way.
    await assertSucceeds(updateDoc(chore(noAssign, 'generated'), { assignedToUid: '' }));
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToUid: users.child.uid }));
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToUid: noAssign.uid }));
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToUid: users.member.uid }));
    await assertFails(addDoc(chores(noAssign), oneTime('', { assignedToUid: users.member.uid })));
    await assertFails(setDoc(template(noAssign, 'uid-mismatch'), { ...repeating(noAssign.email), assignedToUid: users.child.uid }));
    await assertSucceeds(updateDoc(chore(users.member, 'generated'), { assignedToEmail: users.child.email, assignedToUid: users.child.uid, assignedToDisplayName: 'Child A' }));
    // Templates: dual-write, stop-repeating clears both, and someone else's uid needs chores.assign.
    await assertSucceeds(setDoc(template(users.member, 'uid-weekly'), { ...repeating(users.owner.email), assignedToUid: users.owner.uid }));
    await assertSucceeds(setDoc(template(noAssign, 'uid-mine'), { ...repeating(noAssign.email), assignedToUid: noAssign.uid }));
    await assertFails(setDoc(template(noAssign, 'uid-other'), { ...repeating(noAssign.email), assignedToUid: users.member.uid }));
    await assertSucceeds(updateDoc(template(users.member, 'uid-weekly'), { recurrence: null, assignedToEmail: null, assignedToUid: null }));
  });

  // Member privacy release C: writers store the uid alone and delete any email they replace.
  test('uid-only assignees are accepted for yourself, and someone else still needs chores.assign', async () => {
    const uidOnlyChore = (assignedToUid: string) => {
      const { assignedToEmail: _email, ...rest } = oneTime('', { assignedToUid });
      void _email;
      return rest;
    };
    const uidOnlyTemplate = (assignedToUid: string) => ({
      task: 'Trash night', notes: '', roomIds: [], subTasks: [],
      recurrence: { frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [1, 3] } }, assignedToUid,
    });
    // chores.create alone: yourself (uid, no email) or unassigned.
    await assertSucceeds(addDoc(chores(noAssign), uidOnlyChore(noAssign.uid)));
    await assertSucceeds(addDoc(chores(noAssign), uidOnlyChore('')));
    await assertFails(addDoc(chores(noAssign), uidOnlyChore(users.member.uid)));
    await assertSucceeds(addDoc(chores(users.member), uidOnlyChore(users.owner.uid)));
    await assertSucceeds(setDoc(template(noAssign, 'c-mine'), uidOnlyTemplate(noAssign.uid)));
    await assertFails(setDoc(template(noAssign, 'c-other'), uidOnlyTemplate(users.member.uid)));
    await assertSucceeds(setDoc(template(users.member, 'c-assigned'), uidOnlyTemplate(users.child.uid)));
    // Editing a template's schedule onto yourself removes the older assignee's email (handleUpdateRecurringTask).
    await assertSucceeds(updateDoc(template(noAssign, 'existing'), {
      assignedToUid: noAssign.uid, assignedToEmail: deleteField(), recurrence: { frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [1] } },
    }));
    await assertFails(updateDoc(template(noAssign, 'existing'), {
      assignedToUid: users.child.uid, assignedToEmail: deleteField(), recurrence: { frequency: 'daily', interval: 1 },
    }));
    // Library assignment merges onto the template and deletes both email copies (handleAssignChores).
    await assertSucceeds(setDoc(template(users.member, 'existing'), {
      recurrence: { frequency: 'daily', interval: 1, assignedToEmail: deleteField() }, assignedToUid: users.child.uid, assignedToEmail: deleteField(),
    }, { merge: true }));
    // Reassigning a chore (handleReassign) needs chores.assign, as before.
    await assertSucceeds(updateDoc(chore(users.member, 'generated'), { assignedToUid: users.child.uid, assignedToEmail: deleteField(), assignedToDisplayName: 'Child A' }));
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToUid: noAssign.uid, assignedToEmail: deleteField() }));
    // Even once no email is left, taking someone's chore by uid needs chores.assign.
    await assertFails(updateDoc(chore(noAssign, 'generated'), { assignedToUid: noAssign.uid }));
    // Stop repeating (handleDeleteRecurringTask).
    await assertSucceeds(updateDoc(template(noAssign, 'c-mine'), { recurrence: null, assignedToEmail: deleteField(), assignedToUid: null }));
  });
});

// CH-3: deleting one day of a repeating chore records the skip on its template.
describe('chore templates: skipped occurrences', () => {
  const deleter = { uid: 'deleter-a', email: 'deleter.a@example.test' };
  const template = (user: Identity) => doc(dbFor(user), 'households', householdA, 'chore-templates', 'skippy');

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      // May delete chores but not edit them.
      await setDoc(doc(db, 'households', householdA, 'members', deleter.uid), {
        uid: deleter.uid, email: deleter.email, role: 'member', status: 'active', permissions: { 'chores.edit': false, 'chores.delete': true },
      });
      await setDoc(doc(db, 'households', householdA, 'chore-templates', 'skippy'), {
        task: 'Skippy', notes: '', roomIds: [], subTasks: [], assignedToUid: users.member.uid,
        recurrence: { frequency: 'daily', interval: 1 },
      });
    });
  });

  test('a chores.delete holder may change the skip list and nothing else', async () => {
    await assertSucceeds(updateDoc(template(deleter), { skippedOccurrences: ['skippy|general|2026-08-02'] }));
    await assertFails(updateDoc(template(deleter), { skippedOccurrences: ['skippy|general|2026-08-03'], task: 'Renamed' }));
    await assertFails(updateDoc(template(deleter), { roomIds: ['kitchen'] }));
  });

  test('editors may write it; people who can neither edit nor delete may not; the list is bounded', async () => {
    await assertSucceeds(updateDoc(template(users.owner), { skippedOccurrences: ['skippy|general|2026-08-02'] }));
    await assertFails(updateDoc(template(users.child), { skippedOccurrences: [] }));
    await assertFails(updateDoc(template(users.guest), { skippedOccurrences: [] }));
    await assertFails(updateDoc(template(users.owner), { skippedOccurrences: 'skippy|general|2026-08-02' }));
    await assertFails(updateDoc(template(users.owner), { skippedOccurrences: Array.from({ length: 401 }, (_, i) => `skippy|general|${i}`) }));
  });
});


// The restore document the client writes (items.ts restoreItemData + item-writes.ts restoreDocument).
const restoreShape = (snapshot: Record<string, unknown>, restorerUid: string, restoreOpId: string) =>
  restoreDocument(restoreItemData(snapshot, restorerUid, restoreOpId));

describe('content shapes: shopping', () => {
  const items = (user: Identity, list = 'groceries') => collection(dbFor(user), 'households', householdA, 'shopping-lists', list, 'items');
  const item = (user: Identity, id: string) => doc(items(user), id);
  // shopping-items.ts buildShoppingListItem (shopping list, quick add, share target, pantry hand-off, barcode adds)
  const built = (overrides: Record<string, unknown> = {}) => ({
    name: 'Milk', quantity: 2, category: 'Dairy', createdAt: new Date(), status: 'needed', ...overrides,
  });

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'shopping-lists', 'groceries', 'items', 'legacy'), {
        name: 'Eggs', quantity: 12, category: 'Dairy', status: 'needed', createdAt: now(), aisle: 4,
      });
    });
  });

  test('every shipped item write shape is accepted', async () => {
    await assertSucceeds(setDoc(item(users.member, 'milk'), built()));
    await assertSucceeds(setDoc(item(users.member, 'scanned'), built({
      imageUrl: 'https://images.openfoodfacts.org/images/products/1.jpg', barcode: '012345678905',
    })));
    await assertSucceeds(setDoc(item(users.member, 'shared'), built({ sourceUrl: 'https://example.test/recipe' })));
    await assertSucceeds(setDoc(item(users.member, 'offline'), built({ category: 'Other' })));
    // Tick / untick (shopping-list-client.tsx), quantity merge (item-transactions.ts), legacy absolute merge.
    await assertSucceeds(updateDoc(item(users.member, 'milk'), { status: 'purchased' }));
    await assertSucceeds(updateDoc(item(users.member, 'milk'), { status: 'needed' }));
    await assertSucceeds(updateDoc(item(users.member, 'milk'), { quantity: increment(3) }));
    await assertSucceeds(updateDoc(item(users.member, 'milk'), { quantity: 7 }));
    // Undo of a delete restores the document as it was read (createdAt comes back as a Timestamp).
    const snapshot = await getDoc(item(users.member, 'milk'));
    await assertSucceeds(deleteDoc(item(users.owner, 'milk')));
    await assertSucceeds(setDoc(item(users.member, 'milk'), snapshot.data()!));
  });

  test('item shapes are validated', async () => {
    await assertFails(setDoc(item(users.member, 'x1'), built({ price: 3 })));
    await assertFails(setDoc(item(users.member, 'x2'), built({ quantity: '2' })));
    await assertFails(setDoc(item(users.member, 'x3'), built({ quantity: 0 })));
    await assertFails(setDoc(item(users.member, 'x4'), built({ quantity: -1 })));
    await assertFails(setDoc(item(users.member, 'x5'), built({ quantity: 100001 })));
    await assertFails(setDoc(item(users.member, 'x6'), built({ status: 'stolen' })));
    await assertFails(setDoc(item(users.member, 'x7'), built({ name: 'x'.repeat(501) })));
    await assertFails(setDoc(item(users.member, 'x8'), built({ name: '' })));
    await assertFails(setDoc(item(users.member, 'x9'), { quantity: 1, status: 'needed' }));
    await assertFails(updateDoc(item(users.member, 'legacy'), { status: 1 }));
  });

  // S2 save paths: add-items.ts writes nameKey, addedByUid, categorySource and (scans) size/sizeUnit.
  test('new item fields: attribution, category source and package size', async () => {
    const s2 = (overrides: Record<string, unknown> = {}) => built({
      nameKey: 'milk', addedByUid: users.member.uid, categorySource: 'local', ...overrides,
    });
    await assertSucceeds(setDoc(item(users.member, 's2-local'), s2()));
    await assertSucceeds(setDoc(item(users.member, 's2-scan'), s2({ name: 'Yogurt', nameKey: 'yogurt', size: 450, sizeUnit: 'g', quantity: 1 })));
    // A multipack keeps its containers (SH3-22): an Undo's restore writes them back.
    await assertSucceeds(setDoc(item(users.member, 's2-pack'), s2({ name: 'Yogurt', nameKey: 'yogurt', size: 150, sizeUnit: 'g', packCount: 3, quantity: 1 })));
    for (const source of ['manual', 'remembered', 'ai', 'fallback', 'pending']) {
      await assertSucceeds(setDoc(item(users.member, `s2-${source}`), s2({ categorySource: source })));
    }
    // The late AI answer and a tick touch only their own fields.
    await assertSucceeds(updateDoc(item(users.member, 's2-local'), { category: 'Dairy', categorySource: 'ai' }));
    await assertSucceeds(updateDoc(item(users.owner, 's2-local'), { status: 'purchased' }));
    // Older items without the new fields stay valid and editable.
    await assertSucceeds(updateDoc(item(users.member, 'legacy'), { quantity: increment(1) }));
  });

  test('addedByUid cannot be spoofed or changed', async () => {
    await assertFails(setDoc(item(users.member, 's2-spoof'), built({ addedByUid: users.owner.uid })));
    await assertFails(setDoc(item(users.member, 's2-empty'), built({ addedByUid: '' })));
    await assertSucceeds(setDoc(item(users.member, 's2-own'), built({ addedByUid: users.member.uid })));
    await assertFails(updateDoc(item(users.owner, 's2-own'), { addedByUid: users.owner.uid }));
    await assertFails(updateDoc(item(users.member, 's2-own'), { addedByUid: deleteField() }));
    await assertFails(setDoc(item(users.member, 's2-own'), built()));
    await assertFails(updateDoc(item(users.member, 'legacy'), { addedByUid: users.member.uid }));
    // Review finding on #121: Undo of a delete re-creates another member's item with its
    // original attribution, recording the restorer; a restore cannot invent a member or
    // be credited to someone else.
    await assertSucceeds(setDoc(item(users.owner, 's2-restore'), built({ addedByUid: users.member.uid, restoredByUid: users.owner.uid })));
    // Restoring one's own item (restoreItemData adds the writer as restorer too).
    await assertSucceeds(setDoc(item(users.member, 's2-restore-own'), built({ addedByUid: users.member.uid, restoredByUid: users.member.uid })));
    await assertFails(setDoc(item(users.owner, 's2-restore-forged'), built({ addedByUid: users.member.uid, restoredByUid: users.member.uid })));
    await assertFails(setDoc(item(users.owner, 's2-restore-stranger'), built({ addedByUid: 'not-a-member', restoredByUid: users.owner.uid })));
    await assertFails(setDoc(item(users.owner, 's2-restore-unmarked'), built({ addedByUid: users.member.uid })));
    await assertFails(updateDoc(item(users.owner, 's2-restore'), { restoredByUid: users.member.uid }));
  });

  test('categorySource and package size are bounded', async () => {
    await assertFails(setDoc(item(users.member, 's2-src'), built({ categorySource: 'guess' })));
    await assertFails(setDoc(item(users.member, 's2-src2'), built({ categorySource: 1 })));
    await assertFails(setDoc(item(users.member, 's2-size0'), built({ size: 0, sizeUnit: 'g' })));
    await assertFails(setDoc(item(users.member, 's2-sizeneg'), built({ size: -5, sizeUnit: 'g' })));
    await assertFails(setDoc(item(users.member, 's2-sizebig'), built({ size: 100001, sizeUnit: 'g' })));
    await assertFails(setDoc(item(users.member, 's2-sizestr'), built({ size: '450', sizeUnit: 'g' })));
    await assertFails(setDoc(item(users.member, 's2-unit'), built({ size: 450, sizeUnit: 'x'.repeat(17) })));
    await assertFails(setDoc(item(users.member, 's2-unit2'), built({ size: 450, sizeUnit: '' })));
    await assertFails(setDoc(item(users.member, 's2-key'), built({ nameKey: '' })));
    await assertSucceeds(setDoc(item(users.member, 's2-max'), built({ size: 100000, sizeUnit: 'x'.repeat(16) })));
    await assertFails(setDoc(item(users.member, 's2-pack1'), built({ size: 150, sizeUnit: 'g', packCount: 1 })));
    // A bulk pack keeps its containers (SH3-22): up to 1,000, the most the package parser reads.
    await assertSucceeds(setDoc(item(users.member, 's2-pack100'), built({ size: 8, sizeUnit: 'fl oz', packCount: 100 })));
    await assertSucceeds(setDoc(item(users.member, 's2-pack1000'), built({ size: 8, sizeUnit: 'fl oz', packCount: 1000 })));
    await assertFails(setDoc(item(users.member, 's2-pack1001'), built({ size: 8, sizeUnit: 'fl oz', packCount: 1001 })));
    await assertFails(setDoc(item(users.member, 's2-packfrac'), built({ size: 150, sizeUnit: 'g', packCount: 2.5 })));
  });
  // SH3-22 (owner decision): a package no size can hold is kept as written, marked unresolved.
  test('an unresolved package: its text is bounded, the marker only true, and items carrying them stay editable and restorable', async () => {
    const cups = (overrides: Record<string, unknown> = {}) => built({ name: 'Paper cups', nameKey: 'paper cups', addedByUid: users.member.uid, packageText: '100 cups', packageUnresolved: true, ...overrides });
    await assertSucceeds(setDoc(item(users.member, 'pkg-cups'), cups()));
    await assertSucceeds(setDoc(item(users.member, 'pkg-max'), cups({ packageText: 'x'.repeat(80) })));
    await assertFails(setDoc(item(users.member, 'pkg-long'), cups({ packageText: 'x'.repeat(81) })));
    await assertFails(setDoc(item(users.member, 'pkg-empty'), cups({ packageText: '' })));
    await assertFails(setDoc(item(users.member, 'pkg-num'), cups({ packageText: 100 })));
    await assertFails(setDoc(item(users.member, 'pkg-false'), cups({ packageUnresolved: false })));
    await assertFails(setDoc(item(users.member, 'pkg-str'), cups({ packageUnresolved: 'yes' })));
    // Later edits of the item (a rename, a tick, a quantity) are not refused because it carries them.
    await assertSucceeds(updateDoc(item(users.member, 'pkg-cups'), { name: 'Party cups', nameKey: 'party cups' }));
    await assertSucceeds(updateDoc(item(users.owner, 'pkg-cups'), { quantity: increment(1) }));
    await assertSucceeds(updateDoc(item(users.owner, 'pkg-cups'), { status: 'purchased' }));
    await assertFails(updateDoc(item(users.member, 'pkg-cups'), { packageText: 'x'.repeat(81) }));
    // An Undo of a delete re-creates the item with its package as written.
    // The client's own restore document (restoreItemData + restoreDocument) keeps both fields.
    const restored = restoreShape(cups({ packageText: 'x'.repeat(80) }), users.owner.uid, 'restore-pkg-max');
    assert.deepEqual([restored.packageText, restored.packageUnresolved], ['x'.repeat(80), true]);
    await assertSucceeds(deleteDoc(item(users.owner, 'pkg-max')));
    await assertSucceeds(setDoc(item(users.owner, 'pkg-max'), restored));
  });

  // S3: shopping-list-client.tsx tick / un-tick / Undo, item-edit-sheet.tsx edits, and
  // the Undo of a delete (item-writes.ts tickUpdate, untickUpdate, undoTickUpdate, editUpdate; items.ts restoreItemData).
  test('S3 tick, un-tick and edit stamps are the writer and the server time', async () => {
    await assertSucceeds(setDoc(item(users.member, 's3'), built({ addedByUid: users.member.uid })));
    await assertSucceeds(updateDoc(item(users.member, 's3'), {
      status: 'purchased', purchasedByUid: users.member.uid, purchasedAt: serverTimestamp(), purchaseOpId: 'op-1', undoOpId: deleteField(),
    }));
    await assertSucceeds(updateDoc(item(users.owner, 's3'), { status: 'needed', purchasedByUid: null, purchasedAt: null }));
    // Offline tick without a signed-in uid (both stamps null).
    await assertSucceeds(updateDoc(item(users.owner, 's3'), { status: 'purchased', purchasedByUid: null, purchasedAt: null, purchaseOpId: 'op-0' }));
    // purchasedAt must equal request.time; purchasedByUid must be the writer.
    await assertFails(updateDoc(item(users.member, 's3'), {
      status: 'purchased', purchasedByUid: users.member.uid, purchasedAt: Timestamp.fromDate(new Date('2026-01-01')), purchaseOpId: 'op-2',
    }));
    await assertFails(updateDoc(item(users.member, 's3'), { status: 'purchased', purchasedByUid: users.owner.uid, purchasedAt: serverTimestamp(), purchaseOpId: 'op-3' }));
    await assertFails(updateDoc(item(users.member, 's3'), { purchasedAt: serverTimestamp(), purchasedByUid: null }));
    await assertFails(updateDoc(item(users.member, 's3'), { purchaseOpId: '' }));
    await assertFails(updateDoc(item(users.member, 's3'), { purchaseOpId: 'x'.repeat(65) }));
    // Edits: the writer and the server time, together.
    await assertSucceeds(updateDoc(item(users.owner, 's3'), {
      name: 'Oat milk', nameKey: 'oat milk', quantity: 3, category: 'Drinks', categorySource: 'manual', editedByUid: users.owner.uid, editedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(item(users.owner, 's3'), { quantity: 4, editedByUid: users.owner.uid, editedAt: serverTimestamp() }));
    await assertFails(updateDoc(item(users.member, 's3'), { quantity: 5, editedByUid: users.owner.uid, editedAt: serverTimestamp() }));
    await assertFails(updateDoc(item(users.member, 's3'), { quantity: 5, editedByUid: users.member.uid }));
    await assertFails(updateDoc(item(users.member, 's3'), { quantity: 5, editedByUid: users.member.uid, editedAt: Timestamp.fromDate(new Date('2026-01-01')) }));
    // editedAt alone would sign someone else's name to this edit.
    await assertFails(updateDoc(item(users.member, 's3'), { quantity: 5, editedAt: serverTimestamp() }));
    await assertFails(setDoc(item(users.member, 's3-edit-spoof'), built({ editedByUid: users.owner.uid, editedAt: serverTimestamp() })));
  });

  test('S3 a tick Undo only lands while its purchase is the current one', async () => {
    const tick = (user: Identity, op: string) => updateDoc(item(user, 's3-undo'), {
      status: 'purchased', purchasedByUid: user.uid, purchasedAt: serverTimestamp(), purchaseOpId: op, undoOpId: deleteField(),
    });
    const undo = (user: Identity, op: string) => updateDoc(item(user, 's3-undo'), { status: 'needed', undoOpId: op, purchasedByUid: null, purchasedAt: null });
    await assertSucceeds(setDoc(item(users.member, 's3-undo'), built()));
    await assertSucceeds(tick(users.member, 'op-a'));
    await assertSucceeds(undo(users.member, 'op-a'));
    // Ticked again by the owner: the member's late Undo of the first tick is refused.
    await assertSucceeds(tick(users.member, 'op-b'));
    await assertSucceeds(tick(users.owner, 'op-c'));
    await assertFails(undo(users.member, 'op-b'));
    // ... also the Undo of the very first tick, replayed (its undoOpId was removed by the re-tick).
    await assertFails(undo(users.member, 'op-a'));
    assert.equal((await getDoc(item(users.owner, 's3-undo'))).get('status'), 'purchased');
    // An Undo may not rewrite the purchase it names, and only goes back to needed.
    await assertFails(updateDoc(item(users.owner, 's3-undo'), { status: 'needed', undoOpId: 'op-z', purchaseOpId: 'op-z' }));
    await assertFails(updateDoc(item(users.owner, 's3-undo'), { status: 'purchased', undoOpId: 'op-c' }));
    await assertSucceeds(undo(users.owner, 'op-c'));
    // undoOpId never comes with a create.
    await assertFails(setDoc(item(users.member, 's3-undo-new'), built({ undoOpId: 'op-a' })));
  });

  test('SH3-15 a merge stamps mergedAt with the server time only', async () => {
    await assertSucceeds(setDoc(item(users.member, 'sh315-merge'), built({ addedByUid: users.member.uid, nameKey: 'milk' })));
    await assertSucceeds(updateDoc(item(users.owner, 'sh315-merge'), { quantity: increment(1), mergedAt: serverTimestamp() }));
    await assertFails(updateDoc(item(users.owner, 'sh315-merge'), { mergedAt: Timestamp.fromDate(new Date('2026-01-01')) }));
    await assertFails(updateDoc(item(users.owner, 'sh315-merge'), { mergedAt: 'yesterday' }));
    // A copied item may carry a past merge time, never a future one.
    await assertSucceeds(setDoc(item(users.member, 'sh315-copy'), built({ addedByUid: users.member.uid, mergedAt: Timestamp.fromDate(new Date('2026-01-01')) })));
    await assertFails(setDoc(item(users.member, 'sh315-future'), built({ addedByUid: users.member.uid, mergedAt: Timestamp.fromDate(new Date(Date.now() + 86_400_000)) })));
  });

  test('S3 a delete Undo re-creates the item only if it is absent, keeping who added it', async () => {
    await assertSucceeds(setDoc(item(users.member, 's3-restore'), built({ addedByUid: users.member.uid, nameKey: 'milk' })));
    const snapshot = (await getDoc(item(users.member, 's3-restore'))).data()!;
    await assertSucceeds(deleteDoc(item(users.owner, 's3-restore')));
    // The owner restores the member's item: original adder kept, restorer recorded.
    await assertSucceeds(setDoc(item(users.owner, 's3-restore'), restoreShape(snapshot, users.owner.uid, 'restore-1')));
    // A second restore (another device, or a replay) does not overwrite the item that is back.
    await assertFails(setDoc(item(users.member, 's3-restore'), restoreShape(snapshot, users.member.uid, 'restore-2')));
    await assertFails(updateDoc(item(users.owner, 's3-restore'), { restoreOpId: 'restore-3' }));
    await assertFails(updateDoc(item(users.owner, 's3-restore'), { restoredAt: serverTimestamp() }));
    // A restore must name the writer as restorer and carry restoredAt == request.time.
    await assertFails(setDoc(item(users.owner, 's3-no-time'), built({ restoredByUid: users.owner.uid, restoreOpId: 'r' })));
    await assertFails(setDoc(item(users.owner, 's3-old-time'), built({ restoredByUid: users.owner.uid, restoreOpId: 'r', restoredAt: Timestamp.fromDate(new Date('2026-01-01')) })));
    await assertFails(setDoc(item(users.owner, 's3-no-restorer'), built({ restoreOpId: 'r', restoredAt: serverTimestamp() })));
    await assertFails(setDoc(item(users.owner, 's3-time-only'), built({ restoredAt: serverTimestamp() })));
    // The restorer must be the writer, the adder a member; a legacy item without an adder may be restored.
    await assertFails(setDoc(item(users.owner, 's3-forged'), built({ addedByUid: users.member.uid, restoredByUid: users.member.uid, restoreOpId: 'r', restoredAt: serverTimestamp() })));
    await assertFails(setDoc(item(users.owner, 's3-stranger'), built({ addedByUid: 'not-a-member', restoredByUid: users.owner.uid, restoreOpId: 'r', restoredAt: serverTimestamp() })));
    await assertSucceeds(setDoc(item(users.owner, 's3-legacy'), restoreShape(built(), users.owner.uid, 'r')));
    await assertFails(setDoc(item(users.owner, 's3-empty-op'), restoreShape(built(), users.owner.uid, '')));
  });

  test('S3 restoring a purchased, edited or tick-undone item drops only the writer-only stamps', async () => {
    const tickBy = (user: Identity, id: string, op: string) => updateDoc(item(user, id), {
      status: 'purchased', purchasedByUid: user.uid, purchasedAt: serverTimestamp(), purchaseOpId: op, undoOpId: deleteField(),
    });
    // Purchased by the member, deleted, restored by the owner: still purchased, no purchase stamps.
    await assertSucceeds(setDoc(item(users.member, 's3-r-bought'), built({ addedByUid: users.member.uid })));
    await assertSucceeds(tickBy(users.member, 's3-r-bought', 'op-1'));
    const bought = (await getDoc(item(users.member, 's3-r-bought'))).data()!;
    await assertSucceeds(deleteDoc(item(users.owner, 's3-r-bought')));
    // The raw snapshot (another member's purchasedByUid, a past purchasedAt) is refused ...
    await assertFails(setDoc(item(users.owner, 's3-r-bought'), { ...bought, restoredByUid: users.owner.uid, restoreOpId: 'r1', restoredAt: serverTimestamp() }));
    // ... the restore shape is accepted.
    await assertSucceeds(setDoc(item(users.owner, 's3-r-bought'), restoreShape(bought, users.owner.uid, 'r1')));
    const restored = (await getDoc(item(users.owner, 's3-r-bought'))).data()!;
    assert.equal(restored.status, 'purchased');
    assert.equal(restored.purchaseOpId, 'op-1');
    assert.equal(restored.addedByUid, users.member.uid);
    assert.equal('purchasedByUid' in restored || 'purchasedAt' in restored, false);

    // Edited by the owner, deleted, restored by the member.
    await assertSucceeds(setDoc(item(users.member, 's3-r-edited'), built({ addedByUid: users.member.uid })));
    await assertSucceeds(updateDoc(item(users.owner, 's3-r-edited'), { quantity: 4, editedByUid: users.owner.uid, editedAt: serverTimestamp() }));
    const edited = (await getDoc(item(users.member, 's3-r-edited'))).data()!;
    await assertSucceeds(deleteDoc(item(users.owner, 's3-r-edited')));
    await assertFails(setDoc(item(users.member, 's3-r-edited'), { ...edited, restoredByUid: users.member.uid, restoreOpId: 'r2', restoredAt: serverTimestamp() }));
    await assertSucceeds(setDoc(item(users.member, 's3-r-edited'), restoreShape(edited, users.member.uid, 'r2')));
    assert.equal((await getDoc(item(users.member, 's3-r-edited'))).get('quantity'), 4);

    // Ticked and Undone (undoOpId stored), deleted, restored.
    await assertSucceeds(setDoc(item(users.member, 's3-r-undone'), built({ addedByUid: users.member.uid })));
    await assertSucceeds(tickBy(users.member, 's3-r-undone', 'op-u'));
    await assertSucceeds(updateDoc(item(users.member, 's3-r-undone'), { status: 'needed', undoOpId: 'op-u', purchasedByUid: null, purchasedAt: null }));
    const undone = (await getDoc(item(users.member, 's3-r-undone'))).data()!;
    await assertSucceeds(deleteDoc(item(users.owner, 's3-r-undone')));
    await assertFails(setDoc(item(users.member, 's3-r-undone'), { ...undone, restoredByUid: users.member.uid, restoreOpId: 'r3', restoredAt: serverTimestamp() }));
    await assertSucceeds(setDoc(item(users.member, 's3-r-undone'), restoreShape(undone, users.member.uid, 'r3')));
  });

  test('S3 a replayed restore cannot reset a newer change', async () => {
    await assertSucceeds(setDoc(item(users.member, 's3-replay'), built({ addedByUid: users.member.uid, quantity: 1 })));
    const snapshot = (await getDoc(item(users.member, 's3-replay'))).data()!;
    await assertSucceeds(deleteDoc(item(users.owner, 's3-replay')));
    const payload = restoreShape(snapshot, users.owner.uid, 'restore-1');
    await assertSucceeds(setDoc(item(users.owner, 's3-replay'), payload));
    // Someone changes it after the restore ...
    await assertSucceeds(updateDoc(item(users.member, 's3-replay'), { quantity: 2 }));
    // ... and the same restore (same restoreOpId and restorer) is sent again: refused,
    // because its restoredAt resolves to a new request.time (a changed key on an update).
    await assertFails(setDoc(item(users.owner, 's3-replay'), payload));
    // Two tabs holding the same journal entry share the restoreOpId: the second tab's
    // write is refused whether it carries a fresh restoredAt (above), none at all, or
    // tries to clear the stored restore stamps.
    const withoutTime = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'restoredAt'));
    await assertFails(setDoc(item(users.owner, 's3-replay'), withoutTime));
    await assertFails(setDoc(item(users.owner, 's3-replay'), { ...withoutTime, restoreOpId: 'restore-2' }));
    await assertFails(updateDoc(item(users.owner, 's3-replay'), { restoredAt: deleteField() }));
    await assertFails(updateDoc(item(users.owner, 's3-replay'), { restoreOpId: deleteField() }));
    assert.equal((await getDoc(item(users.owner, 's3-replay'))).get('quantity'), 2);
    // Ordinary updates of a restored item stay allowed.
    await assertSucceeds(updateDoc(item(users.owner, 's3-replay'), { status: 'purchased', purchasedByUid: users.owner.uid, purchasedAt: serverTimestamp(), purchaseOpId: 'op-9' }));
  });

  test('an item with a legacy field stays updatable on its other fields', async () => {
    await assertSucceeds(updateDoc(item(users.member, 'legacy'), { status: 'purchased' }));
    await assertSucceeds(updateDoc(item(users.member, 'legacy'), { quantity: increment(1) }));
    await assertFails(updateDoc(item(users.member, 'legacy'), { aisle: 5 }));
  });

  test('list documents and categories are validated', async () => {
    const list = (id: string) => doc(dbFor(users.member), 'households', householdA, 'shopping-lists', id);
    // shopping-list-client.tsx handleSaveList (merge) and pantry-inventory-client.tsx offerAddToList
    await assertSucceeds(setDoc(list('hardware'), { name: 'Hardware', description: '', icon: 'Hammer', type: 'Hardware', color: 'tint-6' }, { merge: true }));
    await assertSucceeds(setDoc(list('groceries-2'), { name: 'Groceries', icon: 'ShoppingCart', type: 'Grocery', description: '' }));
    await assertSucceeds(setDoc(list('groceries'), { name: 'Renamed', icon: 'ShoppingCart', type: 'Grocery' }, { merge: true }));
    await assertFails(setDoc(list('bad1'), { name: 'Bad', owner: 'me' }));
    await assertFails(setDoc(list('bad2'), { name: 'x'.repeat(101) }));
    await assertFails(setDoc(list('bad3'), { name: 'Bad', icon: 7 }));
    const categories = doc(dbFor(users.member), 'households', householdA, 'shopping-lists', 'groceries', 'config', 'categories');
    await assertSucceeds(setDoc(categories, { list: ['Dairy', 'Other', 'Produce'] }));
    await assertFails(setDoc(categories, { list: 'Dairy' }));
    await assertFails(setDoc(categories, { list: [], extra: true }));
  });

  test('items and categories of a list that does not exist (deleted) are refused', async () => {
    const gone = (user: Identity, ...path: string[]) => doc(dbFor(user), 'households', householdA, 'shopping-lists', 'deleted-list', ...path);
    await environment.withSecurityRulesDisabled(async context => {
      // An orphan left by an older client that deleted only the list document.
      await setDoc(doc(context.firestore(), 'households', householdA, 'shopping-lists', 'deleted-list', 'items', 'orphan'), {
        name: 'Orphan', quantity: 1, category: 'Other', status: 'needed', createdAt: now(),
      });
    });
    // No add, tick, quantity merge, restore or category edit lands on a missing list.
    await assertFails(setDoc(gone(users.member, 'items', 'milk'), built()));
    await assertFails(updateDoc(gone(users.member, 'items', 'orphan'), { status: 'purchased' }));
    await assertFails(updateDoc(gone(users.member, 'items', 'orphan'), { quantity: increment(1) }));
    await assertFails(setDoc(gone(users.owner, 'items', 'orphan'), built()));
    await assertFails(setDoc(gone(users.member, 'config', 'categories'), { list: ['Other'] }));
    // Cleanup of what is left stays allowed.
    await assertSucceeds(deleteDoc(gone(users.owner, 'items', 'orphan')));

    // The same writes on a list that exists are allowed.
    await assertSucceeds(setDoc(item(users.member, 'fresh'), built()));
    await assertSucceeds(updateDoc(item(users.member, 'fresh'), { status: 'purchased' }));
    await assertSucceeds(setDoc(doc(dbFor(users.member), 'households', householdA, 'shopping-lists', 'groceries', 'config', 'categories'), { list: ['Other'] }));

    // A list deleted after it was written to refuses further writes.
    await assertSucceeds(setDoc(doc(dbFor(users.member), 'households', householdA, 'shopping-lists', 'short-lived'), { name: 'Short-lived' }));
    const shortLived = doc(dbFor(users.member), 'households', householdA, 'shopping-lists', 'short-lived', 'items', 'bread');
    await assertSucceeds(setDoc(shortLived, built({ name: 'Bread' })));
    await assertSucceeds(deleteDoc(doc(dbFor(users.owner), 'households', householdA, 'shopping-lists', 'short-lived')));
    await assertFails(updateDoc(shortLived, { status: 'purchased' }));
  });
});

describe('content shapes: pantry (Pantry v2, stage S4a)', () => {
  const pantry = (user: Identity) => collection(dbFor(user), 'households', householdA, 'pantry-inventory');
  const batch = (user: Identity, id: string) => doc(pantry(user), id);
  // pantry-batches.ts pantryBatchFields + pantry-batch-writes.ts saveBatch (v2, dual-writing quantity)
  const v2 = (user: Identity, overrides: Record<string, unknown> = {}) => ({
    name: 'Rice', nameKey: 'rice', location: 'Pantry', unit: 'g', packages: 2, packageSize: 450, expiryDate: '2026-11-20',
    quantity: 450, schemaVersion: 2, addedByUid: user.uid, updatedByUid: user.uid, updatedAt: serverTimestamp(), ...overrides,
  });

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      // A legacy document (pre-v2 client): quantity and an ISO expiry of local midnight.
      await setDoc(doc(context.firestore(), 'households', householdA, 'pantry-inventory', 'legacy-milk'), {
        name: 'Milk', quantity: 2, unit: 'items', location: 'Fridge', expiryDate: '2026-11-14T06:00:00.000Z',
      });
      await setDoc(doc(context.firestore(), 'households', householdA, 'pantry-inventory', 'owned'), {
        name: 'Beans', nameKey: 'beans', quantity: 1, packages: 1, packageSize: null, unit: 'cans', location: 'Pantry',
        expiryDate: null, schemaVersion: 2, addedByUid: users.owner.uid,
      });
      // A v2 batch last written by the owner, some time ago.
      await setDoc(doc(context.firestore(), 'households', householdA, 'pantry-inventory', 'foreign'), {
        name: 'Oats', nameKey: 'oats', quantity: 3, packages: 3, packageSize: null, unit: 'items', location: 'Pantry',
        expiryDate: null, schemaVersion: 2, addedByUid: users.owner.uid, updatedByUid: users.owner.uid, updatedAt: now(),
      });
    });
  });

  test('v2 and legacy write shapes are accepted', async () => {
    await assertSucceeds(setDoc(batch(users.member, 'rice'), v2(users.member)));
    await assertSucceeds(setDoc(batch(users.member, 'undated'), v2(users.member, { expiryDate: null, packageSize: null, unit: 'items', quantity: 2 })));
    await assertSucceeds(setDoc(batch(users.member, 'scanned'), v2(users.member, { barcode: '012345678905' })));
    // Used one / +1 / Undo are increments; packages may reach exactly 0.
    await assertSucceeds(updateDoc(batch(users.member, 'rice'), { packages: increment(-1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(batch(users.member, 'rice'), { packages: increment(-1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(batch(users.member, 'rice'), { packages: increment(1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
    // Older pages: legacy create, quantity increment and merge-save with an ISO expiry.
    await assertSucceeds(setDoc(batch(users.member, 'old-create'), { name: 'Eggs', quantity: 1, unit: 'items', location: 'Fridge', expiryDate: null }));
    await assertSucceeds(updateDoc(batch(users.member, 'legacy-milk'), { quantity: increment(1) }));
    await assertSucceeds(setDoc(batch(users.member, 'legacy-milk'), {
      name: 'Milk', quantity: 3, unit: 'items', location: 'Fridge', expiryDate: '2026-11-15T06:00:00.000Z',
    }, { merge: true }));
    // A v2 client's first write to a legacy document upgrades it (absolute values).
    await assertSucceeds(updateDoc(batch(users.member, 'legacy-milk'), {
      name: 'Milk', nameKey: 'milk', location: 'Fridge', unit: 'items', packages: 2, packageSize: null, expiryDate: '2026-11-15',
      quantity: 2, schemaVersion: 2, updatedByUid: users.member.uid, updatedAt: serverTimestamp(),
    }));
    // Moving a batch.
    await assertSucceeds(updateDoc(batch(users.member, 'owned'), { location: 'Fridge', updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
  });

  test('pantry shapes and bounds are validated', async () => {
    const member = users.member;
    await assertFails(setDoc(batch(member, 'x1'), v2(member, { category: 'Dairy' })));
    await assertFails(setDoc(batch(member, 'x2'), v2(member, { packages: -1 })));
    await assertFails(setDoc(batch(member, 'x3'), v2(member, { packages: 10001 })));
    await assertFails(setDoc(batch(member, 'x4'), v2(member, { packages: '2' })));
    await assertFails(setDoc(batch(member, 'x5'), v2(member, { packageSize: 0 })));
    await assertFails(setDoc(batch(member, 'x6'), v2(member, { packageSize: 100001 })));
    await assertFails(setDoc(batch(member, 'x7'), v2(member, { unit: 'dozen' })));
    await assertFails(setDoc(batch(member, 'x8'), v2(member, { location: 'Garage' })));
    await assertFails(setDoc(batch(member, 'x9'), v2(member, { expiryDate: 'next friday' })));
    await assertFails(setDoc(batch(member, 'x10'), v2(member, { expiryDate: `2026-11-20T${'0'.repeat(40)}` })));
    await assertFails(setDoc(batch(member, 'x11'), v2(member, { schemaVersion: 3 })));
    await assertFails(setDoc(batch(member, 'x12'), v2(member, { name: '' })));
    await assertFails(setDoc(batch(member, 'x12b'), v2(member, { name: 'n'.repeat(121) })));
    await assertSucceeds(setDoc(batch(member, 'x12c'), v2(member, { name: 'n'.repeat(120) })));
    await assertFails(setDoc(batch(member, 'x13'), v2(member, { quantity: -1 })));
    await assertFails(setDoc(batch(member, 'x14'), v2(member, { updatedAt: new Date('2020-01-01') })));
    await assertFails(setDoc(batch(member, 'x15'), { quantity: 1, unit: 'items', location: 'Pantry' }));
    // A used-up batch cannot go below zero.
    await assertSucceeds(setDoc(batch(member, 'last'), v2(member, { packages: 1 })));
    await assertSucceeds(updateDoc(batch(member, 'last'), { packages: increment(-1), updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(batch(member, 'last'), { packages: increment(-1), updatedAt: serverTimestamp() }));
    // A legacy ISO expiry is still accepted in stage S4a.
    await assertSucceeds(setDoc(batch(member, 'iso'), v2(member, { expiryDate: '2026-11-20T06:00:00.000Z' })));
  });

  // SH3-22 (owner decision): a scanned package not understood is kept on the batch as written.
  test('an unresolved package: its text is bounded, the marker only true, and batches carrying them stay editable', async () => {
    const member = users.member;
    const cups = (overrides: Record<string, unknown> = {}) => v2(member, { name: 'Paper cups', nameKey: 'paper cups', unit: 'items', packageSize: null, expiryDate: null, quantity: 2, packageText: '100 cups', packageUnresolved: true, ...overrides });
    await assertSucceeds(setDoc(batch(member, 'pkg-cups'), cups()));
    await assertSucceeds(setDoc(batch(member, 'pkg-max'), cups({ packageText: 'x'.repeat(80) })));
    await assertFails(setDoc(batch(member, 'pkg-long'), cups({ packageText: 'x'.repeat(81) })));
    await assertFails(setDoc(batch(member, 'pkg-empty'), cups({ packageText: '' })));
    await assertFails(setDoc(batch(member, 'pkg-false'), cups({ packageUnresolved: false })));
    // Later edits (used one, a move, a legacy page's rename) are not refused because it carries them.
    await assertSucceeds(updateDoc(batch(member, 'pkg-cups'), { packages: increment(-1), updatedByUid: member.uid, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(batch(users.owner, 'pkg-cups'), { location: 'Fridge', updatedByUid: users.owner.uid, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(batch(member, 'pkg-cups'), { name: 'Party cups' }));
    await assertFails(updateDoc(batch(member, 'pkg-cups'), { packageText: 'x'.repeat(81), updatedByUid: member.uid, updatedAt: serverTimestamp() }));
    // The Pantry edit that gives it a real size removes the text and marker (saveBatch, editResolvesPackage).
    await assertSucceeds(updateDoc(batch(member, 'pkg-cups'), {
      unit: 'fl oz', packageSize: 8, quantity: 8, packageText: deleteField(), packageUnresolved: deleteField(), updatedByUid: member.uid, updatedAt: serverTimestamp(),
    }));
  });

  test('attribution: addedByUid is the creator and fixed; updatedByUid is the writer', async () => {
    await assertFails(setDoc(batch(users.member, 'forged'), v2(users.member, { addedByUid: users.owner.uid })));
    await assertFails(setDoc(batch(users.member, 'forged-2'), v2(users.member, { updatedByUid: users.owner.uid })));
    await assertFails(updateDoc(batch(users.member, 'owned'), { addedByUid: users.member.uid }));
    await assertFails(updateDoc(batch(users.member, 'owned'), { addedByUid: deleteField() }));
    await assertFails(updateDoc(batch(users.member, 'owned'), { packages: increment(1), updatedByUid: users.owner.uid }));
    await assertFails(updateDoc(batch(users.member, 'legacy-milk'), { addedByUid: users.member.uid }));
    await assertSucceeds(updateDoc(batch(users.member, 'owned'), { packages: increment(1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
  });

  test('a v2 update must leave the batch attributed to the writer at request time', async () => {
    const stamp = { updatedByUid: users.member.uid, updatedAt: serverTimestamp() };
    // A changed count under another member's updatedByUid and the old updatedAt is refused.
    await assertFails(updateDoc(batch(users.member, 'foreign'), { packages: increment(-1) }));
    await assertFails(updateDoc(batch(users.member, 'foreign'), { packages: increment(-1), updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(batch(users.member, 'foreign'), { packages: increment(-1), updatedByUid: users.member.uid }));
    // Removing the attribution is refused, alone or with a count change.
    await assertFails(updateDoc(batch(users.member, 'foreign'), { updatedByUid: deleteField() }));
    await assertFails(updateDoc(batch(users.member, 'foreign'), { updatedAt: deleteField(), packages: increment(-1), updatedByUid: users.member.uid }));
    await assertFails(updateDoc(batch(users.owner, 'foreign'), { packages: increment(-1), updatedByUid: deleteField(), updatedAt: serverTimestamp() }));
    // A v2 field on a batch without attribution yet needs it too.
    await assertFails(updateDoc(batch(users.member, 'owned'), { packages: increment(1) }));
    // With the writer and server time it is allowed.
    await assertSucceeds(updateDoc(batch(users.member, 'foreign'), { packages: increment(-1), ...stamp }));
    await assertSucceeds(updateDoc(batch(users.owner, 'foreign'), { location: 'Fridge', updatedByUid: users.owner.uid, updatedAt: serverTimestamp() }));
  });

  test('older pages keep working: legacy-only updates, on legacy and v2 batches', async () => {
    // Legacy document, legacy update (quantity increment and merge-save), no attribution.
    await assertSucceeds(updateDoc(batch(users.member, 'legacy-milk'), { quantity: increment(1) }));
    await assertSucceeds(setDoc(batch(users.member, 'legacy-milk'), {
      name: 'Whole milk', quantity: 2, unit: 'items', location: 'Fridge', expiryDate: null,
    }, { merge: true }));
    // An older page editing a v2 batch changes only legacy fields; packages and attribution stay.
    await assertSucceeds(updateDoc(batch(users.member, 'foreign'), { quantity: increment(1) }));
    await assertSucceeds(setDoc(batch(users.member, 'foreign'), {
      name: 'Rolled oats', quantity: 4, unit: 'items', location: 'Pantry', expiryDate: '2026-12-01T06:00:00.000Z',
    }, { merge: true }));
    // A legacy-looking update that also removes a field is not legacy-only.
    await assertFails(updateDoc(batch(users.member, 'foreign'), { quantity: 5, nameKey: deleteField() }));
    // Upgrading a legacy document to v2 needs the attribution.
    await assertFails(updateDoc(batch(users.member, 'legacy-milk'), { packages: 2, schemaVersion: 2 }));
    await assertSucceeds(updateDoc(batch(users.member, 'legacy-milk'), {
      packages: 2, schemaVersion: 2, updatedByUid: users.member.uid, updatedAt: serverTimestamp(),
    }));
  });

  test('pantry permissions: view to read, edit to write, delete to delete', async () => {
    await assertFails(getDoc(batch(users.denied, 'owned')));
    await assertFails(setDoc(batch(users.denied, 'denied'), v2(users.denied)));
    await assertFails(deleteDoc(batch(users.member, 'owned')));
    await assertSucceeds(deleteDoc(batch(users.owner, 'owned')));
  });
});

describe('content shapes: pantry (Pantry v2, stage S4a)', () => {
  const pantry = (user: Identity) => collection(dbFor(user), 'households', householdA, 'pantry-inventory');
  const batch = (user: Identity, id: string) => doc(pantry(user), id);
  // pantry-batches.ts pantryBatchFields + pantry-batch-writes.ts saveBatch (v2, dual-writing quantity)
  const v2 = (user: Identity, overrides: Record<string, unknown> = {}) => ({
    name: 'Rice', nameKey: 'rice', location: 'Pantry', unit: 'g', packages: 2, packageSize: 450, expiryDate: '2026-11-20',
    quantity: 450, schemaVersion: 2, addedByUid: user.uid, updatedByUid: user.uid, updatedAt: serverTimestamp(), ...overrides,
  });

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      // A legacy document (pre-v2 client): quantity and an ISO expiry of local midnight.
      await setDoc(doc(context.firestore(), 'households', householdA, 'pantry-inventory', 'legacy-milk'), {
        name: 'Milk', quantity: 2, unit: 'items', location: 'Fridge', expiryDate: '2026-11-14T06:00:00.000Z',
      });
      await setDoc(doc(context.firestore(), 'households', householdA, 'pantry-inventory', 'owned'), {
        name: 'Beans', nameKey: 'beans', quantity: 1, packages: 1, packageSize: null, unit: 'cans', location: 'Pantry',
        expiryDate: null, schemaVersion: 2, addedByUid: users.owner.uid,
      });
      // A v2 batch last written by the owner, some time ago.
      await setDoc(doc(context.firestore(), 'households', householdA, 'pantry-inventory', 'foreign'), {
        name: 'Oats', nameKey: 'oats', quantity: 3, packages: 3, packageSize: null, unit: 'items', location: 'Pantry',
        expiryDate: null, schemaVersion: 2, addedByUid: users.owner.uid, updatedByUid: users.owner.uid, updatedAt: now(),
      });
    });
  });

  test('v2 and legacy write shapes are accepted', async () => {
    await assertSucceeds(setDoc(batch(users.member, 'rice'), v2(users.member)));
    await assertSucceeds(setDoc(batch(users.member, 'undated'), v2(users.member, { expiryDate: null, packageSize: null, unit: 'items', quantity: 2 })));
    await assertSucceeds(setDoc(batch(users.member, 'scanned'), v2(users.member, { barcode: '012345678905' })));
    // Used one / +1 / Undo are increments; packages may reach exactly 0.
    await assertSucceeds(updateDoc(batch(users.member, 'rice'), { packages: increment(-1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(batch(users.member, 'rice'), { packages: increment(-1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(batch(users.member, 'rice'), { packages: increment(1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
    // Older pages: legacy create, quantity increment and merge-save with an ISO expiry.
    await assertSucceeds(setDoc(batch(users.member, 'old-create'), { name: 'Eggs', quantity: 1, unit: 'items', location: 'Fridge', expiryDate: null }));
    await assertSucceeds(updateDoc(batch(users.member, 'legacy-milk'), { quantity: increment(1) }));
    await assertSucceeds(setDoc(batch(users.member, 'legacy-milk'), {
      name: 'Milk', quantity: 3, unit: 'items', location: 'Fridge', expiryDate: '2026-11-15T06:00:00.000Z',
    }, { merge: true }));
    // A v2 client's first write to a legacy document upgrades it (absolute values).
    await assertSucceeds(updateDoc(batch(users.member, 'legacy-milk'), {
      name: 'Milk', nameKey: 'milk', location: 'Fridge', unit: 'items', packages: 2, packageSize: null, expiryDate: '2026-11-15',
      quantity: 2, schemaVersion: 2, updatedByUid: users.member.uid, updatedAt: serverTimestamp(),
    }));
    // Moving a batch.
    await assertSucceeds(updateDoc(batch(users.member, 'owned'), { location: 'Fridge', updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
  });

  test('pantry shapes and bounds are validated', async () => {
    const member = users.member;
    await assertFails(setDoc(batch(member, 'x1'), v2(member, { category: 'Dairy' })));
    await assertFails(setDoc(batch(member, 'x2'), v2(member, { packages: -1 })));
    await assertFails(setDoc(batch(member, 'x3'), v2(member, { packages: 10001 })));
    await assertFails(setDoc(batch(member, 'x4'), v2(member, { packages: '2' })));
    await assertFails(setDoc(batch(member, 'x5'), v2(member, { packageSize: 0 })));
    await assertFails(setDoc(batch(member, 'x6'), v2(member, { packageSize: 100001 })));
    await assertFails(setDoc(batch(member, 'x7'), v2(member, { unit: 'dozen' })));
    await assertFails(setDoc(batch(member, 'x8'), v2(member, { location: 'Garage' })));
    await assertFails(setDoc(batch(member, 'x9'), v2(member, { expiryDate: 'next friday' })));
    await assertFails(setDoc(batch(member, 'x10'), v2(member, { expiryDate: `2026-11-20T${'0'.repeat(40)}` })));
    await assertFails(setDoc(batch(member, 'x11'), v2(member, { schemaVersion: 3 })));
    await assertFails(setDoc(batch(member, 'x12'), v2(member, { name: '' })));
    await assertFails(setDoc(batch(member, 'x12b'), v2(member, { name: 'n'.repeat(121) })));
    await assertSucceeds(setDoc(batch(member, 'x12c'), v2(member, { name: 'n'.repeat(120) })));
    await assertFails(setDoc(batch(member, 'x13'), v2(member, { quantity: -1 })));
    await assertFails(setDoc(batch(member, 'x14'), v2(member, { updatedAt: new Date('2020-01-01') })));
    await assertFails(setDoc(batch(member, 'x15'), { quantity: 1, unit: 'items', location: 'Pantry' }));
    // A used-up batch cannot go below zero.
    await assertSucceeds(setDoc(batch(member, 'last'), v2(member, { packages: 1 })));
    await assertSucceeds(updateDoc(batch(member, 'last'), { packages: increment(-1), updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(batch(member, 'last'), { packages: increment(-1), updatedAt: serverTimestamp() }));
    // A legacy ISO expiry is still accepted in stage S4a.
    await assertSucceeds(setDoc(batch(member, 'iso'), v2(member, { expiryDate: '2026-11-20T06:00:00.000Z' })));
  });

  test('attribution: addedByUid is the creator and fixed; updatedByUid is the writer', async () => {
    await assertFails(setDoc(batch(users.member, 'forged'), v2(users.member, { addedByUid: users.owner.uid })));
    await assertFails(setDoc(batch(users.member, 'forged-2'), v2(users.member, { updatedByUid: users.owner.uid })));
    await assertFails(updateDoc(batch(users.member, 'owned'), { addedByUid: users.member.uid }));
    await assertFails(updateDoc(batch(users.member, 'owned'), { addedByUid: deleteField() }));
    await assertFails(updateDoc(batch(users.member, 'owned'), { packages: increment(1), updatedByUid: users.owner.uid }));
    await assertFails(updateDoc(batch(users.member, 'legacy-milk'), { addedByUid: users.member.uid }));
    await assertSucceeds(updateDoc(batch(users.member, 'owned'), { packages: increment(1), updatedByUid: users.member.uid, updatedAt: serverTimestamp() }));
  });

  test('a v2 update must leave the batch attributed to the writer at request time', async () => {
    const stamp = { updatedByUid: users.member.uid, updatedAt: serverTimestamp() };
    // A changed count under another member's updatedByUid and the old updatedAt is refused.
    await assertFails(updateDoc(batch(users.member, 'foreign'), { packages: increment(-1) }));
    await assertFails(updateDoc(batch(users.member, 'foreign'), { packages: increment(-1), updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(batch(users.member, 'foreign'), { packages: increment(-1), updatedByUid: users.member.uid }));
    // Removing the attribution is refused, alone or with a count change.
    await assertFails(updateDoc(batch(users.member, 'foreign'), { updatedByUid: deleteField() }));
    await assertFails(updateDoc(batch(users.member, 'foreign'), { updatedAt: deleteField(), packages: increment(-1), updatedByUid: users.member.uid }));
    await assertFails(updateDoc(batch(users.owner, 'foreign'), { packages: increment(-1), updatedByUid: deleteField(), updatedAt: serverTimestamp() }));
    // A v2 field on a batch without attribution yet needs it too.
    await assertFails(updateDoc(batch(users.member, 'owned'), { packages: increment(1) }));
    // With the writer and server time it is allowed.
    await assertSucceeds(updateDoc(batch(users.member, 'foreign'), { packages: increment(-1), ...stamp }));
    await assertSucceeds(updateDoc(batch(users.owner, 'foreign'), { location: 'Fridge', updatedByUid: users.owner.uid, updatedAt: serverTimestamp() }));
  });

  test('older pages keep working: legacy-only updates, on legacy and v2 batches', async () => {
    // Legacy document, legacy update (quantity increment and merge-save), no attribution.
    await assertSucceeds(updateDoc(batch(users.member, 'legacy-milk'), { quantity: increment(1) }));
    await assertSucceeds(setDoc(batch(users.member, 'legacy-milk'), {
      name: 'Whole milk', quantity: 2, unit: 'items', location: 'Fridge', expiryDate: null,
    }, { merge: true }));
    // An older page editing a v2 batch changes only legacy fields; packages and attribution stay.
    await assertSucceeds(updateDoc(batch(users.member, 'foreign'), { quantity: increment(1) }));
    await assertSucceeds(setDoc(batch(users.member, 'foreign'), {
      name: 'Rolled oats', quantity: 4, unit: 'items', location: 'Pantry', expiryDate: '2026-12-01T06:00:00.000Z',
    }, { merge: true }));
    // A legacy-looking update that also removes a field is not legacy-only.
    await assertFails(updateDoc(batch(users.member, 'foreign'), { quantity: 5, nameKey: deleteField() }));
    // Upgrading a legacy document to v2 needs the attribution.
    await assertFails(updateDoc(batch(users.member, 'legacy-milk'), { packages: 2, schemaVersion: 2 }));
    await assertSucceeds(updateDoc(batch(users.member, 'legacy-milk'), {
      packages: 2, schemaVersion: 2, updatedByUid: users.member.uid, updatedAt: serverTimestamp(),
    }));
  });

  test('pantry permissions: view to read, edit to write, delete to delete', async () => {
    await assertFails(getDoc(batch(users.denied, 'owned')));
    await assertFails(setDoc(batch(users.denied, 'denied'), v2(users.denied)));
    await assertFails(deleteDoc(batch(users.member, 'owned')));
    await assertSucceeds(deleteDoc(batch(users.owner, 'owned')));
  });
});

describe('content shapes: pet logs', () => {
  const logs = (user: Identity, kind: string) => collection(dbFor(user), 'households', householdA, 'pets', 'maple', kind);
  const log = (user: Identity, kind: string, id: string) => doc(logs(user, kind), id);
  const by = (user: Identity) => ({ loggedByUid: user.uid, loggedByName: 'Someone' });
  // Pre-operation feeding shape (clients before the shared feed operation): refused since rules stage R2.
  const legacyFeeding = (user: Identity) => ({ date: new Date(), cups: 1.5, foodAmountType: 'Cups', foodType: 'Dry', comments: '', ampm: 'AM', ...by(user) });
  // A feeding queued offline by the shared feed operation (feed-transaction.ts): no state write.
  const offlineFeeding = (user: Identity, overrides: Record<string, unknown> = {}) => ({
    ...legacyFeeding(user), loggedAt: serverTimestamp(), repeat: 'offline', clockSource: 'device', ...overrides,
  });
  const medication = (user: Identity) => ({ date: new Date().toISOString(), medication: 'Flea drops', dosage: '1 dose', notes: '', nextDueDate: '2026-09-01', ...by(user) });
  const care = (user: Identity) => ({ date: new Date().toISOString(), activity: 'Walk', notes: '', ...by(user) });

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'households', householdA, 'pets', 'maple'), { name: 'Maple', type: 'Dog' });
      await setDoc(doc(db, 'households', householdA, 'pets', 'maple', 'feeding-logs', '1'), {
        date: now(), cups: 1, foodAmountType: 'Cups', foodType: 'Dry', comments: '', ampm: 'AM',
      });
      await setDoc(doc(db, 'households', householdA, 'pets', 'maple', 'feeding-logs', 'signed'), {
        date: now(), cups: 1, foodAmountType: 'Cups', foodType: 'Dry', comments: '', ampm: 'PM',
        loggedByUid: users.member.uid, loggedByName: 'Member A', legacyMood: 'happy',
      });
    });
  });

  test('every current log write shape is accepted', async () => {
    await assertSucceeds(addDoc(logs(users.member, 'feeding-logs'), offlineFeeding(users.member)));
    await assertSucceeds(addDoc(logs(users.child, 'feeding-logs'), offlineFeeding(users.child)));
    await assertSucceeds(addDoc(logs(users.member, 'medication-logs'), medication(users.member)));
    const { nextDueDate: _due, ...noDue } = medication(users.member);
    void _due;
    await assertSucceeds(addDoc(logs(users.member, 'medication-logs'), noDue));
    await assertSucceeds(addDoc(logs(users.member, 'care-logs'), care(users.member)));
    // Medication and care entries from before "who logged it" are still accepted.
    await assertSucceeds(addDoc(logs(users.member, 'care-logs'), { date: new Date().toISOString(), activity: 'Brush', notes: '' }));
  });

  test('stage R2: feedings from before the shared feed operation are refused, and logs are never overwritten', async () => {
    // Pre-operation shapes (no loggedAt, no repeat, or no logger) and count + 1 ids.
    await assertFails(addDoc(logs(users.member, 'feeding-logs'), legacyFeeding(users.member)));
    const legacy = { cups: 1, foodAmountType: 'Cups', foodType: 'Wet', comments: '', date: new Date(), ampm: 'PM' };
    await assertFails(setDoc(log(users.member, 'feeding-logs', '2'), legacy));
    await assertFails(setDoc(log(users.member, 'feeding-logs', '1'), legacy));
    // Existing entries are not edited (the only update is a time correction).
    await assertFails(updateDoc(log(users.member, 'feeding-logs', 'signed'), { comments: 'Ate half' }));
    await assertFails(updateDoc(log(users.owner, 'feeding-logs', '1'), { cups: 2 }));
  });

  test('loggedByUid must be the writer and cannot change afterwards', async () => {
    await assertFails(addDoc(logs(users.member, 'feeding-logs'), offlineFeeding(users.child)));
    const { loggedByUid: _uid, ...unsigned } = offlineFeeding(users.member);
    void _uid;
    await assertFails(addDoc(logs(users.member, 'feeding-logs'), unsigned));
    await assertFails(addDoc(logs(users.member, 'medication-logs'), medication(users.owner)));
    await assertFails(addDoc(logs(users.member, 'care-logs'), care(users.child)));
    await assertFails(addDoc(logs(users.member, 'care-logs'), { date: new Date().toISOString(), activity: 'Walk', notes: '', loggedByName: 'Forged' }));
    await assertFails(updateDoc(log(users.owner, 'feeding-logs', 'signed'), { loggedByUid: users.owner.uid }));
    await assertFails(updateDoc(log(users.member, 'feeding-logs', 'signed'), { loggedByName: 'Someone else' }));
    await assertFails(updateDoc(log(users.member, 'feeding-logs', 'signed'), { loggedByUid: deleteField() }));
  });

  test('log shapes are validated', async () => {
    await assertFails(addDoc(logs(users.member, 'feeding-logs'), offlineFeeding(users.member, { treats: 3 })));
    await assertFails(addDoc(logs(users.member, 'feeding-logs'), offlineFeeding(users.member, { cups: 'one' })));
    await assertFails(addDoc(logs(users.member, 'feeding-logs'), offlineFeeding(users.member, { ampm: 'noon' })));
    await assertFails(addDoc(logs(users.member, 'feeding-logs'), offlineFeeding(users.member, { comments: 'x'.repeat(2001) })));
    await assertFails(addDoc(logs(users.member, 'medication-logs'), { ...medication(users.member), medication: 'x'.repeat(201) }));
    await assertFails(addDoc(logs(users.member, 'medication-logs'), { ...medication(users.member), refill: true }));
    await assertFails(addDoc(logs(users.member, 'care-logs'), { ...care(users.member), activity: 5 }));
    await assertFails(addDoc(logs(users.member, 'care-logs'), { ...care(users.member), notes: 'x'.repeat(2001) }));
  });

  describe('care entries: the author may delete their own for 10 minutes after loggedAt (review B1)', () => {
    const minutesAgo = (minutes: number) => Timestamp.fromMillis(Date.now() - minutes * 60_000);
    beforeEach(async () => {
      await environment.withSecurityRulesDisabled(async context => {
        const db = context.firestore();
        const entry = (id: string, data: Record<string, unknown>) => setDoc(doc(db, 'households', householdA, 'pets', 'maple', 'care-logs', id), data);
        await entry('mine-recent', { ...care(users.member), loggedAt: minutesAgo(2) });
        await entry('mine-stale', { ...care(users.member), loggedAt: minutesAgo(11) });
        await entry('mine-legacy', care(users.member));
        await entry('child-recent', { ...care(users.child), loggedAt: minutesAgo(1) });
      });
    });

    test('a new entry carries loggedAt at server time; its author (member or child) may delete it', async () => {
      const mine = await addDoc(logs(users.member, 'care-logs'), { ...care(users.member), loggedAt: serverTimestamp() });
      await assertSucceeds(deleteDoc(log(users.member, 'care-logs', mine.id)));
      const childs = await addDoc(logs(users.child, 'care-logs'), { ...care(users.child), loggedAt: serverTimestamp() });
      await assertSucceeds(deleteDoc(log(users.child, 'care-logs', childs.id)));
      await assertSucceeds(deleteDoc(log(users.member, 'care-logs', 'mine-recent')));
      await assertSucceeds(deleteDoc(log(users.child, 'care-logs', 'child-recent')));
    });

    test('after 10 minutes, without loggedAt, or someone else\'s entry: pets.deleteLogs only', async () => {
      await assertFails(deleteDoc(log(users.member, 'care-logs', 'mine-stale')));
      await assertFails(deleteDoc(log(users.member, 'care-logs', 'mine-legacy')));
      // Another member's entry inside its window: refused to a member and to a child.
      await assertFails(deleteDoc(log(users.child, 'care-logs', 'mine-recent')));
      await assertFails(deleteDoc(log(users.member, 'care-logs', 'child-recent')));
      // A guest, another household's owner, a stranger: refused.
      await assertFails(deleteDoc(log(users.guest, 'care-logs', 'mine-recent')));
      await assertFails(deleteDoc(log(users.ownerB, 'care-logs', 'mine-recent')));
      await assertFails(deleteDoc(log(users.stranger, 'care-logs', 'mine-recent')));
      // pets.deleteLogs (owner) deletes any entry.
      await assertSucceeds(deleteDoc(log(users.owner, 'care-logs', 'mine-stale')));
      await assertSucceeds(deleteDoc(log(users.owner, 'care-logs', 'mine-legacy')));
    });

    test('loggedAt cannot be chosen on create or changed afterwards (it would stretch the window)', async () => {
      await assertFails(addDoc(logs(users.member, 'care-logs'), { ...care(users.member), loggedAt: inMinutes(5) }));
      await assertFails(addDoc(logs(users.member, 'care-logs'), { ...care(users.member), loggedAt: minutesAgo(1) }));
      await assertFails(addDoc(logs(users.member, 'care-logs'), { ...care(users.member), loggedAt: new Date().toISOString() }));
      await assertFails(updateDoc(log(users.member, 'care-logs', 'mine-stale'), { loggedAt: serverTimestamp() }));
      await assertFails(updateDoc(log(users.member, 'care-logs', 'mine-stale'), { loggedAt: inMinutes(60) }));
      await assertFails(updateDoc(log(users.member, 'care-logs', 'mine-recent'), { loggedAt: deleteField() }));
      await assertFails(updateDoc(log(users.member, 'care-logs', 'mine-legacy'), { loggedAt: serverTimestamp() }));
      // Other edits keep it.
      await assertSucceeds(updateDoc(log(users.member, 'care-logs', 'mine-stale'), { notes: 'Long walk' }));
      // A cached older client (no loggedAt) still adds entries.
      await assertSucceeds(addDoc(logs(users.member, 'care-logs'), care(users.member)));
    });
  });
});

describe('feeding state and the shared feed operation (PE-23, PE-2)', () => {
  // One Firestore instance per user, so a batch never mixes references from two instances.
  let instances = new Map<string, ReturnType<typeof dbFor>>();
  const dbOf = (user: Identity) => {
    if (!instances.has(user.uid)) instances.set(user.uid, dbFor(user));
    return instances.get(user.uid)!;
  };
  const petPath = ['households', householdA, 'pets', 'rex'] as const;
  const logs = (user: Identity, household = householdA) => collection(dbOf(user), 'households', household, 'pets', 'rex', 'feeding-logs');
  const log = (user: Identity, id: string, household = householdA) => doc(logs(user, household), id);
  const state = (user: Identity, household = householdA, id = 'current') =>
    doc(dbOf(user), 'households', household, 'pets', 'rex', 'feeding-state', id);
  const minutesAgo = (minutes: number) => Timestamp.fromMillis(Date.now() - minutes * 60_000);
  // src/lib/pets/feed-transaction.ts runFeed (online): server times, signed. The seeded
  // state's latest feed is 2 minutes old, so a live feed here is a confirmed repeat,
  // bound to that feed ("Feed again?" answered for it).
  // An override of `undefined` leaves the field out.
  const defined = (data: Record<string, unknown>) => Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
  const liveFeeding = (user: Identity, overrides: Record<string, unknown> = {}) => defined({
    date: serverTimestamp(), loggedAt: serverTimestamp(), cups: 1, foodAmountType: 'Cups', foodType: 'Dry',
    comments: '', ampm: 'AM', loggedByUid: user.uid, loggedByName: 'Someone', repeat: 'confirmed', confirmOf: 'recent', ...overrides,
  });
  // A feeding queued offline (no state write).
  const offlineFeeding = (user: Identity, overrides: Record<string, unknown> = {}) => defined({
    date: new Date(), loggedAt: serverTimestamp(), cups: 1, foodAmountType: 'Cups', foodType: 'Dry',
    comments: '', ampm: 'AM', loggedByUid: user.uid, loggedByName: 'Someone', repeat: 'offline', clockSource: 'device', ...overrides,
  });
  const stateFor = (user: Identity, logId: string, overrides: Record<string, unknown> = {}) => ({
    lastLogId: logId, lastFedAt: serverTimestamp(), lastFedByUid: user.uid, lastFedByName: 'Someone',
    day: '2026-11-10', countOnDay: 2, prev: null, ...overrides,
  });
  const previous = {
    lastLogId: 'older', lastFedAt: Timestamp.fromDate(new Date('2026-11-10T08:00:00.000Z')),
    lastFedByUid: users.child.uid, lastFedByName: 'Child', day: '2026-11-10', countOnDay: 1,
  };
  // The seeded state's six fields (its exact copy is the only valid `prev` for the next feed).
  let current: Record<string, unknown> = {};
  const STATE_FIELDS = ['lastLogId', 'lastFedAt', 'lastFedByUid', 'lastFedByName', 'day', 'countOnDay'];
  // What feed-transaction.ts previousOf() writes: the stored state's six fields, read back.
  const replacedState = async (user: Identity) => {
    const data = (await getDoc(state(user))).data() ?? {};
    return Object.fromEntries(STATE_FIELDS.map(field => [field, data[field] ?? null]));
  };
  const feedBatch = (user: Identity, stateData: (logId: string) => Record<string, unknown>, logOverrides: Record<string, unknown> = {}, id?: string) => {
    const batch = writeBatch(dbOf(user));
    const ref = id ? log(user, id) : doc(logs(user));
    batch.set(ref, liveFeeding(user, logOverrides));
    batch.set(state(user), stateData(ref.id));
    return batch;
  };
  const seedState = async (data: Record<string, unknown>) => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), ...petPath, 'feeding-state', 'current'), data);
    });
  };

  beforeEach(async () => {
    instances = new Map();
    current = {
      lastLogId: 'recent', lastFedAt: minutesAgo(2), lastFedByUid: users.member.uid, lastFedByName: 'Member',
      day: '2026-11-10', countOnDay: 1,
    };
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, ...petPath), { name: 'Rex', type: 'Dog', feedingsPerDay: 2 });
      await setDoc(doc(db, ...petPath, 'feeding-logs', 'older'), {
        date: previous.lastFedAt, cups: 1, foodAmountType: 'Cups', foodType: 'Dry', comments: '', ampm: 'AM',
        loggedByUid: users.child.uid, loggedByName: 'Child',
      });
      // The member's feed from 2 minutes ago (inside the 10-minute window) and one from 11 minutes ago.
      await setDoc(doc(db, ...petPath, 'feeding-logs', 'recent'), {
        date: current.lastFedAt, loggedAt: current.lastFedAt, cups: 1, foodAmountType: 'Cups', foodType: 'Dry', comments: '',
        ampm: 'AM', loggedByUid: users.member.uid, loggedByName: 'Member', repeat: 'none',
      });
      await setDoc(doc(db, ...petPath, 'feeding-logs', 'stale'), {
        date: minutesAgo(11), loggedAt: minutesAgo(11), cups: 1, foodAmountType: 'Cups', foodType: 'Dry', comments: '',
        ampm: 'AM', loggedByUid: users.member.uid, loggedByName: 'Member', repeat: 'none',
      });
      await setDoc(doc(db, ...petPath, 'feeding-state', 'current'), { ...current, prev: previous });
    });
  });

  test('a feed writes the log and the state together; members and children may', async () => {
    for (const user of [users.member, users.child]) {
      const prev = await replacedState(user);
      // Each "Feed again?" is answered for the latest feed at that moment.
      await assertSucceeds(feedBatch(user, logId => stateFor(user, logId, { prev }), { confirmOf: prev.lastLogId }).commit());
    }
    // The first feed of a pet without state has no prev (and nothing to repeat).
    await environment.withSecurityRulesDisabled(async context => {
      await deleteDoc(doc(context.firestore(), ...petPath, 'feeding-state', 'current'));
    });
    await assertSucceeds(feedBatch(users.member, logId => stateFor(users.member, logId, { countOnDay: 1 }), { repeat: 'none', confirmOf: undefined }).commit());
    // Readable with pets.view (guest), not by another household.
    await assertSucceeds(getDoc(state(users.guest)));
    await assertFails(getDoc(state(users.ownerB)));
  });

  test('state writes are validated and paired with an existing log', async () => {
    const member = users.member;
    const write = async (data: Record<string, unknown>, logData: Record<string, unknown> | null = liveFeeding(member), id = 'current') => {
      const db = dbOf(member);
      const ref = doc(logs(member));
      const batch = writeBatch(db);
      if (logData) batch.set(ref, logData);
      batch.set(state(member, householdA, id), { ...stateFor(member, ref.id, { prev: current }), ...data });
      return batch.commit();
    };
    await assertSucceeds(write({}));
    await seedState({ ...current, prev: previous });
    await assertFails(write({}, null)); // no log behind it
    await assertFails(write({ lastLogId: 'older' }, null)); // someone else's log
    await assertFails(write({ countOnDay: -1 }));
    await assertFails(write({ countOnDay: 1.5 }));
    await assertFails(write({ day: 'today' }));
    await assertFails(write({ mood: 'happy' }));
    await assertFails(write({ prev: { ...previous, extra: true } }));
    await assertFails(write({}, liveFeeding(member), 'other'));
    // Stage R2: the latest feed's time is its log's time (an older time would skip the next "Feed again?").
    await assertFails(write({ lastFedAt: minutesAgo(200) }));
    // A guest (pets.view only) and another household cannot write.
    const guestBatch = writeBatch(dbOf(users.guest));
    guestBatch.set(state(users.guest), stateFor(users.guest, 'recent'));
    await assertFails(guestBatch.commit());
    await assertFails(setDoc(state(users.ownerB, householdB), stateFor(users.ownerB, 'recent')));
    await assertFails(deleteDoc(state(users.owner)));
  });

  test('a forged lastFedByUid is refused', async () => {
    const db = dbOf(users.member);
    const ref = doc(logs(users.member));
    const batch = writeBatch(db);
    batch.set(ref, liveFeeding(users.member));
    batch.set(state(users.member), stateFor(users.child, ref.id, { prev: current }));
    await assertFails(batch.commit());
    // A log signed by someone else cannot be created either.
    await assertFails(feedBatch(users.member, logId => stateFor(users.member, logId, { prev: current }), { loggedByUid: users.child.uid }).commit());
  });

  test('the state names real feedings: each at its own time, author and name (no fabricated previous feed)', async () => {
    const member = users.member;
    // prev names "recent", but with a fabricated author or time: refused.
    await assertFails(feedBatch(member, logId => stateFor(member, logId, {
      prev: { ...current, lastFedByUid: users.child.uid, lastFedByName: 'Child' },
    })).commit());
    await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: { ...current, lastFedAt: minutesAgo(1) } })).commit());
    // prev naming a log that does not exist, or the latest feed itself: refused.
    await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: { ...current, lastLogId: 'missing' } })).commit());
    await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: { lastLogId: logId, lastFedAt: serverTimestamp(), lastFedByUid: member.uid, lastFedByName: 'Someone' } })).commit());
    // The real previous feed, or none, is accepted; Undo then names the surviving feed at its own time.
    const batch = writeBatch(dbOf(member));
    const ref = doc(logs(member));
    batch.set(ref, liveFeeding(member));
    batch.set(state(member), stateFor(member, ref.id, { prev: current }));
    await assertSucceeds(batch.commit());
    const undo = writeBatch(dbOf(member));
    undo.delete(log(member, ref.id));
    undo.set(state(member), { ...current, prev: { ...previous } });
    await assertSucceeds(undo.commit());
  });

  test('the latest feed only moves back in time when the feed it named is gone or was corrected', async () => {
    // "older" is a real feed, but "recent" (the latest) still exists unchanged: naming "older" is refused.
    await assertFails(setDoc(state(users.member), { ...previous, prev: null }));
    await assertFails(updateDoc(state(users.member), { lastLogId: 'older', lastFedAt: previous.lastFedAt, lastFedByUid: users.child.uid, lastFedByName: 'Child' }));
    // Count-only and previous-feed changes are fine; so is clearing prev.
    await assertSucceeds(updateDoc(state(users.member), { countOnDay: 0 }));
    await assertSucceeds(updateDoc(state(users.member), { prev: null }));
    // Moving forward to a newer feed (one that synced from offline) is fine.
    const synced = await addDoc(logs(users.child), offlineFeeding(users.child, { date: minutesAgo(1) }));
    const syncedData = (await getDoc(log(users.child, synced.id))).data()!;
    await assertSucceeds(updateDoc(state(users.member), {
      lastLogId: synced.id, lastFedAt: syncedData.date, lastFedByUid: users.child.uid, lastFedByName: 'Someone',
      prev: { lastLogId: 'recent', lastFedAt: current.lastFedAt, lastFedByUid: users.member.uid, lastFedByName: 'Member' },
    }));
  });

  test('deleting the latest feed: the state names a surviving feed at its own time, or nothing', async () => {
    // Restoring a feed whose log is gone is refused; naming the surviving one, or clearing, is accepted.
    await environment.withSecurityRulesDisabled(async context => {
      await deleteDoc(doc(context.firestore(), ...petPath, 'feeding-logs', 'older'));
    });
    const restoreGone = writeBatch(dbOf(users.member));
    restoreGone.delete(log(users.member, 'recent'));
    restoreGone.set(state(users.member), { ...previous, countOnDay: 0, prev: null });
    await assertFails(restoreGone.commit());
    const stale = (await getDoc(log(users.member, 'stale'))).data()!;
    const toStale = writeBatch(dbOf(users.member));
    toStale.delete(log(users.member, 'recent'));
    toStale.set(state(users.member), { lastLogId: 'stale', lastFedAt: stale.date, lastFedByUid: users.member.uid, lastFedByName: 'Member', day: '2026-11-10', countOnDay: 1, prev: null });
    await assertSucceeds(toStale.commit());
  });

  test('a corrected previous feed comes back at its corrected time, never its old one (feed A, feed B, correct A, undo B)', async () => {
    // State: latest "recent" (B), previous "older" (A). A is corrected to 01:00 by the owner.
    const corrected = Timestamp.fromDate(new Date('2026-11-10T07:00:00.000Z'));
    const correct = writeBatch(dbOf(users.owner));
    correct.update(log(users.owner, 'older'), {
      date: corrected, originalDate: previous.lastFedAt, dateCorrectedAt: serverTimestamp(), dateCorrectedByUid: users.owner.uid, dateCorrectedByName: 'Owner',
    });
    // Keeping the old time of A as prev is refused; its corrected time is accepted.
    correct.update(state(users.owner), { prev: { ...previous } });
    await assertFails(correct.commit());
    const correct2 = writeBatch(dbOf(users.owner));
    correct2.update(log(users.owner, 'older'), {
      date: corrected, originalDate: previous.lastFedAt, dateCorrectedAt: serverTimestamp(), dateCorrectedByUid: users.owner.uid, dateCorrectedByName: 'Owner',
    });
    correct2.update(state(users.owner), { prev: { ...previous, lastFedAt: corrected } });
    await assertSucceeds(correct2.commit());
    // Undo B: naming A at its old time is refused, at its corrected time accepted.
    const old = writeBatch(dbOf(users.member));
    old.delete(log(users.member, 'recent'));
    old.set(state(users.member), { ...previous, countOnDay: 0, prev: null });
    await assertFails(old.commit());
    const fresh = writeBatch(dbOf(users.member));
    fresh.delete(log(users.member, 'recent'));
    fresh.set(state(users.member), { ...previous, lastFedAt: corrected, countOnDay: 0, prev: null });
    await assertSucceeds(fresh.commit());
  });

  test('the author may delete their own feeding for 10 minutes; others need pets.deleteLogs', async () => {
    // Just logged (queued offline, then synced), then deleted by its author (a member without pets.deleteLogs).
    const ref = await addDoc(logs(users.member), offlineFeeding(users.member));
    await assertSucceeds(deleteDoc(log(users.member, ref.id)));
    await assertSucceeds(deleteDoc(log(users.member, 'recent')));
    // After 10 minutes, refused.
    await assertFails(deleteDoc(log(users.member, 'stale')));
    // Someone else's feeding, or one without loggedAt (legacy), is refused to a member.
    await assertFails(deleteDoc(log(users.child, 'stale')));
    await assertFails(deleteDoc(log(users.member, 'older')));
    // A guest cannot; another household cannot; pets.deleteLogs (owner) can delete any.
    await assertFails(deleteDoc(log(users.guest, 'stale')));
    await assertFails(deleteDoc(log(users.ownerB, 'stale')));
    await assertSucceeds(deleteDoc(log(users.owner, 'stale')));
  });

  describe('stage R2: the check, its confirmation and server time are enforced (PE-23f/g/h)', () => {
    test('a live feed inside 90 minutes without a confirmation is refused (the check cannot be skipped)', async () => {
      const member = users.member;
      await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: current }), { repeat: 'none', confirmOf: undefined }).commit());
      // A live log without the paired state write is refused too.
      await assertFails(addDoc(logs(member), liveFeeding(member)));
      await assertFails(addDoc(logs(member), liveFeeding(member, { repeat: 'none', confirmOf: undefined })));
      // Confirmed, bound to the latest feed: accepted.
      await assertSucceeds(feedBatch(member, logId => stateFor(member, logId, { prev: current })).commit());
    });

    test('a stale confirmation (asked before a newer feed) is refused; one bound to a newer synced feed is accepted', async () => {
      const member = users.member;
      // Answered for the older feed, but "recent" came since: refused.
      await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: current }), { confirmOf: 'older' }).commit());
      // No confirmation named at all: refused.
      await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: current }), { confirmOf: null }).commit());
      // A feed queued offline synced after the state was written is newer than the state's latest:
      // a confirmation for it is current.
      const synced = await addDoc(logs(users.child), offlineFeeding(users.child));
      await assertSucceeds(feedBatch(member, logId => stateFor(member, logId, { prev: current }), { confirmOf: synced.id }).commit());
    });

    test('the confirmation follows effective time: a log corrected to be the newest is current', async () => {
      // "stale" was saved 11 minutes ago and corrected to 1 minute ago: it is now newer than the state's
      // latest feed ("recent", 2 minutes ago), so the client names it, and the rule agrees.
      await environment.withSecurityRulesDisabled(async context => {
        await updateDoc(doc(context.firestore(), ...petPath, 'feeding-logs', 'stale'), {
          date: minutesAgo(1), originalDate: minutesAgo(11), dateCorrectedAt: minutesAgo(1), dateCorrectedByUid: users.owner.uid,
        });
      });
      await assertSucceeds(feedBatch(users.member, logId => stateFor(users.member, logId, { prev: current }), { confirmOf: 'stale' }).commit());
    });

    test('a feeding saved recently but eating earlier than the latest feed is a stale confirmation', async () => {
      // Synced from offline just now (loggedAt now), but the pet ate 30 minutes ago: older than "recent".
      const synced = await addDoc(logs(users.child), offlineFeeding(users.child, { date: minutesAgo(30) }));
      await assertFails(feedBatch(users.member, logId => stateFor(users.member, logId, { prev: current }), { confirmOf: synced.id }).commit());
    });

    test('older than 90 minutes: a plain feed passes until the day is complete', async () => {
      const member = users.member;
      const old = { ...current, lastFedAt: minutesAgo(200) };
      await environment.withSecurityRulesDisabled(async context => {
        await updateDoc(doc(context.firestore(), ...petPath, 'feeding-logs', 'recent'), { date: old.lastFedAt });
      });
      await seedState({ ...old, prev: previous });
      // The second of two planned feedings: accepted without asking.
      await assertSucceeds(feedBatch(member, logId => stateFor(member, logId, { prev: old, countOnDay: 2 }), { repeat: 'none', confirmOf: undefined }).commit());
      // A third on the same day (still over 90 minutes after the latest) needs "Feed again?".
      await seedState({ ...old, countOnDay: 2, prev: previous });
      const complete = { ...old, countOnDay: 2 };
      await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: complete, countOnDay: 3 }), { repeat: 'none', confirmOf: undefined }).commit());
      await assertSucceeds(feedBatch(member, logId => stateFor(member, logId, { prev: complete, countOnDay: 3 })).commit());
    });

    test('a latest feed whose log was deleted (offline) is not a feed to repeat', async () => {
      await environment.withSecurityRulesDisabled(async context => {
        await deleteDoc(doc(context.firestore(), ...petPath, 'feeding-logs', 'recent'));
      });
      // The derived previous feed is a surviving one (none named here).
      await assertSucceeds(feedBatch(users.member, logId => stateFor(users.member, logId, { prev: null }), { repeat: 'none', confirmOf: undefined }).commit());
    });

    test('server time: a live feed with a chosen date, or a device time far ahead, is refused', async () => {
      const member = users.member;
      await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: current, lastFedAt: inMinutes(5) }), { date: inMinutes(5) }).commit());
      await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: current, lastFedAt: minutesAgo(1) }), { date: minutesAgo(1) }).commit());
      // Offline and backdated entries carry the device clock: up to the 12-hour skew allowance.
      await assertSucceeds(addDoc(logs(member), offlineFeeding(member, { date: inMinutes(60) })));
      await assertFails(addDoc(logs(member), offlineFeeding(member, { date: inMinutes(13 * 60) })));
      await assertFails(addDoc(logs(member), offlineFeeding(member, { clockSource: undefined })));
      const backdated = { repeat: 'none', clockSource: undefined, backdated: true };
      await assertSucceeds(addDoc(logs(member), offlineFeeding(member, { ...backdated, date: minutesAgo(300) })));
      await assertFails(addDoc(logs(member), offlineFeeding(member, { ...backdated, date: inMinutes(13 * 60) })));
      // A chosen loggedAt (it would stretch the author's delete window) is refused.
      await assertFails(addDoc(logs(member), offlineFeeding(member, { loggedAt: inMinutes(5) })));
      await assertFails(updateDoc(log(member, 'recent'), { loggedAt: serverTimestamp() }));
      // Correction fields cannot be set on a new feeding.
      await assertFails(addDoc(logs(member), offlineFeeding(member, { originalDate: minutesAgo(5) })));
    });

    test('an id is used once: writing a feeding over an existing one is refused (one press, one feeding)', async () => {
      const member = users.member;
      await assertSucceeds(setDoc(log(member, 'press-0001'), offlineFeeding(member)));
      await assertFails(setDoc(log(member, 'press-0001'), offlineFeeding(member)));
      await assertFails(setDoc(log(member, 'recent'), offlineFeeding(member)));
      // A live feed reusing an existing id, with its state write: refused.
      await assertFails(feedBatch(member, logId => stateFor(member, logId, { prev: current }), {}, 'stale').commit());
    });

    test('roles and households: a guest, another household or a signed-out caller cannot feed', async () => {
      await assertFails(addDoc(logs(users.guest), offlineFeeding(users.guest)));
      await assertFails(addDoc(collection(dbOf(users.ownerB), 'households', householdA, 'pets', 'rex', 'feeding-logs'), offlineFeeding(users.ownerB)));
      const anonymous = environment.unauthenticatedContext().firestore();
      await assertFails(addDoc(collection(anonymous, 'households', householdA, 'pets', 'rex', 'feeding-logs'), offlineFeeding(users.member)));
    });
  });

  describe('correcting a feeding time (PE-5e)', () => {
    const correction = (user: Identity, date: Timestamp, from: unknown, overrides: Record<string, unknown> = {}) => ({
      date, originalDate: from, dateCorrectedAt: serverTimestamp(), dateCorrectedByUid: user.uid, dateCorrectedByName: 'Someone', ...overrides,
    });

    test('the author may correct within 10 minutes; pets.deleteLogs at any time; loggedAt never changes', async () => {
      const recent = (await getDoc(log(users.member, 'recent'))).data()!;
      await assertSucceeds(updateDoc(log(users.member, 'recent'), correction(users.member, minutesAgo(30), recent.date)));
      // A second correction keeps the first original time.
      await assertFails(updateDoc(log(users.member, 'recent'), correction(users.member, minutesAgo(40), minutesAgo(30))));
      await assertSucceeds(updateDoc(log(users.member, 'recent'), correction(users.member, minutesAgo(40), recent.date)));
      // After 10 minutes the author cannot; the owner (pets.deleteLogs) can.
      const stale = (await getDoc(log(users.member, 'stale'))).data()!;
      await assertFails(updateDoc(log(users.member, 'stale'), correction(users.member, minutesAgo(20), stale.date)));
      await assertSucceeds(updateDoc(log(users.owner, 'stale'), correction(users.owner, minutesAgo(20), stale.date)));
      // Legacy entries without loggedAt: only pets.deleteLogs.
      const older = (await getDoc(log(users.owner, 'older'))).data()!;
      await assertFails(updateDoc(log(users.child, 'older'), correction(users.child, minutesAgo(600), older.date)));
      await assertSucceeds(updateDoc(log(users.owner, 'older'), correction(users.owner, minutesAgo(600), older.date)));
    });

    test('a correction into the future, a forged corrector, a wrong original or any other change is refused', async () => {
      const recent = (await getDoc(log(users.member, 'recent'))).data()!;
      await assertFails(updateDoc(log(users.member, 'recent'), correction(users.member, inMinutes(13 * 60), recent.date)));
      await assertFails(updateDoc(log(users.member, 'recent'), correction(users.member, minutesAgo(30), recent.date, { dateCorrectedByUid: users.owner.uid })));
      await assertFails(updateDoc(log(users.member, 'recent'), correction(users.member, minutesAgo(30), minutesAgo(90))));
      await assertFails(updateDoc(log(users.member, 'recent'), correction(users.member, minutesAgo(30), recent.date, { dateCorrectedAt: minutesAgo(1) })));
      await assertFails(updateDoc(log(users.member, 'recent'), correction(users.member, minutesAgo(30), recent.date, { cups: 3 })));
      await assertFails(updateDoc(log(users.member, 'recent'), correction(users.member, minutesAgo(30), recent.date, { loggedAt: serverTimestamp() })));
      // Someone else's entry within its 10 minutes (a member without pets.deleteLogs), a guest, another household.
      await assertFails(updateDoc(log(users.child, 'recent'), correction(users.child, minutesAgo(30), recent.date)));
      await assertFails(updateDoc(log(users.guest, 'recent'), correction(users.guest, minutesAgo(30), recent.date)));
      await assertFails(updateDoc(doc(dbOf(users.ownerB), ...petPath, 'feeding-logs', 'recent'), correction(users.ownerB, minutesAgo(30), recent.date)));
    });

    test('the state follows a corrected latest feed only to that log’s new time', async () => {
      const recent = (await getDoc(log(users.member, 'recent'))).data()!;
      const corrected = minutesAgo(30);
      const wrong = writeBatch(dbOf(users.member));
      wrong.update(log(users.member, 'recent'), correction(users.member, corrected, recent.date));
      wrong.update(state(users.member), { lastFedAt: minutesAgo(300) });
      await assertFails(wrong.commit());
      const right = writeBatch(dbOf(users.member));
      right.update(log(users.member, 'recent'), correction(users.member, corrected, recent.date));
      right.update(state(users.member), { lastFedAt: corrected, countOnDay: 1 });
      await assertSucceeds(right.commit());
      // Moving the latest feed's time without correcting its log is refused.
      await assertFails(updateDoc(state(users.member), { lastFedAt: minutesAgo(500) }));
    });
  });
});

describe('content shapes: maintenance', () => {
  const col = (user: Identity, name: string) => collection(dbFor(user), 'households', householdA, name);
  const ref = (user: Identity, name: string, id: string) => doc(col(user, name), id);
  const nowIso = '2026-08-01T12:00:00.000Z';
  // Shapes older pages wrote (handleSaveLog after cleanForFirestore, applyScheduleCompletion; now server actions,
  // M1) and the palette still writes offline (quick-add-writes.ts quickMaintenanceLog; online it uses the server action); offline queues can still replay them.
  const formLog = (overrides: Record<string, unknown> = {}) => ({
    householdId: householdA, targetType: 'vehicle', vehicleId: 'car', title: 'Oil change', item: 'Oil change',
    date: '2026-08-01', type: 'routine', notes: 'Synthetic', cost: 79.99, partsUsed: 'Filter', serviceProvider: 'Shop',
    mileage: 42000, createdAt: nowIso, updatedAt: nowIso, ...overrides,
  });
  const asset = (overrides: Record<string, unknown> = {}) => ({
    householdId: householdA, name: 'Furnace', category: 'HVAC', location: 'Basement', brand: 'Acme', model: 'X1',
    serialNumber: 'SN', purchaseDate: '2020-01-01', purchasePrice: 3000, warrantyExpiration: '2030-01-01',
    warrantyProvider: 'Acme', status: 'active', notes: '',
    schedules: [{ id: 's1', mode: 'scheduled', scheduleName: 'Filter', frequencyType: 'months', intervalValue: 3, nextDueDate: '2026-09-01' }],
    createdAt: nowIso, updatedAt: nowIso, ...overrides,
  });
  const vehicle = (overrides: Record<string, unknown> = {}) => ({
    householdId: householdA, nickname: 'Car', year: 2019, make: 'Make', model: 'Model', trim: 'LX', vin: 'VIN',
    licensePlate: 'ABC', currentMileage: 42000, purchaseDate: '2019-05-01', purchasePrice: 20000,
    insuranceProvider: 'Ins', registrationExpiration: '2027-01-01', inspectionExpiration: '2027-01-01',
    status: 'active', notes: '', serviceSchedules: [{ id: 'v1', serviceName: 'Oil', intervalMiles: 5000 }],
    createdAt: nowIso, updatedAt: nowIso, ...overrides,
  });

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      // The first release's log shape (item, notes, date) plus an unknown legacy field.
      await setDoc(doc(db, 'households', householdA, 'maintenance', 'legacy'), {
        item: 'Gutter clean', notes: 'Old', date: '2025-06-01T00:00:00.000Z', vendorRef: 'v-1',
      });
      await setDoc(doc(db, 'households', householdA, 'home-assets', 'furnace'), { ...asset(), legacyTag: 'x' });
      await setDoc(doc(db, 'households', householdA, 'vehicles', 'car'), vehicle());
    });
  });

  test('every shipped log, asset and vehicle write shape is accepted', async () => {
    await assertSucceeds(setDoc(ref(users.member, 'maintenance', 'oil'), formLog()));
    await assertSucceeds(setDoc(ref(users.member, 'maintenance', 'general'), {
      householdId: householdA, targetType: 'general', title: 'Smoke alarms', item: 'Smoke alarms', date: '2026-08-01',
      type: 'routine', notes: 'Odometer: 12 mi', createdAt: nowIso, updatedAt: nowIso,
    }));
    await assertSucceeds(setDoc(ref(users.member, 'maintenance', 'asset-log'), (() => {
      const { vehicleId: _v, mileage: _m, ...log } = formLog({ targetType: 'home_asset', assetId: 'furnace' });
      void _v; void _m;
      return log;
    })()));
    // Editing carries summary and receiptUrl through.
    await assertSucceeds(setDoc(ref(users.member, 'maintenance', 'oil'), formLog({ summary: 'AI summary', receiptUrl: 'https://example.test/r.pdf' })));
    // Deleting the target re-links its logs (maintenance-log-client.tsx deleteRegistryRecord).
    await assertSucceeds(updateDoc(ref(users.member, 'maintenance', 'oil'), {
      targetType: 'general', vehicleId: deleteField(), formerTargetType: 'vehicle', formerTargetName: 'Car', updatedAt: nowIso,
    }));
    await assertSucceeds(setDoc(ref(users.member, 'home-assets', 'dishwasher'), asset({ name: 'Dishwasher' })));
    await assertSucceeds(setDoc(ref(users.member, 'vehicles', 'truck'), vehicle({ nickname: 'Truck' })));
    // Schedule completion re-writes the whole record; snooze updates only its schedules.
    await assertSucceeds(setDoc(ref(users.member, 'home-assets', 'furnace'), { ...asset(), legacyTag: 'x', updatedAt: '2026-08-02T00:00:00.000Z' }));
    await assertSucceeds(updateDoc(ref(users.member, 'home-assets', 'furnace'), { schedules: [{ id: 's1', nextDueDate: '2026-09-08', snoozedUntil: '2026-09-08' }], updatedAt: nowIso }));
    await assertSucceeds(updateDoc(ref(users.member, 'vehicles', 'car'), { serviceSchedules: [], updatedAt: nowIso }));
    // M3: a lifetime warranty flag, and calendar anchors inside the (unvalidated) schedule list.
    await assertSucceeds(updateDoc(ref(users.member, 'home-assets', 'furnace'), { warrantyLifetime: true, updatedAt: nowIso }));
    await assertSucceeds(setDoc(ref(users.member, 'home-assets', 'gutters'), asset({
      name: 'Gutters', warrantyLifetime: false,
      schedules: [{ id: 'g1', mode: 'scheduled', scheduleName: 'Clean gutters', frequencyType: 'years', intervalValue: 1, anchor: 'calendar', anchorMonth: 10, anchorDay: 1, nextDueDate: '2027-10-01' }],
    })));
    await assertSucceeds(setDoc(ref(users.member, 'vehicles', 'car'), vehicle({ currentMileage: 43000 })));
    // A negative or zero cost typed into the form has always been stored.
    await assertSucceeds(setDoc(ref(users.member, 'maintenance', 'refund'), formLog({ cost: -10 })));
  });

  test('a legacy log stays updatable on its other fields', async () => {
    await assertSucceeds(updateDoc(ref(users.member, 'maintenance', 'legacy'), { notes: 'Edited', updatedAt: nowIso }));
    await assertFails(updateDoc(ref(users.member, 'maintenance', 'legacy'), { vendorRef: 'v-2' }));
  });

  test('shapes are validated and householdId must match the path', async () => {
    await assertFails(setDoc(ref(users.member, 'maintenance', 'x1'), formLog({ householdId: householdB })));
    await assertFails(updateDoc(ref(users.member, 'maintenance', 'legacy'), { householdId: householdB }));
    await assertFails(setDoc(ref(users.member, 'home-assets', 'x2'), asset({ householdId: householdB })));
    await assertFails(setDoc(ref(users.member, 'vehicles', 'x3'), vehicle({ householdId: householdB })));
    await assertFails(setDoc(ref(users.member, 'maintenance', 'x4'), formLog({ approvedBy: 'me' })));
    await assertFails(setDoc(ref(users.member, 'maintenance', 'x5'), formLog({ cost: '80' })));
    await assertFails(setDoc(ref(users.member, 'maintenance', 'x6'), formLog({ type: 'bribe' })));
    await assertFails(setDoc(ref(users.member, 'maintenance', 'x7'), formLog({ title: 'x'.repeat(1001) })));
    await assertFails(setDoc(ref(users.member, 'home-assets', 'x8'), asset({ status: 'broken' })));
    await assertFails(setDoc(ref(users.member, 'home-assets', 'x9'), asset({ schedules: 'monthly' })));
    await assertFails(setDoc(ref(users.member, 'home-assets', 'x11'), asset({ warrantyLifetime: 'yes' })));
    await assertFails(updateDoc(ref(users.member, 'home-assets', 'furnace'), { warrantyLifetime: 1 }));
    await assertFails(updateDoc(ref(users.member, 'vehicles', 'car'), { warrantyLifetime: true }));
    await assertFails(setDoc(ref(users.member, 'vehicles', 'x10'), vehicle({ year: '2019' })));
    await assertFails(updateDoc(ref(users.member, 'vehicles', 'car'), { color: 'red' }));
  });

  test('server-owned completion fields cannot be forged by a client (M1)', async () => {
    // Only the server (maintenance-operations.ts) records who did a log and the completion it made.
    for (const forged of [
      { doneByUid: users.member.uid }, { doneByName: 'Owner' }, { opId: 'op-1' },
      { completion: { scheduleId: 's1' } }, { createdAtServer: Timestamp.now() },
    ]) {
      await assertFails(setDoc(ref(users.member, 'maintenance', 'forged'), formLog(forged)));
      await assertFails(updateDoc(ref(users.member, 'maintenance', 'legacy'), forged));
    }
    await assertFails(updateDoc(ref(users.member, 'vehicles', 'car'), { mileageUpdatedAt: '2026-08-01' }));
  });

  test('a server-written log keeps its attribution and server-owned fields through client updates (M8a)', async () => {
    const attribution = { deviceId: 'dev-1', deviceName: 'Kitchen tablet', generation: 1, actorUid: users.member.uid, level: 'face' };
    const serverFields = {
      doneByUid: users.member.uid, doneByName: 'Max', opId: 'op-tablet-1',
      completion: { scheduleId: 's1', ownerType: 'vehicle', ownerId: 'car' }, createdAtServer: Timestamp.now(),
    };
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'maintenance', 'tablet-log'), { ...formLog(), ...serverFields, deviceAttribution: attribution });
    });
    const log = ref(users.member, 'maintenance', 'tablet-log');
    // An ordinary edit (title, notes) that keeps those fields is allowed, as a partial update
    // and as a whole-document write carrying them unchanged.
    await assertSucceeds(updateDoc(log, { title: 'Oil and filter', item: 'Oil and filter', notes: 'Edited', updatedAt: nowIso }));
    // deviceAttribution: never changed, removed or replaced.
    await assertFails(updateDoc(log, { deviceAttribution: { ...attribution, level: 'pin' } }));
    await assertFails(updateDoc(log, { deviceAttribution: deleteField() }));
    await assertFails(updateDoc(log, { 'deviceAttribution.actorUid': users.owner.uid }));
    // The other server-owned fields: never changed or removed.
    await assertFails(updateDoc(log, { doneByName: 'Someone else' }));
    for (const field of ['doneByUid', 'doneByName', 'opId', 'completion', 'createdAtServer']) {
      await assertFails(updateDoc(log, { [field]: deleteField() }));
    }
    // An older cached page rewriting the whole log without them is refused for this log
    // (the person reloads; the current page edits logs through the server action).
    await assertFails(setDoc(log, formLog({ notes: 'Old page' })));
    // A log that never had them (client-written) stays editable by a whole-document write.
    await assertSucceeds(setDoc(ref(users.member, 'maintenance', 'client-log'), formLog()));
    await assertSucceeds(setDoc(ref(users.member, 'maintenance', 'client-log'), formLog({ notes: 'Old page edit' })));
    // Adding attribution to a log that has none is refused (outside the allow-list).
    await assertFails(updateDoc(ref(users.member, 'maintenance', 'client-log'), { deviceAttribution: attribution }));
  });

  test('attachment metadata is created only for a record that exists (review of PR #210)', async () => {
    const attachment = (targetType: string, targetId: string) => ({
      householdId: householdA, targetType, targetId, category: 'receipt', fileName: 'r.pdf',
      filePath: `households/${householdA}/maintenance/${targetType}/${targetId}/r.pdf`,
      uploadedByUid: users.member.uid, createdAt: nowIso,
    });
    await assertSucceeds(setDoc(ref(users.member, 'maintenance-attachments', 'a1'), attachment('maintenance_log', 'legacy')));
    await assertSucceeds(setDoc(ref(users.member, 'maintenance-attachments', 'a2'), attachment('home_asset', 'furnace')));
    await assertSucceeds(setDoc(ref(users.member, 'maintenance-attachments', 'a3'), attachment('vehicle', 'car')));
    // A log an Undo deleted, or an asset or vehicle deleted meanwhile, takes no new files.
    await assertFails(setDoc(ref(users.member, 'maintenance-attachments', 'a4'), attachment('maintenance_log', 'undone-log')));
    await assertFails(setDoc(ref(users.member, 'maintenance-attachments', 'a5'), attachment('home_asset', 'gone')));
    await assertFails(setDoc(ref(users.member, 'maintenance-attachments', 'a6'), attachment('vehicle', 'gone')));
    // The target type names the collection: a vehicle id is not a log.
    await assertFails(setDoc(ref(users.member, 'maintenance-attachments', 'a7'), attachment('maintenance_log', 'car')));
  });

  test('the maintenance op ledger is server-only (M1)', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'maintenance-ops', 'op-1'), { kind: 'complete', actorUid: users.owner.uid });
    });
    for (const user of [users.owner, users.member]) {
      await assertFails(getDoc(ref(user, 'maintenance-ops', 'op-1')));
      await assertFails(getDocs(col(user, 'maintenance-ops')));
      await assertFails(setDoc(ref(user, 'maintenance-ops', 'op-2'), { kind: 'complete', actorUid: user.uid }));
      await assertFails(updateDoc(ref(user, 'maintenance-ops', 'op-1'), { undoneAt: Timestamp.now() }));
      await assertFails(deleteDoc(ref(user, 'maintenance-ops', 'op-1')));
    }
  });
});

describe('content shapes: barcode library', () => {
  const item = (user: Identity, id: string) => doc(dbFor(user), 'households', householdA, 'barcode-library', id);
  const storageUrl = (household = householdA, bucket = 'homehub-j91jb.appspot.com') =>
    `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/households%2F${household}%2Fbarcode-library%2Fabc.jpg?alt=media&token=1-2-3`;
  // barcode-library-client.tsx handleSave
  const saved = (overrides: Record<string, unknown> = {}) => ({
    name: 'Oat cereal', imageUrl: storageUrl(), imagePath: `households/${householdA}/barcode-library/abc.jpg`,
    createdAt: '2026-08-01T12:00:00.000Z', ...overrides,
  });

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'barcode-library', '012345678905'), {
        name: 'Seeded', imageUrl: '/favicon.ico', createdAt: '2026-07-25T15:00:00.000Z',
      });
    });
  });

  test('uploaded, emulator and Open Food Facts images are accepted', async () => {
    await assertSucceeds(setDoc(item(users.member, '111'), saved()));
    await assertSucceeds(setDoc(item(users.member, '112'), saved({ imageUrl: storageUrl(householdA, 'homehub-j91jb.firebasestorage.app') })));
    await assertSucceeds(setDoc(item(users.member, '113'), saved({
      imageUrl: `http://127.0.0.1:9199/v0/b/demo-homehub-e2e.appspot.com/o/households%2F${householdA}%2Fbarcode-library%2Fabc.jpg?alt=media&token=t`,
    })));
    await assertSucceeds(setDoc(item(users.member, '114'), { name: 'OFF', imageUrl: 'https://images.openfoodfacts.org/images/products/1/front.jpg', createdAt: '2026-08-01T12:00:00.000Z' }));
  });

  test('an existing product keeps a legacy image URL when edited', async () => {
    await assertSucceeds(setDoc(item(users.member, '012345678905'), { name: 'Renamed', imageUrl: '/favicon.ico', createdAt: '2026-07-25T15:00:00.000Z' }));
    // An edit writes the product's own createdAt back (barcode-library-client.tsx handleSave).
    await assertSucceeds(setDoc(item(users.member, '012345678905'), saved({ name: 'New photo', createdAt: '2026-07-25T15:00:00.000Z' })));
  });

  test('an Undo of a deleted legacy product re-creates it without the legacy photo', async () => {
    await assertSucceeds(deleteDoc(item(users.owner, '012345678905')));
    // A create checks every field: the legacy URL is refused (kept only on edits)...
    await assertFails(setDoc(item(users.owner, '012345678905'), {
      name: 'Seeded', imageUrl: '/favicon.ico', createdAt: '2026-07-25T15:00:00.000Z', createdByUid: users.owner.uid,
    }));
    // ...so the restore leaves it out (library-writes.ts restoredProductData) and the product comes back.
    await assertSucceeds(setDoc(item(users.owner, '012345678905'), {
      name: 'Seeded', imageUrl: '', createdAt: '2026-07-25T15:00:00.000Z', createdByUid: users.owner.uid,
    }));
  });

  test('image URLs, paths and fields are restricted', async () => {
    await assertFails(setDoc(item(users.member, '201'), saved({ imageUrl: 'https://evil.example.test/pixel.gif' })));
    await assertFails(setDoc(item(users.member, '202'), saved({ imageUrl: storageUrl(householdB) })));
    await assertFails(setDoc(item(users.member, '203'), saved({ imageUrl: storageUrl(householdA, 'attacker-project.appspot.com') })));
    await assertFails(setDoc(item(users.member, '204'), saved({ imageUrl: 'javascript:alert(1)' })));
    await assertFails(updateDoc(item(users.member, '012345678905'), { imageUrl: 'https://evil.example.test/x.png' }));
    await assertFails(setDoc(item(users.member, '205'), saved({ imagePath: `households/${householdB}/barcode-library/abc.jpg` })));
    await assertFails(setDoc(item(users.member, '206'), saved({ name: 'x'.repeat(201) })));
    await assertFails(setDoc(item(users.member, '207'), saved({ price: 3 })));
    await assertFails(setDoc(item(users.member, '208'), saved({ name: 7 })));
    await assertFails(setDoc(item(users.member, 'x'.repeat(129)), saved()));
  });

  test('allergens and Nutri-Score from Open Food Facts are bounded (BL-22)', async () => {
    await assertSucceeds(setDoc(item(users.member, '301'), saved({ allergens: ['peanuts', 'milk'], nutriScore: 'd' })));
    await assertSucceeds(updateDoc(item(users.member, '012345678905'), { nutriScore: 'a' }));
    await assertFails(setDoc(item(users.member, '302'), saved({ nutriScore: 'f' })));
    await assertFails(setDoc(item(users.member, '303'), saved({ allergens: 'peanuts' })));
    await assertFails(setDoc(item(users.member, '304'), saved({ allergens: Array.from({ length: 21 }, (_, i) => `a${i}`) })));
  });

  test('a scan adds exactly 1 at the server time; a restore may carry the count (BL-23)', async () => {
    // library-save.ts countLibraryScan
    await assertSucceeds(updateDoc(item(users.member, '012345678905'), { scanCount: increment(1), lastScannedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(item(users.member, '012345678905'), { scanCount: increment(1), lastScannedAt: serverTimestamp() }));
    await assertFails(updateDoc(item(users.member, '012345678905'), { scanCount: increment(2), lastScannedAt: serverTimestamp() }));
    await assertFails(updateDoc(item(users.member, '012345678905'), { scanCount: 500, lastScannedAt: serverTimestamp() }));
    await assertFails(updateDoc(item(users.member, '012345678905'), { scanCount: increment(1) }));
    await assertFails(updateDoc(item(users.member, '012345678905'), { lastScannedAt: serverTimestamp() }));
    await assertFails(updateDoc(item(users.member, '012345678905'), { scanCount: increment(1), lastScannedAt: Timestamp.fromMillis(0) }));
    // Viewers cannot count (no shopping.edit).
    await assertFails(updateDoc(item(users.guest, '012345678905'), { scanCount: increment(1), lastScannedAt: serverTimestamp() }));
    // An Undo restore (a create) keeps the count and the last scan.
    await assertSucceeds(setDoc(item(users.member, '401'), saved({ scanCount: 7, lastScannedAt: Timestamp.fromMillis(1_700_000_000_000) })));
    await assertFails(setDoc(item(users.member, '402'), saved({ scanCount: 1.5 })));
    await assertFails(setDoc(item(users.member, '403'), saved({ scanCount: -1 })));
    await assertFails(setDoc(item(users.member, '404'), saved({ lastScannedAt: 'yesterday' })));
  });
});

// Member privacy release D: profiles and household documents are read only by
// the people who need them, and no client write puts an email into a shared document.
describe('member privacy: closed reads and no emails in shared documents', () => {
  const approved = [users.owner, users.admin, users.member, users.child, users.guest, users.denied];

  test('a profile is read by the person only: not housemates, managers, pending people or other households', async () => {
    for (const user of [...approved, users.pending]) {
      await assertSucceeds(getDoc(doc(dbFor(user), 'users', user.email)));
    }
    for (const reader of [users.owner, users.admin, users.child, users.guest, users.pending, users.ownerB, users.stranger]) {
      await assertFails(getDoc(doc(dbFor(reader), 'users', users.member.email)));
    }
    // A manager cannot read a pending person's profile either, nor the pending person a manager's.
    await assertFails(getDoc(doc(dbFor(users.owner), 'users', users.pending.email)));
    await assertFails(getDoc(doc(dbFor(users.pending), 'users', users.owner.email)));
    await assertFails(getDoc(doc(dbFor(users.member), 'users', users.ownerB.email)));
  });

  test('the household document is read by approved members only', async () => {
    for (const user of approved) {
      await assertSucceeds(getDoc(doc(dbFor(user), 'households', householdA)));
    }
    await assertFails(getDoc(doc(dbFor(users.pending), 'households', householdA)));
    await assertFails(getDoc(doc(dbFor(users.ownerB), 'households', householdA)));
    await assertFails(getDoc(doc(dbFor(users.stranger), 'households', householdA)));
    await assertFails(getDoc(doc(dbFor(users.legacy), 'households', householdA)));
    // The pending person still reads their own record (with householdName), and nothing else.
    await assertSucceeds(getDoc(doc(dbFor(users.pending), 'households', householdA, 'members', users.pending.uid)));
    await assertFails(getDoc(doc(dbFor(users.pending), 'households', householdA, 'members', users.owner.uid)));
  });

  // Review finding on #146 (4543465259): a failed deletion stays reachable for recovery.
  test('during a deletion, members who were approved still read the household document, and nothing else', async () => {
    const member = (user: Identity) => doc(dbFor(user), 'households', householdA, 'members', user.uid);
    const setStatus = (uids: string[], status: string) => environment.withSecurityRulesDisabled(async context => {
      for (const uid of uids) await updateDoc(doc(context.firestore(), 'households', householdA, 'members', uid), { status });
    });
    await setStatus([users.owner.uid, users.member.uid, users.pending.uid], 'deleting');
    try {
      await assertSucceeds(getDoc(doc(dbFor(users.owner), 'households', householdA)));
      await assertSucceeds(getDoc(doc(dbFor(users.member), 'households', householdA)));
      await assertSucceeds(getDoc(member(users.owner)));
      // A pending person stays closed out, deleting or not.
      await assertFails(getDoc(doc(dbFor(users.pending), 'households', householdA)));
      // Nothing else of the household, and no list.
      await assertFails(getDoc(doc(dbFor(users.owner), 'households', householdA, 'chores', 'task')));
      await assertFails(getDocs(collection(dbFor(users.owner), 'households', householdA, 'chores')));
      await assertFails(getDocs(query(collection(dbFor(users.owner), 'households'), where('ownerUid', '==', users.owner.uid))));
      // Someone without a record (removed) reads nothing.
      await assertFails(getDoc(doc(dbFor(users.stranger), 'households', householdA)));
    } finally {
      await setStatus([users.owner.uid, users.member.uid], 'active');
      await setStatus([users.pending.uid], 'pending');
    }
  });

  test('the former-member secret (ops scrub) is never read or written by a client, owners included', async () => {
    await environment.withSecurityRulesDisabled(context =>
      setDoc(doc(context.firestore(), 'households', householdA, 'ops', 'former-members'), { secret: 'server-only', createdAt: 'x' }));
    for (const user of [...approved, users.pending, users.ownerB, users.stranger]) {
      const ref = doc(dbFor(user), 'households', householdA, 'ops', 'former-members');
      await assertFails(getDoc(ref));
      await assertFails(setDoc(ref, { secret: 'chosen' }));
    }
    await assertFails(getDocs(collection(dbFor(users.owner), 'households', householdA, 'ops')));
  });

  test('the download link rotation job (HH-11) is never read or written by a client, owners included', async () => {
    await environment.withSecurityRulesDisabled(context =>
      setDoc(doc(context.firestore(), 'households', householdA, 'ops', 'link-rotation'), { requestedAt: 'x' }));
    for (const user of [...approved, users.pending, users.ownerB, users.stranger]) {
      const ref = doc(dbFor(user), 'households', householdA, 'ops', 'link-rotation');
      await assertFails(getDoc(ref));
      // A client can neither fake a request nor mark one done.
      await assertFails(setDoc(ref, { requestedAt: 'y', completedFor: 'y' }));
      await assertFails(deleteDoc(ref));
    }
  });

  test('household documents: no client write adds or changes ownerEmail or memberEmails', async () => {
    for (const user of [users.owner, users.admin]) {
      await assertFails(updateDoc(doc(dbFor(user), 'households', householdA), { memberEmails: [user.email], updatedAt: 'x' }));
      await assertFails(updateDoc(doc(dbFor(user), 'households', householdA), { memberEmails: deleteField(), updatedAt: 'x' }));
    }
    await assertFails(updateDoc(doc(dbFor(users.owner), 'households', householdA), { ownerEmail: users.admin.email, updatedAt: 'x' }));
    await assertFails(updateDoc(doc(dbFor(users.member), 'households', householdA), { memberEmails: [], updatedAt: 'x' }));
    // A household that still carries the legacy fields stays editable on its other fields.
    await assertSucceeds(updateDoc(doc(dbFor(users.owner), 'households', householdA), { timeZone: 'America/Denver', updatedAt: 'x' }));
    // Creating a household with either field is refused.
    for (const extra of [{ ownerEmail: users.stranger.email }, { memberEmails: [users.stranger.email] }]) {
      const db = dbFor(users.stranger);
      const batch = writeBatch(db);
      batch.set(doc(db, 'households', 'emails-house'), { name: 'Emails', ownerUid: users.stranger.uid, ...extra });
      batch.set(doc(db, 'households', 'emails-house', 'members', users.stranger.uid), {
        uid: users.stranger.uid, role: 'owner', status: 'active', permissions: {},
      });
      await assertFails(batch.commit());
    }
  });

  test('membership records: no email on a new record, and none can be added or changed', async () => {
    const db = dbFor(users.lonerA);
    const withEmail = writeBatch(db);
    withEmail.set(doc(db, 'households', 'loner-house'), { name: 'Loner', ownerUid: users.lonerA.uid });
    withEmail.set(doc(db, 'households', 'loner-house', 'members', users.lonerA.uid), {
      uid: users.lonerA.uid, email: users.lonerA.email, role: 'owner', status: 'active', permissions: {},
    });
    await assertFails(withEmail.commit());
    await environment.withSecurityRulesDisabled(async context => {
      // Records as the server writes them now: no email.
      await setDoc(doc(context.firestore(), 'households', householdA, 'members', users.pending.uid), {
        uid: users.pending.uid, role: 'newuser', status: 'pending', householdName: 'Household A',
      });
    });
    for (const writer of [users.owner, users.admin]) {
      await assertFails(updateDoc(doc(dbFor(writer), 'households', householdA, 'members', users.pending.uid), { email: users.pending.email }));
      await assertFails(updateDoc(doc(dbFor(writer), 'households', householdA, 'members', users.member.uid), { email: 'changed@example.test' }));
      await assertFails(updateDoc(doc(dbFor(writer), 'households', householdA, 'members', users.member.uid), { email: deleteField() }));
    }
    await assertFails(updateDoc(doc(dbFor(users.pending), 'households', householdA, 'members', users.pending.uid), { email: users.pending.email }));
    // Records without an email are read as before: a pending one by membership managers and
    // the applicant only (audit 3 HH-07), never by other members.
    await assertSucceeds(getDoc(doc(dbFor(users.owner), 'households', householdA, 'members', users.pending.uid)));
    await assertFails(getDoc(doc(dbFor(users.member), 'households', householdA, 'members', users.pending.uid)));
    await assertSucceeds(getDoc(doc(dbFor(users.member), 'households', householdA, 'members', users.owner.uid)));
    await assertSucceeds(getDoc(doc(dbFor(users.pending), 'households', householdA, 'members', users.pending.uid)));
  });

  test('notifications: no email target, from anyone', async () => {
    const col = (user: Identity) => collection(dbFor(user), 'households', householdA, 'notifications');
    for (const sender of [users.owner, users.admin, users.member]) {
      await assertFails(addDoc(col(sender), notification({ targetUserEmail: users.member.email })));
      await assertFails(addDoc(col(sender), notification({ targetUserUid: users.member.uid, targetUserEmail: users.member.email })));
      // HH-06: refused with a uid target too; the server creates notices.
      await assertFails(addDoc(col(sender), notification({ targetUserUid: users.member.uid, sourceType: 'chore-assignment', audience: [users.member.uid] })));
    }
    await assertFails(addDoc(col(users.child), notification({ sourceType: 'chore-reminder', targetUserUid: users.child.uid, targetUserEmail: users.child.email })));
    await assertFails(addDoc(col(users.pending), notification({ targetUserUid: users.owner.uid })));
    await assertFails(addDoc(col(users.ownerB), notification({ targetUserUid: users.owner.uid })));
  });

  test('notification action entries hold at, uid and displayName only', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      // Written before action entries lost their email: another person's entry carries one.
      await setDoc(doc(context.firestore(), 'households', householdA, 'notifications', 'legacy-entries'), notification({
        category: 'maintenance',
        readBy: { [users.owner.uid]: { at: now(), uid: users.owner.uid, email: users.owner.email } },
        dismissedBy: {},
      }));
      // A child cannot view maintenance (audit 3 HH-05), so theirs is a chores notice.
      await setDoc(doc(context.firestore(), 'households', householdA, 'notifications', 'legacy-entries-chores'), notification({
        category: 'chores',
        readBy: { [users.owner.uid]: { at: now(), uid: users.owner.uid, email: users.owner.email } },
        dismissedBy: {},
      }));
    });
    const ref = (user: Identity) => doc(dbFor(user), 'households', householdA, 'notifications', user === users.child ? 'legacy-entries-chores' : 'legacy-entries');
    await assertFails(updateDoc(doc(dbFor(users.child), 'households', householdA, 'notifications', 'legacy-entries'), {
      [`readBy.${users.child.uid}`]: { at: now(), uid: users.child.uid, displayName: 'Someone' },
    }));
    for (const user of [users.member, users.child]) {
      await assertFails(updateDoc(ref(user), { [`readBy.${user.uid}`]: { at: now(), uid: user.uid, email: user.email } }));
      await assertFails(updateDoc(ref(user), { [`dismissedBy.${user.uid}`]: { at: now(), uid: user.uid, email: user.email } }));
      await assertFails(updateDoc(ref(user), { [`readBy.${user.uid}`]: user.email }));
      await assertSucceeds(updateDoc(ref(user), { [`readBy.${user.uid}`]: { at: now(), uid: user.uid, displayName: 'Someone' } }));
      await assertSucceeds(updateDoc(ref(user), { [`dismissedBy.${user.uid}`]: { at: now(), uid: user.uid } }));
      // Undo removes the entry.
      await assertSucceeds(updateDoc(ref(user), { [`dismissedBy.${user.uid}`]: deleteField() }));
    }
    // Resolving (maintenance.edit) follows the same shape.
    await assertFails(updateDoc(ref(users.member), { resolvedAt: now(), resolvedBy: { at: now(), uid: users.member.uid, email: users.member.email } }));
    await assertSucceeds(updateDoc(ref(users.member), { resolvedAt: now(), resolvedBy: { at: now(), uid: users.member.uid, displayName: 'Member' } }));
  });

  test('a chore uid is never matched through an email on a membership record', async () => {
    const noAssign = { uid: 'no-assign-d', email: 'no.assign.d@example.test' };
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'households', householdA, 'members', noAssign.uid), {
        uid: noAssign.uid, role: 'member', status: 'active', permissions: { 'chores.assign': false },
      });
      await setDoc(doc(db, 'households', householdA, 'chores', 'legacy-email'), {
        task: 'Legacy', assignedToEmail: users.member.email, isCompleted: false,
      });
    });
    const chore = (user: Identity) => doc(dbFor(user), 'households', householdA, 'chores', 'legacy-email');
    // The seeded member record still carries the email; it no longer vouches for the uid.
    await assertFails(updateDoc(chore(noAssign), { assignedToUid: users.member.uid }));
    await assertFails(addDoc(collection(dbFor(noAssign), 'households', householdA, 'chores'), {
      task: 'For member', assignedToEmail: users.member.email, assignedToUid: users.member.uid, isCompleted: false,
    }));
    // Yourself, unassigned, or with chores.assign: as before.
    await assertSucceeds(addDoc(collection(dbFor(noAssign), 'households', householdA, 'chores'), {
      task: 'Mine', assignedToUid: noAssign.uid, isCompleted: false,
    }));
    await assertSucceeds(updateDoc(chore(users.member), { assignedToUid: users.member.uid }));
  });
});

describe('content shapes: shopping S5–S8 stage', () => {
  const hh = (user: Identity, household = householdA) => doc(dbFor(user), 'households', household);
  const list = (user: Identity, id: string, household = householdA) => doc(hh(user, household), 'shopping-lists', id);
  const categories = (user: Identity, listId = 'groceries') => doc(list(user, listId), 'config', 'categories');
  const listItem = (user: Identity, id: string) => doc(list(user, 'groceries'), 'items', id);
  const store = (user: Identity, id: string, household = householdA) => doc(hh(user, household), 'stores', id);
  const settings = (user: Identity, id = 'preferences', household = householdA) => doc(hh(user, household), 'shopping-settings', id);
  const trip = (user: Identity, id = 'trip-1', household = householdA) => doc(hh(user, household), 'trips', id);
  const usual = (user: Identity, id = 'milk', household = householdA) => doc(hh(user, household), 'shopping-usuals', id);
  const alias = (user: Identity, id = 'milk', household = householdA) => doc(hh(user, household), 'product-aliases', id);
  const barcode = (user: Identity, id: string) => doc(hh(user), 'barcode-library', id);
  const storeData = (user: Identity, overrides: Record<string, unknown> = {}) => ({
    name: 'Corner market', aisleOrder: ['Produce', 'Dairy'], createdByUid: user.uid, updatedAt: serverTimestamp(), ...overrides,
  });
  const barcodeUrl = `https://firebasestorage.googleapis.com/v0/b/homehub-j91jb.appspot.com/o/households%2F${householdA}%2Fbarcode-library%2Fabc.jpg?alt=media&token=1`;
  const product = (overrides: Record<string, unknown> = {}) => ({
    name: 'Oat cereal', imageUrl: barcodeUrl, imagePath: `households/${householdA}/barcode-library/abc.jpg`,
    createdAt: '2026-08-01T12:00:00.000Z', ...overrides,
  });
  const stamp = () => ({ updatedAt: serverTimestamp() });

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      const a = doc(db, 'households', householdA);
      await setDoc(doc(a, 'shopping-lists', 'owned'), { name: 'Owned', type: 'Grocery', createdByUid: users.member.uid, storeId: 'corner' });
      await setDoc(doc(a, 'shopping-lists', 'groceries', 'items', 'credited'), {
        name: 'Bread', quantity: 1, category: 'Bakery', status: 'purchased', createdAt: now(),
        pantryCreditedAt: now(), creditTripId: 'trip-1',
      });
      await setDoc(doc(a, 'shopping-lists', 'groceries', 'items', 'plain'), {
        name: 'Rice', quantity: 1, category: 'Pantry', status: 'needed', createdAt: now(),
      });
      await setDoc(doc(a, 'stores', 'corner'), { name: 'Corner', aisleOrder: [], createdByUid: users.member.uid, updatedAt: now() });
      await setDoc(doc(a, 'shopping-settings', 'preferences'), { afterTrip: 'done', defaultGroceryListId: null, updatedAt: now() });
      await setDoc(doc(a, 'trips', 'trip-1'), {
        listId: 'groceries', listName: 'A groceries', appliedAt: now(), appliedByUid: users.member.uid, items: [],
      });
      await setDoc(doc(a, 'shopping-usuals', 'milk'), { name: 'Milk', nameKey: 'milk', category: 'Dairy', count: 3, lastPurchasedAt: now() });
      await setDoc(doc(a, 'product-aliases', 'milk'), { alias: 'Milk', name: 'Whole milk', confirmedByUid: users.member.uid, confirmedAt: now() });
      await setDoc(doc(a, 'barcode-library', 'owned'), { ...product(), createdByUid: users.member.uid });
      await setDoc(doc(a, 'barcode-library', 'legacy'), product({ name: 'Legacy' }));
      await setDoc(doc(db, 'households', householdB, 'stores', 'b-store'), {
        name: 'B', aisleOrder: [], createdByUid: users.ownerB.uid, updatedAt: now(),
      });
    });
  });

  test('the shipped list, category, item and barcode writes still pass', async () => {
    // List create and edit (shopping-list-client.tsx handleSaveList merges) and the pantry's Groceries list.
    await assertSucceeds(setDoc(list(users.member, 'hardware'), { name: 'Hardware', icon: 'Wrench', type: 'Hardware', description: '', color: 'tint-4' }, { merge: true }));
    await assertSucceeds(setDoc(list(users.member, 'hardware'), { name: 'Tools', icon: 'Wrench', type: 'Hardware', description: 'Garage', color: 'tint-4' }, { merge: true }));
    await assertSucceeds(setDoc(list(users.owner, 'owned'), { name: 'Renamed', icon: 'Home', type: 'Grocery', description: '', color: '' }, { merge: true }));
    await assertSucceeds(setDoc(list(users.member, 'pantry-groceries'), { name: 'Groceries', icon: 'ShoppingCart', type: 'Grocery', description: '' }));
    // Category add and remove rewrite the whole list.
    await assertSucceeds(setDoc(categories(users.member), { list: ['Dairy', 'Produce'] }));
    await assertSucceeds(setDoc(categories(users.member), { list: ['Dairy'] }));
    // Item writes, including on an item the server has credited.
    await assertSucceeds(setDoc(listItem(users.member, 'new'), { name: 'Milk', quantity: 1, category: 'Dairy', createdAt: new Date(), status: 'needed' }));
    await assertSucceeds(updateDoc(listItem(users.member, 'plain'), { status: 'purchased' }));
    await assertSucceeds(updateDoc(listItem(users.member, 'credited'), { status: 'needed' }));
    await assertSucceeds(updateDoc(listItem(users.member, 'credited'), { quantity: increment(1) }));
    // Barcode create with a photo, then an edit with a new photo that writes createdAt back.
    await assertSucceeds(setDoc(barcode(users.member, '400'), product()));
    await assertSucceeds(setDoc(barcode(users.member, '400'), product({ name: 'Renamed', imagePath: `households/${householdA}/barcode-library/new.jpg` })));
  });

  test('lists accept storeId and a creator that is the writer and never changes', async () => {
    await assertSucceeds(setDoc(list(users.member, 's6'), { name: 'S6', type: 'Grocery', storeId: 'corner', createdByUid: users.member.uid }));
    await assertSucceeds(updateDoc(list(users.member, 's6'), { storeId: null }));
    await assertSucceeds(updateDoc(list(users.owner, 's6'), { storeId: 'x'.repeat(200), type: 'Custom', description: 'd' }));
    await assertFails(updateDoc(list(users.member, 's6'), { storeId: 'x'.repeat(201) }));
    await assertFails(updateDoc(list(users.member, 's6'), { storeId: 7 }));
    await assertFails(setDoc(list(users.member, 'spoof'), { name: 'Spoof', createdByUid: users.owner.uid }));
    await assertFails(setDoc(list(users.member, 'empty'), { name: 'Empty', createdByUid: '' }));
    await assertFails(updateDoc(list(users.owner, 'owned'), { createdByUid: users.owner.uid }));
    await assertFails(updateDoc(list(users.member, 'owned'), { createdByUid: deleteField() }));
    await assertFails(setDoc(list(users.member, 'owned'), { name: 'Overwrite' }));
    await assertFails(updateDoc(list(users.member, 'groceries'), { createdByUid: users.member.uid }));
    await assertFails(setDoc(list(users.guest, 'guest'), { name: 'Guest', createdByUid: users.guest.uid }));
    await assertFails(setDoc(list(users.denied, 'denied'), { name: 'Denied', createdByUid: users.denied.uid }));
    await assertFails(setDoc(list(users.pending, 'pending'), { name: 'Pending', createdByUid: users.pending.uid }));
    await assertFails(setDoc(list(users.ownerB, 'cross'), { name: 'Cross', createdByUid: users.ownerB.uid }));
  });

  test('category config accepts an ordered list changed with arrayUnion and arrayRemove', async () => {
    await assertSucceeds(setDoc(categories(users.member), { list: ['Dairy'], ordered: ['Dairy'] }));
    await assertSucceeds(updateDoc(categories(users.member), { ordered: arrayUnion('Produce') }));
    await assertSucceeds(updateDoc(categories(users.owner), { ordered: arrayRemove('Dairy') }));
    await assertSucceeds(updateDoc(categories(users.member), { ordered: ['Produce', 'Bakery'] }));
    const full = Array.from({ length: 200 }, (_, i) => `Aisle ${i}`);
    await assertSucceeds(updateDoc(categories(users.member), { ordered: full }));
    await assertFails(updateDoc(categories(users.member), { ordered: arrayUnion('Aisle 200') }));
    await assertFails(updateDoc(categories(users.member), { ordered: [...full, 'Aisle 200'] }));
    await assertFails(updateDoc(categories(users.member), { ordered: 'Dairy' }));
    await assertFails(updateDoc(categories(users.member), { sorted: true }));
    await assertFails(updateDoc(categories(users.guest), { ordered: arrayUnion('Guest') }));
    await assertFails(updateDoc(categories(users.denied), { ordered: arrayUnion('Denied') }));
    await assertFails(updateDoc(categories(users.pending), { ordered: arrayUnion('Pending') }));
  });

  test('stores: shape, creator and server time', async () => {
    await assertSucceeds(setDoc(store(users.member, 'market'), storeData(users.member)));
    await assertSucceeds(setDoc(store(users.member, 'bare'), { name: 'Bare', createdByUid: users.member.uid, ...stamp() }));
    await assertSucceeds(updateDoc(store(users.owner, 'market'), { name: 'Market', ...stamp() }));
    await assertSucceeds(updateDoc(store(users.member, 'market'), { aisleOrder: arrayUnion('Bakery'), ...stamp() }));
    await assertSucceeds(updateDoc(store(users.member, 'market'), { aisleOrder: arrayRemove('Produce'), ...stamp() }));
    await assertSucceeds(updateDoc(store(users.member, 'market'), { aisleOrder: Array.from({ length: 200 }, (_, i) => `A${i}`), ...stamp() }));
    await assertFails(updateDoc(store(users.member, 'market'), { aisleOrder: Array.from({ length: 201 }, (_, i) => `A${i}`), ...stamp() }));
    await assertFails(updateDoc(store(users.member, 'market'), { aisleOrder: 'Dairy', ...stamp() }));
    // Every write stamps the server time.
    await assertFails(updateDoc(store(users.member, 'market'), { name: 'No stamp' }));
    await assertFails(updateDoc(store(users.member, 'market'), { name: 'Old stamp', updatedAt: now() }));
    await assertFails(setDoc(store(users.member, 'oldstamp'), storeData(users.member, { updatedAt: now() })));
    // Shape.
    await assertFails(setDoc(store(users.member, 'noname'), storeData(users.member, { name: '' })));
    await assertFails(setDoc(store(users.member, 'longname'), storeData(users.member, { name: 'x'.repeat(121) })));
    await assertSucceeds(setDoc(store(users.member, 'maxname'), storeData(users.member, { name: 'x'.repeat(120) })));
    await assertFails(setDoc(store(users.member, 'extra'), storeData(users.member, { city: 'Austin' })));
    await assertFails(setDoc(store(users.member, 'x'.repeat(201)), storeData(users.member)));
    // Creator: required, the writer, fixed.
    await assertFails(setDoc(store(users.member, 'nocreator'), { name: 'N', aisleOrder: [], ...stamp() }));
    await assertFails(setDoc(store(users.member, 'spoof'), storeData(users.owner)));
    await assertFails(updateDoc(store(users.owner, 'corner'), { createdByUid: users.owner.uid, ...stamp() }));
    await assertFails(updateDoc(store(users.member, 'corner'), { createdByUid: deleteField(), ...stamp() }));
    await assertFails(setDoc(store(users.member, 'corner'), { name: 'Over', aisleOrder: [], ...stamp() }));
  });

  test('stores: view, edit and delete permissions by role and household', async () => {
    await assertSucceeds(getDoc(store(users.member, 'corner')));
    await assertSucceeds(getDoc(store(users.guest, 'corner')));
    await assertSucceeds(getDocs(collection(hh(users.guest), 'stores')));
    await assertFails(getDoc(store(users.denied, 'corner')));
    await assertFails(getDoc(store(users.pending, 'corner')));
    await assertFails(getDoc(store(users.ownerB, 'corner')));
    await assertFails(getDoc(store(users.owner, 'b-store', householdB)));
    await assertFails(setDoc(store(users.guest, 'g'), storeData(users.guest)));
    await assertFails(setDoc(store(users.child, 'c'), storeData(users.child)));
    await assertFails(setDoc(store(users.denied, 'd'), storeData(users.denied)));
    await assertFails(setDoc(store(users.pending, 'p'), storeData(users.pending)));
    await assertFails(setDoc(store(users.ownerB, 'x'), storeData(users.ownerB)));
    await assertFails(updateDoc(store(users.guest, 'corner'), { name: 'G', ...stamp() }));
    await assertFails(updateDoc(store(users.owner, 'b-store', householdB), { name: 'X', ...stamp() }));
    await assertFails(deleteDoc(store(users.member, 'corner')));
    await assertSucceeds(deleteDoc(store(users.admin, 'corner')));
  });

  // The app's rename, delete-and-unassign and Undo shapes (store-writes.ts).
  test('stores: the app renames, deletes with its lists unassigned, and restores as the restorer', async () => {
    // Rename: name and the server time only, by an editor; a viewer is refused.
    await assertSucceeds(updateDoc(store(users.member, 'corner'), { name: 'Corner Market', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(store(users.guest, 'corner'), { name: 'Guest name', updatedAt: serverTimestamp() }));
    // Delete with the list's storeId cleared, one atomic write: needs shopping.delete.
    // One Firestore instance per batch: dbFor() makes a new one on every call.
    const unassignAndDelete = (user: Identity) => {
      const db = dbFor(user);
      const batch = writeBatch(db);
      batch.update(doc(db, 'households', householdA, 'shopping-lists', 'owned'), { storeId: null });
      batch.delete(doc(db, 'households', householdA, 'stores', 'corner'));
      return batch.commit();
    };
    await assertFails(unassignAndDelete(users.member));
    await assertFails(unassignAndDelete(users.guest));
    await assertSucceeds(unassignAndDelete(users.admin));
    // Undo by someone other than the creator: the original creator is refused,
    // the restorer as creator is accepted, with the list pointed back.
    const restore = (user: Identity, createdByUid: string) => {
      const db = dbFor(user);
      const batch = writeBatch(db);
      batch.set(doc(db, 'households', householdA, 'stores', 'corner'), { name: 'Corner Market', aisleOrder: [], createdByUid, updatedAt: serverTimestamp() });
      batch.update(doc(db, 'households', householdA, 'shopping-lists', 'owned'), { storeId: 'corner' });
      return batch.commit();
    };
    await assertFails(restore(users.admin, users.member.uid));
    await assertFails(restore(users.guest, users.guest.uid));
    await assertSucceeds(restore(users.admin, users.admin.uid));
  });

  test('shopping settings: one preferences document with a bounded shape', async () => {
    await assertSucceeds(getDoc(settings(users.guest)));
    await assertFails(getDoc(settings(users.denied)));
    await assertFails(getDoc(settings(users.pending)));
    await assertFails(getDoc(settings(users.ownerB)));
    await assertSucceeds(setDoc(settings(users.member), { afterTrip: 'putAwayAndClear', ...stamp() }, { merge: true }));
    await assertSucceeds(updateDoc(settings(users.member), { afterTrip: 'done', ...stamp() }));
    await assertSucceeds(updateDoc(settings(users.member), { defaultGroceryListId: 'groceries', ...stamp() }));
    await assertSucceeds(updateDoc(settings(users.member), { defaultGroceryListId: null, ...stamp() }));
    await assertSucceeds(updateDoc(settings(users.member), { defaultGroceryListId: 'x'.repeat(200), ...stamp() }));
    await assertFails(updateDoc(settings(users.member), { defaultGroceryListId: 'x'.repeat(201), ...stamp() }));
    await assertFails(updateDoc(settings(users.member), { defaultGroceryListId: 3, ...stamp() }));
    await assertFails(updateDoc(settings(users.member), { afterTrip: 'ask', ...stamp() }));
    await assertFails(updateDoc(settings(users.member), { afterTrip: 'done' }));
    await assertFails(updateDoc(settings(users.member), { afterTrip: 'done', updatedAt: now() }));
    await assertFails(updateDoc(settings(users.member), { theme: 'dark', ...stamp() }));
    await assertFails(setDoc(settings(users.member, 'other'), { afterTrip: 'done', ...stamp() }));
    await assertFails(setDoc(settings(users.guest), { afterTrip: 'done', ...stamp() }, { merge: true }));
    await assertFails(setDoc(settings(users.denied), { afterTrip: 'done', ...stamp() }, { merge: true }));
    await assertFails(setDoc(settings(users.pending), { afterTrip: 'done', ...stamp() }, { merge: true }));
    await assertFails(setDoc(settings(users.ownerB), { afterTrip: 'done', ...stamp() }, { merge: true }));
    await assertFails(deleteDoc(settings(users.member)));
    await assertSucceeds(deleteDoc(settings(users.owner)));
  });

  test('trips are readable with shopping.view and never written by clients', async () => {
    await assertSucceeds(getDoc(trip(users.member)));
    await assertSucceeds(getDocs(collection(hh(users.guest), 'trips')));
    await assertFails(getDoc(trip(users.denied)));
    await assertFails(getDoc(trip(users.pending)));
    await assertFails(getDoc(trip(users.ownerB)));
    await assertFails(setDoc(trip(users.owner, 'trip-2'), { listId: 'groceries', items: [] }));
    await assertFails(updateDoc(trip(users.owner), { undoneAt: serverTimestamp(), undoneByUid: users.owner.uid }));
    await assertFails(deleteDoc(trip(users.owner)));
  });

  test('product aliases (SH3-4): members read them, no client writes them', async () => {
    await assertSucceeds(getDoc(alias(users.member)));
    await assertSucceeds(getDoc(alias(users.guest)));
    await assertSucceeds(getDocs(collection(hh(users.member), 'product-aliases')));
    await assertFails(getDoc(alias(users.denied)));
    await assertFails(getDoc(alias(users.pending)));
    await assertFails(getDoc(alias(users.ownerB)));
    await assertFails(getDoc(alias(users.stranger)));
    // Learned only by the server's add and removed only by its Forget action: even the owner cannot write one.
    for (const user of [users.member, users.owner, users.admin]) {
      await assertFails(setDoc(alias(user, 'oj'), { alias: 'oj', name: 'Orange juice', confirmedByUid: user.uid, confirmedAt: serverTimestamp() }));
      await assertFails(updateDoc(alias(user), { name: 'Skim milk' }));
      await assertFails(deleteDoc(alias(user)));
    }
    await assertFails(setDoc(alias(users.ownerB, 'oj', householdB), { alias: 'oj', name: 'Orange juice' }));
  });

  test('usuals: clients only correct the name and category, stamped', async () => {
    await assertSucceeds(getDoc(usual(users.guest)));
    await assertFails(getDoc(usual(users.denied)));
    await assertFails(getDoc(usual(users.pending)));
    await assertFails(getDoc(usual(users.ownerB)));
    await assertSucceeds(updateDoc(usual(users.member), { name: 'Whole milk' }));
    await assertSucceeds(updateDoc(usual(users.member), {
      category: 'Dairy & eggs', categoryUpdatedAt: serverTimestamp(), categoryUpdatedByUid: users.member.uid,
    }));
    // The same member correcting again: the uid is unchanged, the time is new.
    await assertSucceeds(updateDoc(usual(users.member), {
      category: 'Dairy', categoryUpdatedAt: serverTimestamp(), categoryUpdatedByUid: users.member.uid,
    }));
    await assertFails(updateDoc(usual(users.member), { category: 'Bakery' }));
    // Another member's correction must name its writer (the stored uid is the member's).
    await assertFails(updateDoc(usual(users.owner), { category: 'Bakery', categoryUpdatedAt: serverTimestamp() }));
    await assertFails(updateDoc(usual(users.owner), {
      category: 'Bakery', categoryUpdatedAt: serverTimestamp(), categoryUpdatedByUid: users.member.uid,
    }));
    await assertFails(updateDoc(usual(users.member), {
      category: 'Bakery', categoryUpdatedAt: now(), categoryUpdatedByUid: users.member.uid,
    }));
    await assertFails(updateDoc(usual(users.member), {
      category: 'x'.repeat(101), categoryUpdatedAt: serverTimestamp(), categoryUpdatedByUid: users.member.uid,
    }));
    await assertFails(updateDoc(usual(users.member), { name: '' }));
    await assertFails(updateDoc(usual(users.member), { count: 99 }));
    await assertFails(updateDoc(usual(users.member), { lastPurchasedAt: deleteField() }));
    await assertFails(updateDoc(usual(users.guest), { name: 'Guest' }));
    await assertFails(updateDoc(usual(users.denied), { name: 'Denied' }));
    await assertFails(updateDoc(usual(users.pending), { name: 'Pending' }));
    await assertFails(updateDoc(usual(users.ownerB), { name: 'Cross' }));
    await assertFails(setDoc(usual(users.owner, 'eggs'), { name: 'Eggs', category: 'Dairy' }));
    await assertFails(deleteDoc(usual(users.owner)));
  });

  test('scan credits (SH3-7) are server-only: no client reads or writes them', async () => {
    await assertFails(getDoc(doc(hh(users.owner), 'scan-credits', 'purchase-1')));
    await assertFails(getDocs(collection(hh(users.member), 'scan-credits')));
    await assertFails(setDoc(doc(hh(users.owner), 'scan-credits', 'purchase-1'), { purchaseOpId: 'purchase-1', quantity: 1, consumedByTripId: null }));
  });

  test('items: the pantry credit fields are server-only', async () => {
    await assertFails(setDoc(listItem(users.member, 'forged'), {
      name: 'Milk', quantity: 1, category: 'Dairy', createdAt: new Date(), status: 'needed', pantryCreditedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(listItem(users.member, 'forged2'), {
      name: 'Milk', quantity: 1, category: 'Dairy', createdAt: new Date(), status: 'needed', creditTripId: 'trip-1',
    }));
    await assertFails(updateDoc(listItem(users.owner, 'plain'), { pantryCreditedAt: serverTimestamp() }));
    await assertFails(updateDoc(listItem(users.owner, 'plain'), { creditTripId: 'trip-1' }));
    await assertFails(updateDoc(listItem(users.owner, 'credited'), { creditTripId: 'trip-2' }));
    await assertFails(updateDoc(listItem(users.owner, 'credited'), { pantryCreditedAt: serverTimestamp() }));
    await assertFails(updateDoc(listItem(users.owner, 'credited'), { pantryCreditedAt: deleteField() }));
    await assertFails(updateDoc(listItem(users.owner, 'credited'), { creditTripId: deleteField() }));
    await assertFails(setDoc(listItem(users.owner, 'credited'), { name: 'Bread', quantity: 1, category: 'Bakery', status: 'needed', createdAt: now() }));
    // Deleting a credited item stays a shopping.delete operation.
    await assertFails(deleteDoc(listItem(users.member, 'credited')));
    await assertSucceeds(deleteDoc(listItem(users.owner, 'credited')));
  });

  test('barcode library: creator on create, and no blind Add over an existing product (BL-3)', async () => {
    await assertSucceeds(setDoc(barcode(users.member, '500'), product({ createdByUid: users.member.uid })));
    await assertFails(setDoc(barcode(users.member, '501'), product({ createdByUid: users.owner.uid })));
    await assertFails(setDoc(barcode(users.member, '502'), product({ createdByUid: '' })));
    // A blind Add over an existing product carries a new createdAt, or none.
    await assertFails(setDoc(barcode(users.owner, 'owned'), product({ name: 'Replaced', createdAt: '2026-09-01T12:00:00.000Z', createdByUid: users.member.uid })));
    await assertFails(setDoc(barcode(users.owner, 'legacy'), product({ name: 'Replaced', createdAt: '2026-09-01T12:00:00.000Z' })));
    await assertFails(setDoc(barcode(users.owner, 'legacy'), { name: 'No date', imageUrl: barcodeUrl }));
    await assertFails(updateDoc(barcode(users.member, '500'), { createdAt: '2026-09-01T12:00:00.000Z' }));
    await assertFails(updateDoc(barcode(users.member, '500'), { createdAt: deleteField() }));
    // The creator never changes, is never removed, and is not added later.
    await assertFails(updateDoc(barcode(users.owner, 'owned'), { createdByUid: users.owner.uid }));
    await assertFails(updateDoc(barcode(users.member, 'owned'), { createdByUid: deleteField() }));
    await assertFails(setDoc(barcode(users.member, 'owned'), product()));
    await assertFails(updateDoc(barcode(users.member, 'legacy'), { createdByUid: users.member.uid }));
    // Edits that keep createdAt and createdByUid pass; the image restriction still applies.
    await assertSucceeds(setDoc(barcode(users.owner, 'owned'), { ...product({ name: 'Edited' }), createdByUid: users.member.uid }));
    await assertSucceeds(updateDoc(barcode(users.owner, 'owned'), { name: 'Edited again' }));
    await assertSucceeds(setDoc(barcode(users.member, 'legacy'), product({ name: 'Legacy edited' })));
    await assertFails(updateDoc(barcode(users.owner, 'owned'), { imageUrl: 'https://evil.example.test/x.png' }));
    await assertFails(setDoc(barcode(users.guest, '503'), product({ createdByUid: users.guest.uid })));
    await assertFails(setDoc(barcode(users.denied, '504'), product({ createdByUid: users.denied.uid })));
    await assertFails(setDoc(barcode(users.pending, '505'), product({ createdByUid: users.pending.uid })));
    await assertFails(setDoc(doc(dbFor(users.ownerB), 'households', householdA, 'barcode-library', '506'), product({ createdByUid: users.ownerB.uid })));
  });
});

// Review finding on #140: before the scrub repairs them, chores and templates assigned
// only by email are edited by release C clients, which replace the email by the uid of
// the member it names in the same write. An editor without chores.assign may do that
// (the assignee is kept) but still may not change the assignee.
describe('legacy email assignee replaced by its uid without chores.assign', () => {
  const editor = { uid: 'legacy-editor', email: 'legacy.editor@example.test' };
  const sam = { uid: 'legacy-sam', email: 'Legacy.Sam@example.test' };
  const template = (id: string) => doc(dbFor(editor), 'households', householdA, 'chore-templates', id);
  const chore = (id: string) => doc(dbFor(editor), 'households', householdA, 'chores', id);
  const recurrence = (email?: string) => ({
    frequency: 'weekly', interval: 1, weeklyOptions: { daysOfWeek: [2] }, ...(email ? { assignedToEmail: email } : {}),
  });

  beforeEach(async () => {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'households', householdA, 'members', editor.uid), {
        uid: editor.uid, email: editor.email, role: 'member', status: 'active', permissions: { 'chores.assign': false },
      });
      // Joined after release C: no email on the record, the email in the contact document.
      await setDoc(doc(db, 'households', householdA, 'members', sam.uid), { uid: sam.uid, role: 'member', status: 'active' });
      await setDoc(doc(db, 'households', householdA, 'members', sam.uid, 'private', 'contact'), { email: sam.email.toLowerCase(), updatedAt: 'x' });
      // Release D: only the contact document counts (never an email left on a record).
      await setDoc(doc(db, 'households', householdA, 'members', users.member.uid, 'private', 'contact'), { email: users.member.email, updatedAt: 'x' });
      await setDoc(doc(db, 'households', householdA, 'chore-templates', 'legacy-sam'), {
        task: 'Bins', notes: '', roomIds: [], subTasks: [], assignedToEmail: sam.email, recurrence: recurrence(sam.email),
      });
      await setDoc(doc(db, 'households', householdA, 'chore-templates', 'legacy-member'), {
        task: 'Mop', notes: '', roomIds: [], subTasks: [], assignedToEmail: users.member.email, recurrence: recurrence(users.member.email),
      });
      await setDoc(doc(db, 'households', householdA, 'chores', 'legacy-sam'), {
        task: 'Bins', assignedToEmail: sam.email, assignedToDisplayName: 'Sam', dueDate: '2026-08-01', isCompleted: false,
      });
    });
  });

  test('templates: a schedule-only edit keeps the assignee by uid', async () => {
    // Contact document match (case-insensitive), and a member-record match.
    await assertSucceeds(updateDoc(template('legacy-sam'), {
      task: 'Bins (Tuesday)', recurrence: recurrence(), assignedToUid: sam.uid, assignedToEmail: deleteField(),
    }));
    await assertSucceeds(updateDoc(template('legacy-member'), {
      recurrence: recurrence(), assignedToUid: users.member.uid, assignedToEmail: deleteField(),
    }));
  });

  test('templates: the assignee still cannot be changed without chores.assign', async () => {
    await assertFails(updateDoc(template('legacy-sam'), {
      recurrence: recurrence(), assignedToUid: users.member.uid, assignedToEmail: deleteField(),
    }));
    // The email must go: keeping a copy beside a uid it does not name is refused.
    await assertFails(updateDoc(template('legacy-sam'), {
      recurrence: recurrence(users.member.email), assignedToUid: sam.uid, assignedToEmail: deleteField(),
    }));
    await assertFails(updateDoc(template('legacy-member'), {
      recurrence: recurrence(), assignedToUid: sam.uid, assignedToEmail: deleteField(),
    }));
    // A member record that still carries the email is not evidence (release D).
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'households', householdA, 'members', 'legacy-rec'), { uid: 'legacy-rec', email: 'legacy.rec@example.test', role: 'member', status: 'active' });
      await setDoc(doc(context.firestore(), 'households', householdA, 'chore-templates', 'legacy-rec'), { task: 'Rec', notes: '', roomIds: [], subTasks: [], assignedToEmail: 'legacy.rec@example.test' });
    });
    await assertFails(updateDoc(template('legacy-rec'), { assignedToUid: 'legacy-rec', assignedToEmail: deleteField() }));
  });

  test('chores: the same, by uid kept, never changed', async () => {
    await assertSucceeds(updateDoc(chore('legacy-sam'), { task: 'Bins out', assignedToUid: sam.uid, assignedToEmail: deleteField() }));
    await environment.withSecurityRulesDisabled(context =>
      setDoc(doc(context.firestore(), 'households', householdA, 'chores', 'legacy-sam'), {
        task: 'Bins', assignedToEmail: sam.email, assignedToDisplayName: 'Sam', dueDate: '2026-08-01', isCompleted: false,
      }));
    await assertFails(updateDoc(chore('legacy-sam'), { assignedToUid: users.member.uid, assignedToEmail: deleteField() }));
    await assertFails(updateDoc(chore('legacy-sam'), { assignedToUid: sam.uid, assignedToEmail: users.member.email }));
    // Not even to themselves.
    await assertFails(updateDoc(chore('legacy-sam'), { assignedToUid: editor.uid, assignedToEmail: deleteField() }));
  });
});
