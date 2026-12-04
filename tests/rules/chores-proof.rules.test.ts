import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { Timestamp, deleteDoc, deleteField, doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { deleteObject, getBytes, ref, updateMetadata, uploadBytes } from 'firebase/storage';

// CH-30: photo proof for kids. Firestore: `requiresPhoto` on a library chore is a bool;
// `proof` on a chore is server-only; a chore whose library chore asks for a photo is
// never completed by a client write. Storage (audit 3 HH-12): a kid uploads only as a
// server-issued ticket says (path, type, size, lifetime, metadata); the uploader reads it,
// approvers only once the server has validated it; nobody overwrites it.
const projectId = 'demo-homehub-e2e';
const HOUSE = 'chores-proof-rules-house';
let environment: RulesTestEnvironment;

type Identity = { uid: string; email: string };
const users = {
  owner: { uid: 'cpr-owner', email: 'cpr.owner@example.test' },
  member: { uid: 'cpr-member', email: 'cpr.member@example.test' },
  kid: { uid: 'cpr-kid', email: 'cpr.kid@example.test' },
  guest: { uid: 'cpr-guest', email: 'cpr.guest@example.test' },
} satisfies Record<string, Identity>;

const contextOf = (user: Identity) => environment.authenticatedContext(user.uid, { email: user.email });
const choreRef = (user: Identity, id: string) => doc(contextOf(user).firestore(), 'households', HOUSE, 'chores', id);
const templateRef = (user: Identity, id: string) => doc(contextOf(user).firestore(), 'households', HOUSE, 'chore-templates', id);
const proofObject = (user: Identity, choreId: string, file: string) => ref(contextOf(user).storage(), `households/${HOUSE}/chore-proofs/${choreId}/${file}`);

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ticketOf = (file: string) => file.split('.')[0];
const asKid = (uid: string, file: string, extra: Record<string, string> = {}) => ({
  contentType: 'image/png', customMetadata: { uploadedByUid: uid, ticket: ticketOf(file), ...extra },
});
/** A ticket as the server issues it (src/lib/server/chore-proof.ts beginChoreProofUploadAs). */
const issueTicket = (user: Identity, choreId: string, file: string, fields: Record<string, unknown> = {}) =>
  environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'households', HOUSE, 'proof-uploads', ticketOf(file)), {
      uid: user.uid, choreId, fileName: file, path: `households/${HOUSE}/chore-proofs/${choreId}/${file}`,
      contentType: 'image/png', maxBytes: 5 * 1024 * 1024,
      createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 10 * 60 * 1000), ...fields,
    });
  });

const chore = (templateId: string) => ({
  task: 'Dishes', assignedToUid: users.kid.uid, dueDate: '2026-11-27T06:00:00.000Z', originalDueDate: '2026-11-27',
  isCompleted: false, notes: '', subTasks: [], completedSubTasks: [], roomIds: [], templateId,
});

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync(process.env.HOMEHUB_FIRESTORE_RULES ?? 'firestore.rules', 'utf8') },
    storage: { rules: readFileSync(process.env.HOMEHUB_STORAGE_RULES ?? 'storage.rules', 'utf8') },
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'households', HOUSE), { name: 'Proof', ownerUid: users.owner.uid, memberEmails: [] });
    for (const [user, role] of [[users.owner, 'owner'], [users.member, 'member'], [users.kid, 'child'], [users.guest, 'guest']] as const) {
      await setDoc(doc(db, 'households', HOUSE, 'members', user.uid), { uid: user.uid, role, status: 'active', displayName: user.uid });
    }
    await setDoc(doc(db, 'households', HOUSE, 'chore-templates', 'photo'), { task: 'Dishes', requiresPhoto: true, roomIds: [], subTasks: [] });
    await setDoc(doc(db, 'households', HOUSE, 'chore-templates', 'plain'), { task: 'Bins', roomIds: [], subTasks: [] });
    await setDoc(doc(db, 'households', HOUSE, 'chores', 'photo-day'), chore('photo'));
    await setDoc(doc(db, 'households', HOUSE, 'chores', 'plain-day'), chore('plain'));
    await setDoc(doc(db, 'households', HOUSE, 'chores', 'pending-day'), {
      ...chore('photo'), proof: { status: 'pending', submittedByUid: users.kid.uid, submittedAt: '2026-11-27T18:00:00.000Z', photoPath: 'x' },
    });
  });
});

after(async () => {
  await environment?.cleanup();
});

