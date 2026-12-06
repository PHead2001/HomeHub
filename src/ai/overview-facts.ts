import 'server-only';

import type { QueryDocumentSnapshot } from 'firebase-admin/firestore';
import type { AuthorizedHouseholdUser } from '@/ai/action-auth';
import { adminDb } from '@/lib/server/firebase-admin';
import { serverNow } from '@/lib/server/clock';
import type { HomeOverviewFacts } from '@/ai/overview-types';
import { DAY_MS, label, summarizeOverviewMaintenance, summarizeOverviewPantry, toDate } from '@/ai/overview-fact-helpers';
import { isAssignedTo, type AssigneeRecord } from '@functions/shared/assignee';
import { isAddressedToMember } from '@functions/shared/notification-audience';
import { canSeeCategory } from '@functions/shared/push-audience';
import { choreDueKey, type ChoreRecord } from '@/lib/chores/dates';
import { openThisWeek } from '@/lib/chores/series';
import { householdDayZone, householdToday } from '@/lib/household-zone';

// Audit 3 EH-15: the guarded clock (HOMEHUB_TEST_NOW only against the emulator).
const getNow = () => serverNow();

const docsData = (snapshot: { docs: QueryDocumentSnapshot[] }): Array<Record<string, unknown> & { id: string }> => snapshot.docs.map(document => ({
  id: document.id,
  ...document.data(),
}));

export const aggregateHomeOverviewFacts = async (user: AuthorizedHouseholdUser): Promise<{
  generatedAt: string;
  facts: HomeOverviewFacts;
}> => {
  const now = getNow();
  const household = adminDb.collection('households').doc(user.householdId);
  const facts: HomeOverviewFacts = {};

  if (user.permissions['chores.view']) {
    const [choreSnapshot, home] = await Promise.all([household.collection('chores').get(), household.get()]);
    const chores = docsData(choreSnapshot);
    // Audit 3 HP3-3: the reader's open work this week in the household's day, the same
    // series rule as Home and the Household page (`openThisWeek`): a repeating chore's
    // pre-generated future days count once, overdue days each count.
    const zone = householdDayZone(typeof home.get('timeZone') === 'string' ? home.get('timeZone') : null);
    const today = householdToday(zone, now);
    const mine = chores.filter(chore => isAssignedTo(chore as AssigneeRecord, { uid: user.uid, email: user.email }) && chore.isCompleted !== true) as unknown as ChoreRecord[];
    const open = openThisWeek(mine, today).map(chore => ({ chore, due: choreDueKey(chore) }));
    const dated = open.filter(item => item.due !== '');
    facts.chores = {
      openThisWeek: open.length,
      overdue: dated.filter(item => item.due < today).length,
      dueToday: dated.filter(item => item.due === today).length,
      dueWithinSevenDays: dated.filter(item => item.due > today).length,
      urgent: dated
        .sort((left, right) => left.due.localeCompare(right.due))
        .slice(0, 5)
        .map(item => ({ label: label(item.chore.task, 'Assigned chore'), due: item.due })),
    };
  }

  if (user.permissions['shopping.view']) {
    const listsSnapshot = await household.collection('shopping-lists').get();
    const itemSnapshots = await Promise.all(listsSnapshot.docs.map(list => list.ref.collection('items').get()));
    const items = itemSnapshots.flatMap(docsData);
    facts.shopping = {
      activeLists: listsSnapshot.size,
      neededItems: items.filter(item => item.status !== 'purchased').length,
      recentlyPurchased: items.filter(item => {
        const created = toDate(item.createdAt);
        return item.status === 'purchased' && created && now.getTime() - created.getTime() <= 7 * DAY_MS;
      }).length,
      outstanding: items.filter(item => item.status !== 'purchased').slice(0, 5).map(item => label(item.name, 'Shopping item')),
    };

    const pantry = docsData(await household.collection('pantry-inventory').get());
    // Expiry days are household calendar days, so compare them in the household's zone.
    const timeZone = (await household.get()).get('timeZone');
    facts.pantry = summarizeOverviewPantry(pantry, now, typeof timeZone === 'string' ? timeZone : null);

    facts.barcode = { savedProducts: (await household.collection('barcode-library').count().get()).data().count };
  }

  if (user.permissions['maintenance.view']) {
    const [assetSnapshot, vehicleSnapshot] = await Promise.all([
      household.collection('home-assets').get(),
      household.collection('vehicles').get(),
    ]);
    // The same computation as the dashboard and Maintenance (household zone, snoozed not due).
    const timeZone = (await household.get()).get('timeZone');
    facts.maintenance = summarizeOverviewMaintenance(docsData(assetSnapshot), docsData(vehicleSnapshot), now, typeof timeZone === 'string' ? timeZone : null);
  }

  if (user.permissions['pets.view']) {
    const pets = await household.collection('pets').get();
    const logSnapshots = await Promise.all(pets.docs.flatMap(pet => [
      pet.ref.collection('feeding-logs').get(),
      pet.ref.collection('medication-logs').get(),
      pet.ref.collection('care-logs').get(),
    ]));
    const recentCareEntries = logSnapshots.flatMap(docsData).filter(entry => {
      const date = toDate(entry.date);
      return date && now.getTime() - date.getTime() <= 7 * DAY_MS;
    }).length;
    facts.pets = { totalPets: pets.size, recentCareEntries };
  }

  if (user.permissions['notifications.view']) {
    const notifications = docsData(await household.collection('notifications').get()).filter(notification => {
      const expires = toDate(notification.expiresAt);
      // `audience` when present ([uid] or ['*']), else the legacy targeting;
      // the same check as the bell, center and push sender.
      const targetMatches = isAddressedToMember(notification, { uid: user.uid, email: user.email }) &&
        // Audit 3 HH-05: only categories the member may view (as the bell and the rules).
        canSeeCategory(notification.category, (permission) => Boolean(user.permissions[permission]));
      const dismissedBy = notification.dismissedBy && typeof notification.dismissedBy === 'object' ? notification.dismissedBy as Record<string, unknown> : {};
      return targetMatches && (!expires || expires > now) && !notification.resolvedAt && !dismissedBy[user.uid];
    });
    facts.notifications = {
      unread: notifications.filter(notification => {
        const readBy = notification.readBy && typeof notification.readBy === 'object' ? notification.readBy as Record<string, unknown> : {};
        return !readBy[user.uid] && notification.isRead !== true;
      }).length,
      urgent: notifications.filter(notification => notification.category === 'maintenance' || notification.category === 'system')
        .slice(0, 5).map(notification => label(notification.title || notification.message, 'Notification')),
    };
  }

  if (user.permissions['household.manageMembers']) {
    const members = docsData(await household.collection('members').get());
    facts.household = {
      activeMembers: members.filter(member => member.status !== 'pending' && member.role !== 'newuser').length,
      pendingApprovals: members.filter(member => member.status === 'pending' || member.role === 'newuser').length,
    };
    if (user.permissions['household.manageInvites']) {
      const invites = await adminDb.collection('inviteCodes').where('householdId', '==', user.householdId).get();
      facts.household.activeInvites = docsData(invites).filter(invite => !invite.revokedAt && (toDate(invite.expiresAt)?.getTime() || 0) > now.getTime()).length;
    }
  }

  return { generatedAt: now.toISOString(), facts };
};
