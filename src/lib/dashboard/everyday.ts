/**
 * Everyday sentences quick add reads without AI (QA3-4): things that just happened to a pet,
 * a scheduled maintenance item or the pantry, and a message to the house. Each reading names
 * the record it acts on, found in what the palette has already read (pets, their medication
 * courses, the maintenance schedules, the pantry); the palette then runs the same server
 * operation as the button on that record's screen, after a preview and Confirm.
 *
 * - "walked Maple", "brushed Pixel", "gave Maple a bath", "took Maple for a walk": a care entry.
 * - "gave Pixel his flea dose", "dosed Maple": a dose of the pet's active course that matches
 *   the words (the only one when none are named).
 * - "replaced the air filter", "changed the furnace filter at 48,200": the schedule whose name
 *   (and its asset or vehicle) holds every word: Log service and mark done.
 * - "used the last yogurt", "used a yogurt": Out of this, or Used one, on the pantry product.
 * - "dinner is ready", "tell everyone the car is here": a message to the house.
 *
 * A sentence starts with the verb (an optional "I", "we" or "just" first), so "haven't walked
 * Maple" or "remind me to walk Maple" is never read as done. A name that fits several records
 * keeps them all, and the preview asks which; a name that fits none is no reading (null), so
 * the palette searches and offers "Read with AI" as before.
 *
 * Pure: no Firebase or React.
 */
import { foldAccents, namedPets, petsOfKind, type QuickAddPet } from './quick-add';
import { readMileage } from './quick-add-numbers';
import { productName, singularWord } from '../products/normalise';
import { HOUSE_ANNOUNCEMENT_MAX_LENGTH, QUICK_MESSAGE_PRESETS } from '../house-announcements';
import type { PantryProduct } from '../shopping/pantry-batches';

/** A medication course the palette read (active ones only). */
export type EverydayCourse = { id: string; petId: string; name: string; dosage: string };
/** A maintenance schedule the palette read, with the asset or vehicle it belongs to. */
/** One pet's course, as a map key: a course id alone can repeat across pets (QA3-4 review). */
export const courseKey = (petId: string, courseId: string) => `${petId}/${courseId}`;

export type EverydaySchedule<T = unknown> = {
  key: string; name: string; ownerName: string; ownerWords: readonly string[]; target: T;
  /** The owner's search entry id (`asset-…`, `vehicle-…`), so a search result offers its schedules (QA3-5). */
  ownerId?: string;
};

export type EverydayContext<T = unknown> = {
  pets: readonly QuickAddPet[];
  /** Null: the courses could not be read, so no dose is offered. */
  courses: readonly EverydayCourse[] | null;
  schedules: readonly EverydaySchedule<T>[];
  /** Null: the pantry could not be read (or is not shared with this member). */
  pantry: readonly PantryProduct[] | null;
};

export type CareActivity = 'Walk' | 'Brushing' | 'Bath' | 'Grooming' | 'Nail trim';
export type CareIntent = { kind: 'care'; pets: QuickAddPet[]; activity: CareActivity; notes: string };
export type GiveDoseIntent = { kind: 'dose'; pet: QuickAddPet; courses: EverydayCourse[] };
export type ServiceIntent<T = unknown> = { kind: 'service'; schedules: EverydaySchedule<T>[]; mileage: number | null; words: string };
export type PantryUseIntent = { kind: 'pantry'; products: PantryProduct[]; all: boolean; words: string };
export type HouseMessageIntent = { kind: 'message'; message: string };
export type EverydayIntent<T = unknown> = CareIntent | GiveDoseIntent | ServiceIntent<T> | PantryUseIntent | HouseMessageIntent;

const collapse = (value: string) => value.replace(/\s+/g, ' ').trim();
const SUBJECT = '(?:(?:i|we)\\s+)?(?:just\\s+)?';
const words = (value: string) => value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Reads one sentence (see the module comment). */
export function parseEveryday<T>(input: string, context: EverydayContext<T>): EverydayIntent<T> | null {
  const text = collapse(input).replace(/[.!?]+$/, '');
  if (text.length < 3 || text.length > 200 || SECOND_CLAUSE.test(text)) return null;
  return readMessage(text) ?? readCare(text, context) ?? readDose(text, context) ?? readService(text, context) ?? readPantry(text, context);
}

/**
 * A second action in the same sentence ("walked Maple and add milk", "walked Maple, fed
 * Pixel", "…; then …"): every reading here is one action, so such a sentence is left to the
 * multi-clause reader, search and the AI reader rather than losing its second half as notes.
 */
