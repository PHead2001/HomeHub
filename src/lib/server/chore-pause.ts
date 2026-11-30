import 'server-only';

import type { Firestore } from 'firebase-admin/firestore';
import { safeTimeZone } from '@functions/shared/calendar';
import { storedOccurrenceKey } from '@functions/shared/ids';
import { effectiveDueDay } from '@functions/shared/missed';
import { normalizeRecurrence } from '@functions/shared/recurrence';
import { withSkippedOccurrences } from '@functions/shared/skips';
import { isDocId } from '@functions/shared/push-media';
import { householdToday } from '@/lib/chores/completion';
import { assignedToMember, checkPauseRange, pauseFits, pauseKeys, pausePlan, withoutSkippedOccurrences, type PauseOpenDay, type PauseOutcome, type PauseTemplate } from '@/lib/chores/pause';
import { getMemberPermissions } from '@/lib/permissions';
import { memberIsCurrent } from '@/lib/guest-pass';
import type { HouseholdMember, HouseholdPermission } from '@/lib/types';

/**
 * Away / sick pause (CH-32) through the Admin SDK. The caller is whoever the ID token
 * proved (the server action requires `chores.edit`): a member pauses their own chores;
 * pausing someone else's also needs `chores.delete` (it deletes their days, like
 * deleting days does), checked here against the stored member record. One transaction:
 * every template of the member's repeating chores records the range's occurrence keys
 * as skipped, and every open generated day of a repeating chore that is the member's and
 * due in the range now (also one moved into the range, or reassigned to them from someone
 * else's series) is deleted with its key skipped, so nothing comes back (`pausePlan`).
 * A day already swapped or reassigned to someone else, or moved out of the range, is left
 * alone (and not skipped), and completed days are never touched. Who a record belongs to
 * is judged like upkeep: an older record still carrying an assignee email is the member's
 * only when it matches their contact document (`assignedToMember`).
 * Resume removes the member's scheduled keys; upkeep then generates the days again.
 */

export type PauseInput = { memberUid?: unknown; from?: unknown; to?: unknown; resume?: unknown };

export type { PauseOutcome } from '@/lib/chores/pause';

export class ChorePauseError extends Error {
  constructor(readonly code: 'invalid' | 'not-found') {
    super(code);
    this.name = 'ChorePauseError';
  }
}

export async function pauseChoresAs(db: Firestore, householdId: string, caller: { uid: string }, input: PauseInput, now: Date): Promise<PauseOutcome> {
  if (!isDocId(householdId)) throw new ChorePauseError('invalid');
  const memberUid = input?.memberUid;
  if (typeof memberUid !== 'string' || !isDocId(memberUid)) throw new ChorePauseError('invalid');
  const resume = input.resume === true;
  const house = db.collection('households').doc(householdId);
  return db.runTransaction(async tx => {
    const [home, callerSnap, targetSnap] = await tx.getAll(house, house.collection('members').doc(caller.uid), house.collection('members').doc(memberUid));
    if (!home.exists || home.get('deletingAt')) throw new ChorePauseError('not-found');
    const permissions: Partial<Record<HouseholdPermission, boolean>> = callerSnap.exists ? getMemberPermissions(callerSnap.data() as HouseholdMember) : {};
    if (!permissions['chores.edit']) return { status: 'refused', reason: 'forbidden' };
    // Someone else's chores: pausing deletes their days, the same right as deleting days.
    if (memberUid !== caller.uid && !permissions['chores.delete']) return { status: 'refused', reason: 'forbidden' };
    const target = targetSnap.exists ? targetSnap.data() as HouseholdMember : null;
    if (!target || !memberIsCurrent(target, now.getTime())) return { status: 'refused', reason: 'not-member' };

    const timeZone = safeTimeZone(home.get('timeZone'));
    const today = householdToday(now, timeZone);
    const checked = checkPauseRange({ from: input.from, to: input.to }, today);
    if (!checked.ok) return { status: 'refused', reason: checked.reason };

    const [templatesSnap, membersSnap, contactSnap] = await Promise.all([
      tx.get(house.collection('chore-templates')),
      tx.get(house.collection('members')),
      tx.get(house.collection('members').doc(memberUid).collection('private').doc('contact')),
    ]);
    // Who can take a rotation turn (CH-28), as upkeep judges it (APPROVED in
    // functions/src/reminders.ts): active approved members, guests included while their pass
    // runs (HO-14: an ended pass takes no turn, even before the sweep removes it), not kid profiles.
    const eligibleUids = new Set(membersSnap.docs.filter(doc => memberIsCurrent(doc.data(), now.getTime()) && doc.get('kind') !== 'identity'
      && ['owner', 'admin', 'member', 'child', 'guest'].includes(String(doc.get('role')))).map(doc => doc.id));
    // The member's email comes only from their protected contact document, as in upkeep:
    // an older record carrying an email is theirs only when it is this one.
    const contactEmail = contactSnap.exists ? contactSnap.get('email') : null;
    const memberEmail = typeof contactEmail === 'string' && contactEmail.trim() ? contactEmail.trim().toLowerCase() : null;
    const templates: PauseTemplate[] = templatesSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    const scheduled = pauseKeys(templates, memberUid, memberEmail, checked.range, today, uid => eligibleUids.has(uid));
    const byId = new Map(templatesSnap.docs.map(doc => [doc.id, doc]));
    const repeating = (templateId: string) => {
      const template = byId.get(templateId);
      return template !== undefined && normalizeRecurrence(template.get('recurrence'), today) !== null;
    };
    // Open generated days of repeating chores, judged by the day they are due now.
    const open = await tx.get(house.collection('chores').where('isCompleted', '==', false));
    const openDays: PauseOpenDay[] = open.docs.flatMap(doc => {
      const data = doc.data();
      if (data.sourceType !== undefined && data.sourceType !== null) return [];
      const key = storedOccurrenceKey(doc.id, data);
      const templateId = typeof data.templateId === 'string' && data.templateId ? data.templateId : key?.slice(0, key.indexOf('|'));
      // Each document on its own: a legacy household can hold several open chores with one
      // key (scripts/ops/chore-id-move.mjs keeps collisions under numbered ids).
      if (!key || !templateId || !repeating(templateId)) return [];
      return [{ id: doc.id, key, templateId, due: effectiveDueDay(data, timeZone), mine: assignedToMember(data, memberUid, memberEmail) }];
    });
    const { keys, remove, days } = pausePlan(scheduled, openDays, checked.range, resume);

    if (resume) {
      for (const [templateId, add] of keys) {
        const snap = byId.get(templateId)!;
        tx.update(snap.ref, { skippedOccurrences: withoutSkippedOccurrences(snap.get('skippedOccurrences'), add) });
      }
      return { status: 'resumed', templates: keys.size, days };
    }

    for (const [templateId, add] of keys) {
      if (!pauseFits(byId.get(templateId)!.get('skippedOccurrences'), add, today)) return { status: 'refused', reason: 'too-many' };
    }
    for (const [templateId, add] of keys) {
      const snap = byId.get(templateId)!;
      tx.update(snap.ref, { skippedOccurrences: withSkippedOccurrences(snap.get('skippedOccurrences'), add, today) });
    }
    remove.forEach(id => tx.delete(house.collection('chores').doc(id)));
    return { status: 'paused', templates: keys.size, removed: remove.length, days };
  });
}
