/**
 * Search results you can act on (QA3-5). When a search's best result is a pet, an asset or
 * vehicle, or a pantry or shopping product, the palette offers what is likely next for it,
 * from what the palette has already read (no read per keystroke):
 * - a pet: Feed (its portion; the preview shows the meal), its due dose, Log a walk,
 *   "When was … last fed?" and Open profile;
 * - an asset or vehicle: Mark done for each actionable schedule, and its service history
 *   with the specs stored on it;
 * - a pantry or shopping product: its pantry stock with Used one, and the lists it is on.
 * Each action is the one the record's own button runs; the caller passes only what the member
 * may do (`canLogPets`, permission-filtered `schedules`, `canUsePantry`). Pure: no React.
 */
import type { EverydayCourse, EverydaySchedule } from '@/lib/dashboard/everyday';
import { foldAccents, type QuickAddPet } from '@/lib/dashboard/quick-add';
import { productName } from '@/lib/products/normalise';
import { daysUntilDay, type PantryProduct } from '@/lib/shopping/pantry-batches';
import { expiryWhen } from '@/lib/shopping/overview';
import { PANTRY_HREF } from '@/lib/dashboard/links';

/** A search entry as the palette's index holds it (`IndexEntry` in use-command-index). */
export type IndexEntry = {
  id: string;
  label: string;
  detail?: string;
  href: string;
  hitId?: string;
  group: 'Chores' | 'Rooms' | 'Shopping' | 'Pantry' | 'Pets' | 'Maintenance';
  specs?: string;
};

export type ResultAct<T> =
  | { kind: 'feed'; pet: QuickAddPet }
  | { kind: 'dose'; pet: QuickAddPet; course: EverydayCourse }
  | { kind: 'walk'; pet: QuickAddPet }
  | { kind: 'ask'; text: string }
  | { kind: 'open'; href: string }
  | { kind: 'service'; schedule: EverydaySchedule<T> }
  | { kind: 'pantry'; product: PantryProduct };

export type ResultAction<T> = { id: string; label: string; detail?: string; act: ResultAct<T> };

/** A course with the dose Give dose would preselect, when it is due and not yet given. */
export type DueCourse = EverydayCourse & { due: string | null };

export type ResultContext<T> = {
  pets: readonly QuickAddPet[];
  /** `pets.addLogs`: Feed, a dose and Log a walk. */
  canLogPets: boolean;
  /** Null when the courses were not read: no dose is offered. */
  courses: readonly DueCourse[] | null;
  /** Only the schedules the member may mark done (`maintenance.edit` and `maintenance.createLogs`). */
  schedules: readonly EverydaySchedule<T>[];
  /** Null when the pantry was not read. */
  pantry: readonly PantryProduct[] | null;
  /** `shopping.edit`: Used one. */
  canUsePantry: boolean;
  /** Every search entry (the lists a product is on come from its Shopping entries). */
  entries: readonly IndexEntry[];
  today: string;
  timeZone?: string | null;
};