const SECOND_CLAUSE = new RegExp(String.raw`;|\bthen\b|(?:,|\band\b|&)\s*(?:(?:i|we)\s+)?(?:also\s+)?(?:add|buy|get|pick up|remind|feed|fed|walk|walked|brush|brushed|bathe|bathed|groom|groomed|give|gave|dose|dosed|medicated|use|used|finish|finished|ate|drank|replace|replaced|change|changed|clean|cleaned|service|serviced|tell|message|schedule|book|vacuum|take|took|mow|wash|washed)\b`, 'i');

// --- care ---------------------------------------------------------------------------------

const CARE_VERBS: Readonly<Record<string, CareActivity>> = { walked: 'Walk', brushed: 'Brushing', bathed: 'Bath', washed: 'Bath', groomed: 'Grooming' };
const CARE_NOUNS: ReadonlyArray<[RegExp, CareActivity]> = [
  [/^(?:a\s+)?bath$/, 'Bath'],
  [/^(?:a\s+)?(?:brush|brushing)$/, 'Brushing'],
  [/^(?:a\s+)?(?:groom|grooming)$/, 'Grooming'],
  [/^(?:a\s+|his\s+|her\s+|their\s+|its\s+)?(?:nail trim|nails trimmed|trim)$/, 'Nail trim'],
];

const PET_FILLER = new Set(['and', 'the', 'both', 'dog', 'dogs', 'cat', 'cats', 'pet', 'pets', 'puppy', 'pup', 'kitty', 'all']);

/** The pets named at the start of `rest`, and what is left after them (the care entry's notes). */
/** An exclusion ("walked Maple, not Oreo", "all the dogs except Oreo"): never read here (QA3-4 review). */
const EXCLUSION = /\b(?:not|except|without|but|apart from|other than|besides|excluding)\b|n't\b/i;

function petsAndNotes(rest: string, pets: readonly QuickAddPet[]): { pets: QuickAddPet[]; notes: string } | null {
  if (EXCLUSION.test(rest)) return null;
  let found = namedPets(rest, pets);
  if (found.length === 0) found = petsOfKind(rest, pets);
  if (found.length === 0) return null;
  // Everything that is not a pet's name, "and", "the" or a kind word stays as the notes ("for 30 minutes").
  const nameWords = new Set(found.flatMap((pet) => words(foldAccents(pet.name))));
  const notes = rest.split(/\s+/).filter((word) => {
    const plain = foldAccents(word).replace(/[^\p{L}\p{N}]+/gu, '');
    return plain && !nameWords.has(plain) && !PET_FILLER.has(plain);
  }).join(' ');
  return { pets: found, notes: collapse(notes.replace(/^[,\s]+|[,\s]+$/g, '')) };
}

function readCare(text: string, context: EverydayContext<unknown>): CareIntent | null {
  const verb = new RegExp(`^${SUBJECT}(walked|brushed|bathed|washed|groomed)\\s+(.+)$`, 'i').exec(text);
  if (verb) {
    const read = petsAndNotes(verb[2], context.pets);
    return read ? { kind: 'care', pets: read.pets, activity: CARE_VERBS[verb[1].toLowerCase()], notes: read.notes } : null;
  }
  const walk = new RegExp(`^${SUBJECT}took\\s+(.+?)\\s+(?:for|on)\\s+(?:a|their|his|her)\\s+walk\\b\\s*(.*)$`, 'i').exec(text);
  if (walk) {
    const read = petsAndNotes(walk[1], context.pets);
    return read && !read.notes ? { kind: 'care', pets: read.pets, activity: 'Walk', notes: collapse(walk[2]) } : null;
  }
  const gave = new RegExp(`^${SUBJECT}gave\\s+(.+?)\\s+((?:a\\s+|his\\s+|her\\s+|their\\s+|its\\s+)?(?:bath|brush|brushing|groom|grooming|nail trim|trim))\\b\\s*(.*)$`, 'i').exec(text);
  if (gave) {
    const activity = CARE_NOUNS.find(([pattern]) => pattern.test(gave[2].toLowerCase()))?.[1];
    const read = petsAndNotes(gave[1], context.pets);
    return activity && read && !read.notes ? { kind: 'care', pets: read.pets, activity, notes: collapse(gave[3]) } : null;
  }
  return null;
}

// --- doses --------------------------------------------------------------------------------

/** Words that say "a dose" without naming the medication. */
const DOSE_FILLER = new Set(['his', 'her', 'their', 'its', 'the', 'a', 'an', 'some', 'of', 'dose', 'doses', 'pill', 'pills', 'med', 'meds', 'medicine', 'medication', 'medications', 'tablet', 'tablets', 'shot', 'drops', 'today', 'now', 'this', 'morning', 'evening', 'tonight', 'and']);

