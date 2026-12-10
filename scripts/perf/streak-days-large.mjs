// PF-5: what upkeep's hourly run maintains for the large household before anyone opens Home:
// stats/streak-days (functions/src/shared/streak-days.ts), written through upkeep's own
// writeStreakDays so the benchmark reads the production document. Only that step: generation,
// expiry and retention are not run, so the seeded chores stay as the baseline measured them.
// Skipped with --no-streak-days (measures the fallback: the full completion history, as on a
// household's first load after the deploy, before upkeep has run). Emulator only.
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
// functions/ is CommonJS: its modules arrive as one default export under tsx.
import reminders from '../../functions/src/reminders.ts';
import calendar from '../../functions/src/shared/calendar.ts';

const { writeStreakDays } = reminders;
const { localDay } = calendar;

const db = getFirestore(getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' }));
const house = db.doc('households/the-otter-residence-e2e');
const timeZone = (await house.get()).get('timeZone') || 'America/Chicago';
const now = new Date();
const memberDocs = (await house.collection('members').get()).docs;
const members = await Promise.all(memberDocs.map(async (d) => ({
  uid: d.id, email: (await d.ref.collection('private').doc('contact').get()).get('email') ?? null,
})));
const chores = (await house.collection('chores').get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const status = await writeStreakDays(db, house, {
  today: localDay(now, timeZone), timeZone, now, ts: (d) => Timestamp.fromDate(d), chores, members,
});
console.log('streak-days', status, 'from', chores.length, 'chores');
process.exit(0);