const ACTION_GROUPS = new Set<IndexEntry['group']>(['Pets', 'Maintenance', 'Pantry', 'Shopping']);
const words = (value: string) => foldAccents(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The result to offer actions for: the best-ranked result, when it is a pet, an asset or
 * vehicle, or a product (not a list) and every typed word starts one of its name's words
 * ("pix", "hvac", "greek yog"). Anything else: null, and search stays as it was.
 */
export function actionFocus(ranked: readonly IndexEntry[], search: string): IndexEntry | null {
  const top = ranked[0];
  if (!top || !ACTION_GROUPS.has(top.group) || top.id.startsWith('list-')) return null;
  const typed = words(search);
  if (typed.length === 0) return null;
  const named = words(top.label);
  return typed.every((word) => named.some((part) => part.startsWith(word))) ? top : null;
}

const MAX_DOSES = 2;
const MAX_SCHEDULES = 3;
const MAX_LISTS = 2;

/** "1 can", "1.5 cups" from a pet's portion (unit names are stored plural: "Cans", "Cups"). */
export function portionText(portion: QuickAddPet['portion']): string | null {
  if (!portion || !(portion.amount > 0) || !portion.unit) return null;
  const unit = portion.unit.toLowerCase();
  return `${portion.amount} ${portion.amount === 1 && unit.endsWith('s') ? unit.slice(0, -1) : unit}`;
}

export function resultActions<T>(entry: IndexEntry, context: ResultContext<T>): ResultAction<T>[] {
  if (entry.group === 'Pets') return petActions(entry, context);
  if (entry.group === 'Maintenance') return maintenanceActions(entry, context);
  return productActions(entry, context);
}

function petActions<T>(entry: IndexEntry, context: ResultContext<T>): ResultAction<T>[] {
  const pet = context.pets.find((candidate) => `pet-${candidate.id}` === entry.id);
  if (!pet) return [];
  const actions: ResultAction<T>[] = [];
  if (context.canLogPets) {
    const portion = portionText(pet.portion);
    actions.push({ id: `feed-${pet.id}`, label: `Feed ${pet.name}${portion ? ` (${portion})` : ''}`, act: { kind: 'feed', pet } });
    for (const course of (context.courses ?? []).filter((candidate) => candidate.petId === pet.id && candidate.due).slice(0, MAX_DOSES)) {
      actions.push({ id: `dose-${course.id}`, label: `Give ${course.name}${course.dosage ? ` (${course.dosage})` : ''}`, detail: `Due ${course.due}`, act: { kind: 'dose', pet, course } });
    }
    actions.push({ id: `walk-${pet.id}`, label: `Log a walk for ${pet.name}`, act: { kind: 'walk', pet } });
  }
  actions.push({ id: `last-fed-${pet.id}`, label: `When was ${pet.name} last fed?`, act: { kind: 'ask', text: `When was ${pet.name} last fed?` } });
  actions.push({ id: `profile-${pet.id}`, label: `Open ${pet.name}'s profile`, act: { kind: 'open', href: entry.href } });
  return actions;
}

function maintenanceActions<T>(entry: IndexEntry, context: ResultContext<T>): ResultAction<T>[] {
  const actions: ResultAction<T>[] = context.schedules
    .filter((schedule) => schedule.ownerId === entry.id)
    .slice(0, MAX_SCHEDULES)
    .map((schedule) => ({ id: `service-${schedule.key}`, label: `Mark done: ${schedule.name}`, detail: 'Logs the service today and moves the reminder', act: { kind: 'service', schedule } }));
  actions.push({ id: `history-${entry.id}`, label: entry.specs ? 'Service history and specs' : 'Service history', detail: entry.specs, act: { kind: 'open', href: entry.href } });
  return actions;
}

function productActions<T>(entry: IndexEntry, context: ResultContext<T>): ResultAction<T>[] {
  const key = productName(entry.label).key;
  if (!key) return [];
  const actions: ResultAction<T>[] = [];
  for (const product of (context.pantry ?? []).filter((candidate) => productName(candidate.name).key === key && candidate.totalPackages > 0)) {
    const days = product.nextExpiry ? daysUntilDay(product.nextExpiry, context.today, context.timeZone) : null;
    const stock = `${product.totalPackages} in the ${product.location.toLowerCase()}${days === null ? '' : ` · expires ${expiryWhen(days)}`}`;
    actions.push(context.canUsePantry
      ? { id: `use-${product.key}`, label: `Used one ${product.name}`, detail: stock, act: { kind: 'pantry', product } }
      : { id: `stock-${product.key}`, label: `${product.name} in the pantry`, detail: stock, act: { kind: 'open', href: PANTRY_HREF } });
  }
  const onLists = context.entries
    .filter((candidate) => candidate.group === 'Shopping' && candidate.hitId && candidate.id !== entry.id && productName(candidate.label).key === key)
    .slice(0, MAX_LISTS);
  for (const item of onLists) {
    actions.push({ id: `on-list-${item.id}`, label: `${item.label} is on ${item.detail || 'a list'}`, act: { kind: 'open', href: item.href } });
  }
  return actions;
}