function readDose(text: string, context: EverydayContext<unknown>): GiveDoseIntent | null {
  const match = new RegExp(`^${SUBJECT}(?:gave|dosed|medicated)\\s+(.+)$`, 'i').exec(text);
  if (!match || !context.courses) return null;
  const pets = namedPets(match[1], context.pets);
  const found = pets.length > 0 ? pets : petsOfKind(match[1], context.pets);
  // One pet only: "gave Maple and Oreo their pills" is two doses of two courses (QA3-10).
  if (found.length !== 1) return null;
  const pet = found[0];
  const named = words(match[1]).filter((word) => !DOSE_FILLER.has(word) && !words(pet.name).includes(word) && !/^(?:dog|cat|pup|puppy|kitty)$/.test(word));
  const active = context.courses.filter((course) => course.petId === pet.id);
  if (active.length === 0) return null;
  if (named.length === 0) return { kind: 'dose', pet, courses: [...active] };
  // Every word that is not filler must be in the course's name or dosage ("flea" for "Flea treatment").
  const matching = active.filter((course) => {
    const own = new Set([...words(course.name), ...words(course.dosage)].map(singularWord));
    return named.every((word) => own.has(singularWord(word)));
  });
  return matching.length > 0 ? { kind: 'dose', pet, courses: matching } : null;
}

// --- maintenance --------------------------------------------------------------------------

/** Verbs a schedule's name may start with: they never decide which schedule ("Replace air filter" for "changed the air filter"). */
const SERVICE_VERBS = new Set(['replace', 'replaced', 'replacement', 'change', 'changed', 'clean', 'cleaned', 'cleaning', 'service', 'serviced', 'servicing', 'swap', 'swapped', 'flush', 'flushed', 'descale', 'descaled', 'test', 'tested', 'inspect', 'inspected', 'inspection', 'check', 'checked', 'rotate', 'rotated', 'rotation', 'new']);
const SERVICE_FILLER = new Set(['the', 'a', 'an', 'my', 'our', 'on', 'in', 'for', 'of', 'at', 'to', 'out', 'its', 'their', 'and']);
const keyWords = (value: string) => words(value).filter((word) => !SERVICE_VERBS.has(word) && !SERVICE_FILLER.has(word)).map(singularWord);

function readService<T>(text: string, context: EverydayContext<T>): ServiceIntent<T> | null {
  const match = new RegExp(`^${SUBJECT}(replaced|changed|cleaned|serviced|swapped|flushed|descaled|tested|inspected|rotated)\\s+(.+)$`, 'i').exec(text);
  if (!match || context.schedules.length === 0) return null;
  let rest = match[2];
  const reading = readMileage(rest, { bareK: true });
  if (reading) rest = rest.replace(reading.text, ' ');
  const wanted = keyWords(rest);
  if (wanted.length === 0) return null;
  // Every word is in the schedule's name or its asset's, and at least one in the schedule's name.
  const fits = context.schedules.filter((schedule) => {
    const own = new Set(keyWords(schedule.name));
    const owner = new Set(schedule.ownerWords.flatMap(keyWords));
    return wanted.every((word) => own.has(word) || owner.has(word)) && wanted.some((word) => own.has(word));
  });
  if (fits.length === 0) return null;
  // A schedule whose own name holds every word beats one that needed its asset's name.
  const exact = fits.filter((schedule) => {
    const own = new Set(keyWords(schedule.name));
    return wanted.every((word) => own.has(word));
  });
  return { kind: 'service', schedules: exact.length > 0 ? exact : fits, mileage: reading?.value ?? null, words: collapse(rest) };
}

// --- pantry -------------------------------------------------------------------------------

function readPantry(text: string, context: EverydayContext<unknown>): PantryUseIntent | null {
  const match = new RegExp(`^${SUBJECT}(?:used up|used|finished off|finished|ate|drank)\\s+(.+)$`, 'i').exec(text);
  if (!match || !context.pantry) return null;
  // A shelf named ("from the fridge") keeps to that shelf's stock (QA3-4 review).
  const shelf = /\s+(?:from|in|out of)\s+the\s+(pantry|fridge|freezer|cupboard)$/i.exec(collapse(match[1]));
  const location = shelf ? ({ fridge: 'Fridge', freezer: 'Freezer', pantry: 'Pantry', cupboard: 'Pantry' } as const)[shelf[1].toLowerCase() as 'fridge' | 'freezer' | 'pantry' | 'cupboard'] : null;
  let rest = shelf ? collapse(match[1]).slice(0, shelf.index) : collapse(match[1]);
  let all = false;
  const amount = /^(the last(?: of the)?|the rest of the|all(?: of)?(?: the)?|up the|the|a|an|one|1|some)\s+(.+)$/i.exec(rest);
  if (amount) {
    all = /last|rest|all/i.test(amount[1]);
    rest = amount[2];
  }
  if (/\b(?:it|them|that|this)\b/i.test(rest)) return null;
  const query = productName(rest).tokens;
  if (query.length === 0) return null;
  const products = context.pantry.filter((product) => {
    if (location && product.location !== location) return false;
    const tokens = new Set(productName(product.name).tokens);
    return query.every((token) => tokens.has(token));
  });
  if (products.length === 0) return null;
  // The product named exactly ("yogurt" with Yogurt and Greek yogurt) is the one meant.
  const exact = products.filter((product) => productName(product.name).key === query.join(' '));
  return { kind: 'pantry', products: exact.length > 0 ? exact : products, all, words: rest };
}

