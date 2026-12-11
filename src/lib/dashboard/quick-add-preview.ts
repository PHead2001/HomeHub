/**
 * What the command palette's quick-add preview card says (H13), from the intent
 * alone, so the deterministic parser, the AI reader and the card are tested
 * together. Pure: no Firebase or React.
 */
import { DEFAULT_PORTION, formatPortion } from '../pets/care';
import type { PortionUnit } from '../pets/types';
import { describeRepeat, type MaintenanceTarget, type QuickAddIntent, type QuickAddMember, type QuickAddVehicle } from './quick-add';

/** Palette index collections a preview can depend on. */
export const INDEX_SECTIONS = ['members', 'lists', 'pets', 'rooms', 'vehicles', 'assets'] as const;
export type IndexSection = (typeof INDEX_SECTIONS)[number];

/** What each quick-add kind picks from (its preview's choices and its write). */
const NEEDS: Record<QuickAddIntent['kind'], readonly IndexSection[]> = {
  chore: ['members', 'rooms'],
  maintenance: ['vehicles', 'assets'],
  shopping: ['lists'],
  feeding: ['pets'],
};

const SECTION_WORDS: Record<IndexSection, string> = {
  members: 'members',
  lists: 'shopping lists',
  pets: 'pets',
  rooms: 'rooms',
  vehicles: 'vehicles',
  assets: 'home assets',
};

/**
 * True when a section's read cannot be trusted as the household's records: the
 * read failed (`null`), or it came back empty from the offline cache, which only
 * holds what this device has seen and so cannot prove there are none. A cached
 * read that has records is kept: it is what the member last saw.
 */
export function sectionUnreadable(result: { empty: boolean; metadata: { fromCache: boolean } } | null): boolean {
  return result === null || (result.empty && result.metadata.fromCache);
}

/**
 * Every one of these reads is known (none failed, none an empty offline cache), so the
 * records they make up can be trusted, e.g. the chores, rooms, templates and members a
 * chores question is answered from (QA3-1).
 */
export function allReadable(results: ReadonlyArray<{ empty: boolean; metadata: { fromCache: boolean } } | null>): boolean {
  return results.every((result) => !sectionUnreadable(result));
}

/** The failed sections this intent depends on (empty when it can trust what loaded). */
export function failedSectionsFor(intent: QuickAddIntent, failed: readonly IndexSection[]): IndexSection[] {
  return NEEDS[intent.kind].filter((section) => failed.includes(section));
}

/**
 * The vehicle or asset a maintenance preview starts with: the one the sentence
 * named, else the household's only vehicle for a mileage reading, else none.
 * Derived from the loaded records (not frozen when the card opened), so the only
 * vehicle is preselected even if the records arrived after the card.
 */
export function defaultMaintenanceTarget(intent: QuickAddIntent, vehicles: readonly QuickAddVehicle[]): MaintenanceTarget | null {
  if (intent.kind !== 'maintenance') return null;
  if (intent.target) return intent.target;
  // A name that fits several records is never resolved for the member.
  if (intent.targetQuery) return null;
  if (intent.mileage !== null && vehicles.length === 1) return { kind: 'vehicle', vehicle: vehicles[0] };
  return null;
}

/**
 * Why Confirm is unavailable on a quick-add preview, or null when it can save.
 * The vehicles, assets, members, rooms and lists the preview picks from come from
 * the palette's index; until it has loaded, a choice made now could be wrong (a
 * mileage saved as a general log because no vehicle was known yet), so every kind
 * waits for it. A mileage then needs a vehicle when the household has any.
 */