describe('photo proof in Firestore (CH-30)', () => {
  test('requiresPhoto is a bool that editors set on a library chore', async () => {
    await assertSucceeds(updateDoc(templateRef(users.member, 'plain'), { requiresPhoto: false }));
    await assertFails(updateDoc(templateRef(users.member, 'plain'), { requiresPhoto: 'yes' }));
    await assertFails(updateDoc(templateRef(users.kid, 'plain'), { requiresPhoto: true }));
  });

  test('no client completes a chore that asks for a photo, not even an adult on an older client', async () => {
    const completion = { isCompleted: true, completedAt: '2026-11-27T18:00:00.000Z', completedAtServer: serverTimestamp() };
    await assertFails(updateDoc(choreRef(users.kid, 'photo-day'), completion));
    await assertFails(updateDoc(choreRef(users.owner, 'photo-day'), completion));
    await assertSucceeds(updateDoc(choreRef(users.kid, 'plain-day'), completion));
  });

  test('proof is written only by the server', async () => {
    await assertFails(updateDoc(choreRef(users.kid, 'photo-day'), { proof: { status: 'pending', submittedByUid: users.kid.uid, submittedAt: 'now' } }));
    await assertFails(updateDoc(choreRef(users.owner, 'pending-day'), { proof: deleteField() }));
    await assertFails(updateDoc(choreRef(users.owner, 'pending-day'), { 'proof.status': 'approved' }));
    // Other edits of a chore with a proof keep working.
    await assertSucceeds(updateDoc(choreRef(users.owner, 'pending-day'), { notes: 'Use the blue sponge' }));
    await assertFails(setDoc(doc(contextOf(users.member).firestore(), 'households', HOUSE, 'chores', 'forged'), {
      ...chore('plain'), assignedToUid: users.member.uid, proof: { status: 'pending' },
    }));
  });
});

