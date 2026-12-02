// The large household for the scaling benchmark (PF-5): household B gets the base household's
// data multiplied (about 11,700 documents). Emulator only.
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
const db = getFirestore(getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' }));
const src = db.doc('households/the-foxy-residence-e2e'), dst = db.doc('households/the-otter-residence-e2e');
const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;
const shift = (v, ms) => { if (v instanceof Timestamp) return Timestamp.fromMillis(v.toMillis() + ms); if (typeof v === 'string' && ISO.test(v)) { const d = new Date(v.length === 10 ? v + 'T12:00:00Z' : v); const n = new Date(d.getTime() + ms); return v.length === 10 ? n.toISOString().slice(0, 10) : n.toISOString(); } if (Array.isArray(v)) return v.map(x => shift(x, ms)); if (v && typeof v === 'object' && !(v instanceof Timestamp) && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shift(x, ms)])); return v; };
// Fixture dates are fixed (scripts/e2e/seed.mjs); every copy is first moved so its newest date is
// now, then spread into the past or future. Otherwise "recent" history would already be past the
// 90-day retention and upkeep (opened by the Chores page) would delete it mid-benchmark.
const NOW = Date.now();
const millisOf = (v) => v instanceof Timestamp ? v.toMillis() : (typeof v === 'string' && ISO.test(v)) ? new Date(v.length === 10 ? v + 'T12:00:00Z' : v).getTime() : null;
const newestMillis = (v) => { const own = millisOf(v); if (own !== null) return own; if (Array.isArray(v)) return Math.max(-Infinity, ...v.map(newestMillis)); if (v && typeof v === 'object' && !(v instanceof Timestamp) && Object.getPrototypeOf(v) === Object.prototype) return Math.max(-Infinity, ...Object.values(v).map(newestMillis)); return -Infinity; };
// Anchor on the creation time when the document has one (a notification's newest date is its
// expiry, which must stay in the future), else on its newest date.
const anchored = (data, offsetMs) => { const created = millisOf(data?.createdAt); const anchor = created ?? newestMillis(data); return shift(data, (Number.isFinite(anchor) ? NOW - anchor : 0) + offsetMs); };
const fix = (d) => JSON.parse(JSON.stringify(d).replaceAll('the-foxy-residence-e2e', 'the-otter-residence-e2e'));
const restoreTs = (orig, copy) => copy; // Timestamps survive because we only stringify for id replacement on plain fields
let writer = db.bulkWriter(); let n = 0;
const put = (ref, data) => { writer.set(ref, data); n++; };
const DAY = 864e5;
const hh = (await src.get()).data();
const otter = (await dst.get()).data();
await dst.set({ ...otter, ...Object.fromEntries(Object.entries(hh).filter(([k]) => !['name', 'ownerUid', 'ownerEmail', 'memberEmails', 'homeAssistant'].includes(k))), ownerEmail: FieldValue.delete(), memberEmails: FieldValue.delete() }, { merge: true });
const ownerB = 'e2e-household-b-owner-uid';
// members: 14 extra
const mtpl = (await src.collection('members').doc('e2e-member-uid').get()).data();
for (let i = 0; i < 14; i++) { const uid = 'perf-member-' + i; put(dst.collection('members').doc(uid), { ...mtpl, uid, email: 'perf' + i + '@example.test', displayName: 'Perf Member ' + i, role: i < 2 ? 'admin' : i > 11 ? 'child' : 'member' }); put(dst.collection('members').doc(uid).collection('private').doc('contact'), { email: 'perf' + i + '@example.test' }); }
const members = [ownerB, ...Array.from({ length: 14 }, (_, i) => 'perf-member-' + i)];
// simple collections copied with multiplication
const copyMul = async (col, times, spreadDays) => { const docs = (await src.collection(col).get()).docs; for (const d of docs) for (let i = 0; i < times; i++) { const off = -Math.floor(Math.random() * spreadDays) * DAY; const data = anchored(d.data(), off);
    // Each clone is its own event (notifications deduplicate on sourceType/sourceId/stateKey).
    if (i > 0) for (const key of ['sourceId', 'stateKey']) if (typeof data[key] === 'string') data[key] = data[key] + ':perf-' + i; put(dst.collection(col).doc(d.id + (i ? '-p' + i : '')), typeof data.householdId === 'string' ? { ...data, householdId: 'the-otter-residence-e2e' } : data); } };