export function quickAddConfirmBlocker({
  intent,
  indexLoading,
  vehicleCount,
  chosenTarget,
  chosenAssignee = null,
  failedSections = [],
}: {
  intent: QuickAddIntent;
  indexLoading: boolean;
  vehicleCount: number;
  chosenTarget: MaintenanceTarget | null;
  /** The assignee picked in the preview (needed when the sentence's name was ambiguous). */
  chosenAssignee?: QuickAddMember | null;
  /**
   * Index sections whose read failed. A failure is never treated as "none": a
   * mileage would otherwise be saved as a general log because no vehicle loaded.
   */
  failedSections?: readonly IndexSection[];
}): string | null {
  if (indexLoading) return "Loading your household's members, rooms, lists and vehicles…";
  const missing = failedSectionsFor(intent, failedSections);
  if (missing.length > 0) return failedSectionsMessage(missing);
  if (intent.kind === 'maintenance' && intent.targetQuery && !intent.target && !chosenTarget) {
    return `More than one ${intent.mileage !== null ? 'vehicle' : 'vehicle or asset'} matches ${intent.targetQuery}. Choose which one.`;
  }
  if (intent.kind === 'chore' && intent.assigneeQuery && !intent.assignee && !chosenAssignee) {
    return `More than one member is called ${intent.assigneeQuery}. Choose who this chore is for.`;
  }
  if (intent.kind === 'maintenance' && intent.mileage !== null && vehicleCount > 0 && chosenTarget?.kind !== 'vehicle') {
    return 'Choose the vehicle this reading belongs to.';
  }
  return null;
}

/** "Couldn't load your household's vehicles…" for the sections a preview needs but could not read. */
function failedSectionsMessage(missing: readonly IndexSection[]): string {
  const words = missing.map((section) => SECTION_WORDS[section]);
  const list = words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
  return `Couldn't load your household's ${list}, so this can't be saved yet. Try again, or close the palette and open it again.`;
}

export const maintenanceTargetName = (target: MaintenanceTarget | null | undefined) =>
  target ? (target.kind === 'vehicle' ? target.vehicle.name : target.asset.name) : null;

