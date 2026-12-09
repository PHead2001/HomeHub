/**
 * What a person is told when a scanner write that waited on this device synced and the
 * server answered that it did nothing (docs/modules/shopping/README.md, "Personal offline
 * queue"): the product was no longer in the pantry, a batch needs the Pantry page, the list
 * was removed, or the item an addition named changed. Applied changes say nothing more (the
 * scan already said "saved on this device"). Pure; unit tested.
 */
import { isPetsKind, isShoppingAddKind, type QueuedScannerIntent } from './personal-queue';

const nameOf = (entry: Pick<QueuedScannerIntent, 'intent' | 'meta'>, data: Record<string, unknown>): string => {
  const fromAnswer = typeof data.name === 'string' ? data.name : null;
  // The Shopping page keeps the item's shown name on this device only (`meta`, EH-23).
  const fromMeta = typeof entry.meta?.name === 'string' ? entry.meta.name : null;
  const fromIntent = typeof entry.intent.name === 'string' ? entry.intent.name : null;
  const entries = Array.isArray(entry.intent.entries) ? entry.intent.entries as Array<{ name?: unknown }> : [];
  const fromEntries = typeof entries[0]?.name === 'string' ? entries[0].name : null;
  return fromAnswer ?? fromMeta ?? fromIntent ?? fromEntries ?? 'That product';
};

/** The pet a Pets intent was for, as its screen named it (never an id). */
const petNameOf = (entry: Pick<QueuedScannerIntent, 'intent'>): string => {
  const display = entry.intent.display as { petName?: unknown } | undefined;
  return typeof display?.petName === 'string' && display.petName ? display.petName : 'Your pet';
};

const DOSE_REFUSALS: Record<string, string> = {
  missing: 'the course was removed.',
  finished: 'the course was finished.',
  occurrence: 'the schedule changed.',
  future: 'its time was in the future.',
  'too-old': 'it was more than 7 days ago.',
  conflict: 'the course changed at the same moment.',
};

export function lateAnswerNotice(entry: Pick<QueuedScannerIntent, 'capability' | 'intent' | 'meta'>, data: unknown): string | null {

  if (!data || typeof data !== 'object') return null;
  const answer = data as Record<string, unknown>;
  const name = nameOf(entry, answer);
  switch (entry.capability) {
    case 'pantry.useUp':
      if (answer.status === 'not_stocked') return `Your Used up of ${name} synced, but it was not in the pantry any more.`;
      if (answer.status === 'needs_phone') return `Your Used up of ${name} was not applied: change that batch on the Pantry page.`;
      return null;
    case 'pantry.restock':
      if (answer.status === 'needs_phone') return `Your Restock of ${name} was not applied: change that batch on the Pantry page.`;
      return null;
    case 'card.pantry':
      if (answer.status === 'needs_phone') return `Your Put in pantry of ${name} was not applied: change that batch on the Pantry page.`;
      return null;
    // The Pantry page (EH-23): a change made against a batch that changed before it synced.
    case 'pantry.useOne':
      if (answer.status === 'not_stocked') return `Your Used one of ${name} synced, but there was none left.`;
      if (answer.status === 'needs_phone') return `Your Used one of ${name} was not applied: change it again on the Pantry page.`;
      return null;
    case 'pantry.addOne':
      if (answer.status === 'gone') return `Your One more of ${name} was not applied: it was removed before it synced.`;
      if (answer.status === 'needs_phone') return `Your One more of ${name} was not applied: change it again on the Pantry page.`;
      return null;
    case 'pantry.outOf':
      if (answer.status === 'not_stocked') return `Your Out of this of ${name} synced, but there was none left.`;
      if (answer.status === 'needs_phone') return `Your Out of this of ${name} was not applied: change it again on the Pantry page.`;
      return null;
    case 'pantry.edit':
      if (answer.status === 'gone') return `Your edit of ${name} was not saved: it was removed before it synced.`;
      if (answer.status === 'needs_phone') return `Your edit of ${name} was not saved: edit it again on the Pantry page.`;
      return null;
    case 'pantry.move':
      if (answer.status === 'gone') return `Your move of ${name} was not applied: it was removed before it synced.`;
      return null;
    case 'shopping.clear':
      if (answer.status === 'gone') return 'Your Clear purchased was not applied: that list was removed before it synced.';
      return null;
    case 'library.update':
      if (answer.status === 'gone') return `Your correction was not saved: ${name} was removed from the library before it synced.`;
      return null;
    case 'pets.feed': {
      // Asked "Feed again?" after the wait: nothing was written (someone fed since, or the day's meals are done).
      const pet = petNameOf(entry);
      if (answer.status === 'needsConfirm') return `${pet}'s feeding from this device was not logged: ${pet} was already fed. Feed again from the card if it was another meal.`;
      return null;
    }
    case 'pets.dose.give': {
      const pet = petNameOf(entry);
      const medication = typeof entry.intent.medication === 'string' && entry.intent.medication ? entry.intent.medication : 'The dose';
      if (answer.status === 'needsConfirm') return `${medication} for ${pet} was not recorded: that dose was already given. Open Give dose if this was another one.`;
      if (answer.status === 'refused') return `${medication} for ${pet} was not recorded: ${DOSE_REFUSALS[String(answer.reason)] ?? 'HomeHub refused it.'}`;
      return null;
    }
    case 'shopping.add':
    case 'card.list':
    case 'list.add':
      if (answer.status === 'gone') return `${name} was not added: that list was removed before it synced.`;
      if (answer.status === 'target_changed') return `${name} was not added: the item it was meant for changed before it synced.`;
      return null;
    case 'shopping.tick':
      if (answer.status === 'already') return typeof answer.byName === 'string' && answer.byName ? `${name} was already bought by ${answer.byName}.` : `${name} was already in the cart.`;
      if (answer.status === 'gone') return `Your tick of ${name} was not applied: it was removed from the list before it synced.`;
      return null;
    case 'shopping.untick':
      if (answer.status === 'gone') return `Your Not bought of ${name} was not applied: it was removed from the list before it synced.`;
      return null;
    case 'shopping.editItem':
      if (answer.status === 'gone') return `Your edit of ${name} was not saved: it was bought or removed before it synced.`;
      return null;
    default:
      // The rest of a person's Pets writes (EH-23 part 2): an operation that refused once it synced.
      if (isPetsKind(entry.capability) && answer.status === 'refused') return petsRefusedNotice(entry, String(answer.reason ?? ''));
      return null;
  }
}