describe('photo proof in Storage (CH-30, HH-12)', () => {
  test('a kid uploads as their ticket says; approvers read it only once the server validated it', async () => {
    const mine = `${users.kid.uid}-AbCdEf123456.png`;
    await issueTicket(users.kid, 'photo-day', mine);
    await assertSucceeds(uploadBytes(proofObject(users.kid, 'photo-day', mine), png, asKid(users.kid.uid, mine)));
    await assertSucceeds(getBytes(proofObject(users.kid, 'photo-day', mine)));
    // Not validated yet: unverified content stays out of everyone else's view.
    await assertFails(getBytes(proofObject(users.owner, 'photo-day', mine)));
    await assertFails(getBytes(proofObject(users.member, 'photo-day', mine)));
    // The kid cannot mark it validated themselves.
    await assertFails(updateMetadata(proofObject(users.kid, 'photo-day', mine), { customMetadata: { validated: 'true' } }));
    await environment.withSecurityRulesDisabled(async (context) => {
      await updateMetadata(ref(context.storage(), `households/${HOUSE}/chore-proofs/photo-day/${mine}`), { customMetadata: { validated: 'true' } });
    });
    await assertSucceeds(getBytes(proofObject(users.owner, 'photo-day', mine)));
    await assertSucceeds(getBytes(proofObject(users.member, 'photo-day', mine)));
    await assertFails(getBytes(proofObject(users.guest, 'photo-day', mine)));
    // Only chores.delete removes it. (storage.rules refuses overwrites with `allow update: if
    // false`; the Storage emulator evaluates an overwrite as a create, so that refusal cannot
    // be shown here, as in maintenance-receipts.rules.test.ts. Every ticket has a fresh name.)
    await assertFails(deleteObject(proofObject(users.kid, 'photo-day', mine)));
    await assertSucceeds(deleteObject(proofObject(users.owner, 'photo-day', mine)));
  });

  test('HH-11: the uploader reads their photo only while a member who may view chores', async () => {
    const mine = `${users.kid.uid}-ReMoVeD123456.png`;
    await issueTicket(users.kid, 'photo-day', mine);
    await assertSucceeds(uploadBytes(proofObject(users.kid, 'photo-day', mine), png, asKid(users.kid.uid, mine)));
    await assertSucceeds(getBytes(proofObject(users.kid, 'photo-day', mine)));
    const memberDoc = (context: { firestore(): ReturnType<ReturnType<typeof contextOf>['firestore']> }) => doc(context.firestore(), 'households', HOUSE, 'members', users.kid.uid);
    await environment.withSecurityRulesDisabled(async (context) => {
      await updateDoc(memberDoc(context), { permissions: { 'chores.view': false } });
    });
    await assertFails(getBytes(proofObject(users.kid, 'photo-day', mine)));
    await environment.withSecurityRulesDisabled(async (context) => {
      await updateDoc(memberDoc(context), { permissions: deleteField() });
    });
    await assertSucceeds(getBytes(proofObject(users.kid, 'photo-day', mine)));
    // Removed from the household: no access, although the photo still names them as uploader.
    await environment.withSecurityRulesDisabled(async (context) => {
      await deleteDoc(memberDoc(context));
    });
    await assertFails(getBytes(proofObject(users.kid, 'photo-day', mine)));
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(memberDoc(context), { uid: users.kid.uid, role: 'child', status: 'active', displayName: users.kid.uid });
    });
  });

  test('photos from before tickets stay readable to approvers', async () => {
    const legacy = `${users.kid.uid}-LeGaCy123456.jpg`;
    await environment.withSecurityRulesDisabled(async (context) => {
      await uploadBytes(ref(context.storage(), `households/${HOUSE}/chore-proofs/pending-day/${legacy}`), png, { contentType: 'image/jpeg', customMetadata: { uploadedByUid: users.kid.uid } });
    });
    await assertSucceeds(getBytes(proofObject(users.owner, 'pending-day', legacy)));
  });

  test('no upload without a matching, unexpired ticket', async () => {
    const at = (n: number) => `${users.kid.uid}-TiCkEt00000${n}.png`;
    // No ticket at all (what builds before HH-12 did).
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(1)), png, asKid(users.kid.uid, at(1))));
    // Expired.
    await issueTicket(users.kid, 'photo-day', at(2), { expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(2)), png, asKid(users.kid.uid, at(2))));
    // Issued for another chore, or another person (named for the kid but the ticket is theirs).
    await issueTicket(users.kid, 'plain-day', at(3));
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(3)), png, asKid(users.kid.uid, at(3))));
    await issueTicket(users.member, 'photo-day', at(4));
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(4)), png, asKid(users.kid.uid, at(4))));
    // Another content type than the ticket's, a type proofs never take, too large, empty.
    await issueTicket(users.kid, 'photo-day', at(5), { contentType: 'image/jpeg' });
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(5)), png, asKid(users.kid.uid, at(5))));
    await issueTicket(users.kid, 'photo-day', at(6), { maxBytes: 4 });
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(6)), png, asKid(users.kid.uid, at(6))));
    await issueTicket(users.kid, 'photo-day', at(7));
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(7)), new Uint8Array(), asKid(users.kid.uid, at(7))));
    // Metadata beyond the uploader and the ticket (a self-declared "validated"), or the wrong ticket.
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(7)), png, asKid(users.kid.uid, at(7), { validated: 'true' })));
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', at(7)), png, { contentType: 'image/png', customMetadata: { uploadedByUid: users.kid.uid, ticket: ticketOf(at(6)) } }));
    await assertSucceeds(uploadBytes(proofObject(users.kid, 'photo-day', at(7)), png, asKid(users.kid.uid, at(7))));
  });

  test('refuses a file named or marked for someone else, a non-image, and guests', async () => {
    const theirs = `${users.member.uid}-AbCdEf123456.png`;
    await issueTicket(users.member, 'photo-day', theirs);
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', theirs), png, asKid(users.kid.uid, theirs)));
    const marked = `${users.kid.uid}-AbCdEf123457.png`;
    await issueTicket(users.kid, 'photo-day', marked);
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', marked), png, asKid(users.member.uid, marked)));
    const pdf = `${users.kid.uid}-AbCdEf123458.png`;
    await issueTicket(users.kid, 'photo-day', pdf, { contentType: 'application/pdf' });
    await assertFails(uploadBytes(proofObject(users.kid, 'photo-day', pdf), png, { contentType: 'application/pdf', customMetadata: { uploadedByUid: users.kid.uid, ticket: ticketOf(pdf) } }));
    const guest = `${users.guest.uid}-AbCdEf123459.png`;
    await issueTicket(users.guest, 'photo-day', guest);
    await assertFails(uploadBytes(proofObject(users.guest, 'photo-day', guest), png, asKid(users.guest.uid, guest)));
  });

  test('tickets are the server\'s alone', async () => {
    const file = `${users.kid.uid}-OwNtIcKeT001.png`;
    await assertFails(setDoc(doc(contextOf(users.kid).firestore(), 'households', HOUSE, 'proof-uploads', ticketOf(file)), {
      uid: users.kid.uid, choreId: 'photo-day', fileName: file, contentType: 'image/png', maxBytes: 5 * 1024 * 1024, expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    }));
    await issueTicket(users.kid, 'photo-day', file);
    await assertFails(getDoc(doc(contextOf(users.kid).firestore(), 'households', HOUSE, 'proof-uploads', ticketOf(file))));
    await assertFails(getDoc(doc(contextOf(users.owner).firestore(), 'households', HOUSE, 'proof-uploads', ticketOf(file))));
  });
});