// --- messages -----------------------------------------------------------------------------

const MEAL_READY = /^(dinner|lunch|breakfast|brunch|supper|food|tea)(?:'s|\s+is)\s+(ready|on the table|served)$/i;
const TELL_EVERYONE = /^(?:tell|message|let)\s+(?:everyone|everybody|the house|the household|the family)(?:\s+know)?(?:\s+that)?[:,]?\s+(.+)$/i;

function readMessage(text: string): HouseMessageIntent | null {
  const preset = QUICK_MESSAGE_PRESETS.find((entry) => entry.replace(/[.?!]+$/, '').toLowerCase() === text.toLowerCase());
  if (preset) return { kind: 'message', message: preset };
  const meal = MEAL_READY.exec(text);
  if (meal) return { kind: 'message', message: `${meal[1].charAt(0).toUpperCase()}${meal[1].slice(1).toLowerCase()} is ${meal[2].toLowerCase()}.` };
  const tell = TELL_EVERYONE.exec(text);
  if (!tell) return null;
  const message = collapse(tell[1]);
  if (!message || message.length > HOUSE_ANNOUNCEMENT_MAX_LENGTH) return null;
  return { kind: 'message', message: `${message.charAt(0).toUpperCase()}${message.slice(1)}${/[.?!]$/.test(message) ? '' : '.'}` };
}

/** Title and detail of an everyday reading, for its row in the results. */
export function describeEveryday(intent: EverydayIntent<unknown>): { title: string; detail: string } {
  switch (intent.kind) {
    case 'care': {
      const names = intent.pets.map((pet) => pet.name);
      const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
      return { title: `Log ${CARE_LABEL[intent.activity]} for ${who}`, detail: intent.notes ? `Care · ${intent.notes}` : 'Care, now' };
    }
    case 'dose':
      return intent.courses.length === 1
        ? { title: `Give ${intent.courses[0].name} to ${intent.pet.name}`, detail: `${intent.courses[0].dosage} · the dose that is due` }
        : { title: `Give ${intent.pet.name} a dose`, detail: `Which one: ${intent.courses.map((course) => course.name).join(', ')}` };
    case 'service':
      return intent.schedules.length === 1
        ? { title: `Log service: ${intent.schedules[0].name}`, detail: `${intent.schedules[0].ownerName} · marks it done today` }
        : { title: `Log service: ${intent.words}`, detail: `Which one: ${intent.schedules.map((schedule) => `${schedule.name} (${schedule.ownerName})`).join(', ')}` };
    case 'pantry':
      return intent.products.length === 1
        ? { title: intent.all ? `Out of ${intent.products[0].name}` : `Used one ${intent.products[0].name}`, detail: `${intent.products[0].location} · ${intent.products[0].totalPackages} left now` }
        : { title: `${intent.all ? 'Out of' : 'Used one'} ${intent.words}`, detail: `Which one: ${intent.products.map((product) => `${product.name} (${product.location})`).join(', ')}` };
    case 'message':
      return { title: `Message the house: ${intent.message}`, detail: 'Everyone gets it in their notifications' };
  }
}

const CARE_LABEL: Readonly<Record<CareActivity, string>> = { Walk: 'a walk', Brushing: 'brushing', Bath: 'a bath', Grooming: 'grooming', 'Nail trim': 'a nail trim' };

/**
 * Runs one write per pet and keeps going past a refusal (QA3-4 review): each pet's entry is
 * its own write, so "walked Maple and Oreo" with Oreo refused still keeps (and can undo)
 * Maple's entry. Each pet is written once, in order.
 */
export async function eachPet<P extends { id: string }, R>(pets: readonly P[], write: (pet: P) => Promise<R>): Promise<{ done: Array<{ pet: P; result: R }>; failed: Array<{ pet: P; error: unknown }> }> {
  const done: Array<{ pet: P; result: R }> = [];
  const failed: Array<{ pet: P; error: unknown }> = [];
  const seen = new Set<string>();
  for (const pet of pets) {
    if (seen.has(pet.id)) continue;
    seen.add(pet.id);
    try {
      done.push({ pet, result: await write(pet) });
    } catch (error) {
      failed.push({ pet, error });
    }
  }
  return { done, failed };
}