/** What a Pets write that waited on this device was, in the words its screen used. */
const PETS_WRITE_WORDS: Partial<Record<QueuedScannerIntent['capability'], string>> = {
  'pets.note.add': 'note',
  'pets.note.pin': 'pin',
  'pets.note.unpin': 'unpin',
  'pets.note.editPinned': 'note edit',
  'pets.note.delete': 'note removal',
  'pets.weight.add': 'weight',
  'pets.log.delete': 'removal',
  'pets.log.correctTime': 'time correction',
  'pets.dose.oneOff': 'one-off dose',
  'pets.course.edit': 'course change',
  'pets.course.finish': 'Finish',
  'pets.course.resume': 'Resume',
  'pets.medication.confirmLegacy': 'schedule',
  'pets.medication.finishLegacy': 'Finish',
  'pets.medication.mergeLegacy': 'merge',
  'pets.pet.create': 'new pet',
  'pets.profile.edit': 'edit',
};

const PETS_REFUSALS: Record<string, string> = {
  gone: 'it was removed before it synced.',
  changed: 'someone changed it before it synced.',
  missing: 'the course was removed before it synced.',
  'not-active': 'the course was finished before it synced.',
  'pin-limit': 'there were already as many pinned notes as allowed.',
  'duplicate-name': 'another pet already has that name.',
  invalid: 'what was entered could not be saved.',
  future: 'its time was in the future.',
  'too-old': 'it was more than 7 days ago.',
};

function petsRefusedNotice(entry: Pick<QueuedScannerIntent, 'capability' | 'intent'>, reason: string): string {
  const pet = petNameOf(entry);
  const what = PETS_WRITE_WORDS[entry.capability] ?? 'change';
  return `Your ${what} for ${pet} was not saved: ${PETS_REFUSALS[reason] ?? 'HomeHub refused it.'}`;
}

export type LateAddToCategorize = { uid: string; householdId: string; listId: string; items: Array<{ itemId: string; name: string }> };

/**
 * The late answers (not handed to a waiting scan) of additions the server applied with new
 * items saved under Other for the caller's AI call (`pendingCategory`): the scan's screen
 * never saw them, so the scanner client asks for their categories itself. Pure; unit tested.
 */
export function lateAddsToCategorize(
  results: ReadonlyMap<string, { entry: Pick<QueuedScannerIntent, 'capability' | 'uid' | 'householdId' | 'intent'>; outcome: string; result: { ok: boolean; data?: unknown } }>,
  handed: ReadonlySet<string>,
): LateAddToCategorize[] {
  const late: LateAddToCategorize[] = [];
  for (const [key, { entry, outcome, result }] of results) {
    if (handed.has(key) || outcome !== 'delete' || !result.ok || !isShoppingAddKind(entry.capability)) continue;
    const data = result.data as { status?: unknown; listId?: unknown; items?: unknown } | null;
    if (!data || data.status !== 'added' || !Array.isArray(data.items)) continue;
    const listId = typeof data.listId === 'string' ? data.listId : typeof entry.intent.listId === 'string' ? entry.intent.listId : null;
    if (!listId) continue;
    const items = (data.items as Array<{ itemId?: unknown; name?: unknown; created?: unknown; pendingCategory?: unknown }>)
      .filter((item) => item.created === true && item.pendingCategory === true && typeof item.itemId === 'string' && typeof item.name === 'string')
      .map((item) => ({ itemId: item.itemId as string, name: item.name as string }));
    if (items.length > 0) late.push({ uid: entry.uid, householdId: entry.householdId, listId, items });
  }
  return late;
}