/** The amount to log: the one in the sentence, else the pet's usual portion, else the Pets default. */
/** "20 min ago", "1 h ago", "1 h 30 min ago" (QA3-4). */
export function minutesAgoLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h ago` : `${hours} h ${rest} min ago`;
}

export function feedingPortion(intent: Extract<QuickAddIntent, { kind: 'feeding' }>): { amount: number; unit: PortionUnit } {
  if (intent.amount !== null) return { amount: intent.amount, unit: intent.unit ?? intent.pet.portion?.unit ?? DEFAULT_PORTION.unit };
  return intent.pet.portion ?? DEFAULT_PORTION;
}

/** The preview card's title and detail line for a quick-add suggestion. */
export function describeIntent(intent: QuickAddIntent, self: QuickAddMember | null): { title: string; detail: string } {
  switch (intent.kind) {
    case 'shopping':
      return {
        title: `Add ${intent.items.map((item) => {
          // A unit the sentence gave shows with the name: "2 × Milk (1 gallon)" (QA3-4).
          const name = item.size && item.sizeUnit ? `${item.name} (${item.size} ${item.sizeUnit})` : item.name;
          return item.quantity > 1 ? `${item.quantity} × ${name}` : name;
        }).join(', ')}`,
        detail: intent.list ? `to ${intent.list.name}` : 'No shopping list yet',
      };
    case 'feeding': {
      const portion = feedingPortion(intent);
      // The named food shows, so "wet" is never silently ignored (QA-4).
      return { title: `Log a meal for ${intent.pet.name}`, detail: `${formatPortion(portion.amount, portion.unit)}${intent.food ? `, ${intent.food.toLowerCase()} food` : ''}, ${intent.minutesAgo ? minutesAgoLabel(intent.minutesAgo) : 'now'}` };
    }
    case 'chore': {
      if (intent.assigneeQuery && !intent.assignee) {
        const first = new Date(`${intent.dueDate}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
        const when = intent.repeat ? `repeats ${describeRepeat(intent.repeat)}, first ${first}` : `due ${first}`;
        return { title: `${intent.repeat ? 'Repeating chore' : 'Chore'}: ${intent.task}`, detail: `${when} · for which ${intent.assigneeQuery}?${intent.room ? ` · ${intent.room.name}` : ''}` };
      }
      const who = intent.assignee ?? self;
      const first = new Date(`${intent.dueDate}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
      const when = intent.repeat ? `repeats ${describeRepeat(intent.repeat)}, first ${first}` : `due ${first}`;
      return { title: `${intent.repeat ? 'Repeating chore' : 'Chore'}: ${intent.task}`, detail: `${when}${who ? ` · for ${who.name}` : ''}${intent.room ? ` · ${intent.room.name}` : ''}` };
    }
    case 'maintenance': {
      const parts = [
        intent.mileage ? `at ${intent.mileage.toLocaleString()} miles` : null,
        maintenanceTargetName(intent.target) ?? (intent.targetQuery ? `which ${intent.targetQuery}?` : 'General log'),
        'today',
      ].filter(Boolean);
      return { title: `Log maintenance: ${intent.title}`, detail: parts.join(' · ') };
    }
  }
}

type Item = { name: string; quantity: number };

/** Editable preview chips (QA-19): remove one item. At least one always stays. */
export function removeChip(items: readonly Item[], index: number): Item[] {
  if (items.length <= 1 || index < 0 || index >= items.length) return [...items];
  return items.filter((_, at) => at !== index);
}

/** Splits an item whose name holds "and" or "&" ("Dry cleaning and milk") into one item per part (QA-19). */
export function splitChip(items: readonly Item[], index: number): Item[] {
  const item = items[index];
  if (!item) return [...items];
  const parts = item.name.split(/\s+(?:and|&)\s+/i).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return [...items];
  const pieces = parts.map((part) => ({ name: part.charAt(0).toUpperCase() + part.slice(1), quantity: 1 }));
  return [...items.slice(0, index), ...pieces, ...items.slice(index + 1)];
}

/** True when an item can be split ("Mac and cheese" can, on purpose: the member decides). */
export const canSplitChip = (item: Item) => /\s(?:and|&)\s/i.test(item.name);

/** Joins every item into one ("Mac" + "Cheese" → "Mac and cheese"), as the member asked (QA-19). */
export function joinChips(items: readonly Item[]): Item[] {
  if (items.length < 2) return [...items];
  const names = items.map((item, at) => (at === 0 ? item.name : item.name.charAt(0).toLowerCase() + item.name.slice(1)));
  return [{ name: `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`, quantity: 1 }];
}

/**
 * Why a stacked preview (QA-25) cannot be confirmed yet: the index is still loading,
 * or an entry needs a choice the stack does not ask for (which Sam, which vehicle for
 * a reading). Those are added on their own, where the preview asks.
 */
export function batchBlocker(intents: readonly QuickAddIntent[], context: { indexLoading: boolean; vehicleCount: number; failedSections?: readonly IndexSection[] }): string | null {
  if (context.indexLoading) return 'Loading your household…';
  // A section that failed to load is never read as "none" (a reading saved as a general
  // log because the vehicles could not be read), exactly as in the single preview.
  const missing = [...new Set(intents.flatMap((intent) => failedSectionsFor(intent, context.failedSections ?? [])))];
  if (missing.length > 0) return failedSectionsMessage(missing);
  for (const intent of intents) {
    if (intent.kind === 'chore' && intent.assigneeQuery && !intent.assignee) return `"${intent.assigneeQuery}" fits more than one person. Remove "${intent.task}" here and add it on its own to choose.`;
    if (intent.kind === 'maintenance' && intent.targetQuery && !intent.target) return `"${intent.targetQuery}" fits more than one record. Remove "${intent.title}" here and add it on its own to choose.`;
    if (intent.kind === 'maintenance' && intent.mileage !== null && !intent.target && context.vehicleCount > 0) return `A reading needs its vehicle. Remove "${intent.title}" here and add it on its own to choose.`;
    if (intent.kind === 'shopping' && !intent.list) return 'There is no shopping list to add to yet.';
  }
  return null;
}