for (const c of ['rooms', 'chore-templates', 'home-assets', 'vehicles', 'barcode-library']) await copyMul(c, 1, 0);
await copyMul('home-assets', 25, 0); await copyMul('maintenance', 100, 365); await copyMul('pantry-inventory', 30, 0);
await copyMul('notifications', 100, 6);
// chores: open (next 14 days) and completed (last 90 days)
const chores = (await src.collection('chores').get()).docs.map(d => d.data());
// Explicit templates, independent of what earlier phases left in household A (upkeep deletes its
// old completions): an open chore, and the same chore completed at the anchor time. Assignee
// emails from household A are dropped; each clone is assigned by uid only.
const { assignedToEmail: _e, assignedToDisplayName: _n, completedAt: _c, completedAtServer: _s, completedBy: _b, completedByUid: _u, ...openBase } = chores.find(c => !c.isCompleted) || chores[0];
if (openBase.recurrence) { const { assignedToEmail: _re, ...rec } = openBase.recurrence; openBase.recurrence = rec; }
const open = { ...openBase, isCompleted: false, dueDate: new Date(NOW).toISOString().slice(0, 10) };
const done = { ...openBase, isCompleted: true, dueDate: new Date(NOW).toISOString().slice(0, 10), completedAt: new Date(NOW).toISOString(), completedAtServer: Timestamp.fromMillis(NOW) };
for (let i = 0; i < 300; i++) { const off = Math.floor(Math.random() * 14) * DAY; const m = members[i % members.length]; put(dst.collection('chores').doc('perf-open-' + i), { ...anchored(open, off), task: 'Perf chore ' + i, assignedToUid: m }); }
for (let i = 0; i < 3000; i++) { const off = -Math.floor(Math.random() * 90) * DAY; const m = members[i % members.length]; put(dst.collection('chores').doc('perf-done-' + i), { ...anchored(done, off), task: 'Done chore ' + i, assignedToUid: m }); }
// shopping lists: 8 lists x 150 items
const itemTpl = (await src.collection('shopping-lists').doc('weekly-groceries').collection('items').limit(1).get()).docs[0].data();
for (let l = 0; l < 8; l++) { const lid = 'perf-list-' + l; put(dst.collection('shopping-lists').doc(lid), { name: 'Perf list ' + l, description: '', icon: 'ShoppingCart', type: 'Grocery', color: '#22c55e' }); for (let i = 0; i < 150; i++) put(dst.collection('shopping-lists').doc(lid).collection('items').doc('it-' + i), { ...itemTpl, name: 'Item ' + l + '-' + i, status: i % 3 ? 'needed' : 'purchased' }); }
// pets: copy 4 pets, 1000 feeding logs and 200 medication logs each
const pets = (await src.collection('pets').get()).docs;
const fl = (await src.collection('pets').doc('maple').collection('feeding-logs').limit(1).get()).docs[0]?.data();
const ml = (await src.collection('pets').doc('pixel').collection('medication-logs').limit(1).get()).docs[0]?.data();
for (const p of pets) { put(dst.collection('pets').doc(p.id), p.data()); if (fl) for (let i = 0; i < 1000; i++) put(dst.collection('pets').doc(p.id).collection('feeding-logs').doc('f' + i), anchored(fl, -Math.floor(Math.random() * 90 * 24) * 36e5)); if (ml) for (let i = 0; i < 200; i++) put(dst.collection('pets').doc(p.id).collection('medication-logs').doc('m' + i), anchored(ml, -Math.floor(Math.random() * 90) * DAY)); }
await writer.close();
console.log('large seed docs', n);
process.exit(0);
