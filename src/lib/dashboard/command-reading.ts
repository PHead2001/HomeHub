/**
 * What a sentence typed into the palette is for (QA3-1), worked out before any
 * action is offered. Deterministic and local: no AI call.
 *
 * - A polite request ("Can you add milk to groceries?") is an action: the request
 *   words are dropped and the rest is read by the quick-add parser.
 * - A negation ("Don't add milk", "never mind") prepares nothing.
 * - A question ("What's due today?", "Did anyone feed the dogs?", "how many chores
 *   for Sam") is answered from records already loaded, never turned into an entry.
 *   It is recognised by the shape of the sentence: an interrogative opening, an
 *   auxiliary verb before its subject ("did anyone", "is the"), "tell me"/"show me",
 *   or a closing "?".
 * - Anything else is a statement or command and goes to the parser as before; what
 *   the parser cannot read stays search (and "Read with AI" on request).
 *
 * Pure: no Firebase or React.
 */
import { escapeRegExp } from '../regexp';
import { foldAccents, namedPets, petsOfKind, type QuickAddList, type QuickAddMember, type QuickAddPet } from './quick-add';
import { computeChoreFacts, recurringTemplateIdsFrom, SECTION_LIMITS, type ChoreEntry, type DashboardViewer, type RawDoc } from './facts';
import { cadencesByTemplate } from '../chores/series';
import { householdDayStart, householdDayZone, householdToday } from '../household-day';
import { addDaysToKey } from '../chores/dates';
import { daysUntilDay, groupPantryBatches, type PantryBatch } from '../shopping/pantry-batches';
import { EXPIRING_HORIZON_DAYS, expiryWhen } from '../shopping/overview';

export type QuestionTopic = 'chores' | 'feeding' | 'shopping' | 'pantry' | 'other';
export type QuestionDay = 'today' | 'tomorrow' | 'overdue';

export type ChoreQuestion = { day: QuestionDay; who: 'me' | QuickAddMember | null };

export type CommandReading =
  | { kind: 'empty' }
  /** Something to do: `text` is what the quick-add parser reads (request words removed). */
  | { kind: 'action'; text: string }
  /** "Don't add milk": nothing is prepared; `search` holds the words worth searching. */
  | { kind: 'negation'; search: string }
  | ({
      kind: 'question';
      topic: QuestionTopic;
      /** Feeding: the pets asked about (named, by kind, or every pet). */
      pets: QuickAddPet[];
      /** Shopping: the list named, if any. */
      list: QuickAddList | null;
      /** The content words, for the ordinary search results under the answer. */
      search: string;
      /** Pantry: how many days ahead "expiring" reaches (QA3-4: "this week" is 7). */
      withinDays?: number;
    } & ChoreQuestion);

export type ReadingContext = {
  members: readonly QuickAddMember[];
  pets: readonly QuickAddPet[];
  lists: readonly QuickAddList[];
};

/** Lower case, accents folded, curly apostrophes made straight, spaces collapsed. */
const plain = (value: string) => foldAccents(value.replace(/[‘’ʼ]/g, "'")).replace(/\s+/g, ' ').trim();

const POLITE = /^(?:(?:can|could|would|will) (?:you|u)(?: please)?|(?:can|could|may) (?:i|we)|please|pls|kindly|i'd like to|i would like to|i want to|let's|lets)\s+/;
const POLITE_END = /(?:,?\s+please|,?\s+thanks?(?: you)?)?\s*[?.!]*$/;
const TELL_ME = /^(?:tell|show) (?:me|us)\s+|^let (?:me|us) know\s+/;
const NEGATION = /^(?:no,?\s+)?(?:don't|dont|do not|never|not|no need to)\b|^(?:never ?mind|cancel|forget it|nothing)\b/;
const WH = /^(?:what|what's|whats|when|when's|whens|where|where's|wheres|who|who's|whos|whose|which|why|how|how's|hows)\b/;
const AUX = /^(did|does|do|is|are|was|were|has|have|had|am|should|shall|didn't|didnt|hasn't|hasnt|haven't|havent|isn't|isnt|aren't|arent)\s+([\p{L}\p{N}']+)/u;
/** "could Sam …", "can anyone …": a request made of someone, so an action (read by the parser, or by AI on request). */
const MODAL_REQUEST = /^(?:can|could|would|will)\s+([\p{L}\p{N}']+)/u;
/** Words that can be the subject right after an auxiliary ("did anyone", "is the"). */
const SUBJECT_PRONOUN = new Set(['i', 'we', 'you', 'u', 'anyone', 'anybody', 'someone', 'somebody', 'everyone', 'everybody', 'nobody', 'he', 'she', 'they', 'it', 'there']);
const SUBJECT_DETERMINER = new Set(['the', 'my', 'our', 'his', 'her', 'their', 'this', 'that', 'these', 'those', 'a', 'an', 'any', 'all']);

const EXPIRY_WORDS = /\b(?:expir\w*|go(?:ing)? (?:bad|off)|goes (?:bad|off)|use[ -]by|best[ -]before|out of date)\b/;
const FEED_WORDS = /\b(?:fed|feed|feeding|feedings|ate|eaten|eat|eats|meal|meals|breakfast|dinner|supper|food|hungry)\b/;
const SHOPPING_WORDS = /\b(?:shopping|groceries|grocery|list|lists|buy|store|need to get|do we need|cart)\b/;
const CHORE_WORDS = /\b(?:due|chores?|tasks?|to ?do|todo|overdue|jobs?|left to do|on my plate|assigned)\b/;
const DAY_WORDS = /\b(?:today|tonight|tomorrow|this morning|this evening)\b/;
const STOP = new Set([
  'what', "what's", 'whats', 'when', "when's", 'whens', 'where', "where's", 'wheres', 'who', "who's", 'whos', 'whose', 'which', 'why', 'how', "how's", 'hows',
  'did', 'does', 'do', 'is', 'are', 'was', 'were', 'has', 'have', 'had', 'am', 'will', 'should', 'shall', 'can', 'could', 'would', 'many', 'much',
  'i', 'we', 'you', 'u', 'me', 'my', 'mine', 'our', 'us', 'anyone', 'anybody', 'someone', 'somebody', 'everyone', 'everybody', 'nobody', 'it', 'there', 'they', 'them',
  'the', 'a', 'an', 'any', 'all', 'this', 'that', 'these', 'those', 'of', 'to', 'for', 'on', 'in', 'at', 'by', 'yet', 'still', 'left', 'last', 'been', 'be', 'get', 'got',
  'due', 'today', 'tonight', 'tomorrow', 'please', 'tell', 'show', 'know', 'let', "don't", 'dont', 'not', 'no', 'never', 'need', 'add', 'buy',
]);

/** The words worth searching for: everything but question words, pronouns and fillers. */
export function contentWords(text: string): string {
  return plain(text).replace(/[?.!,;:]+/g, ' ').split(' ').filter((word) => word && !STOP.has(word)).join(' ');
}

const isQuestionShape = (text: string, context: ReadingContext): boolean => {
  if (WH.test(text) || TELL_ME.test(text)) return true;
  const named = () => [...context.members.map((member) => member.name.split(/\s+/)[0] ?? ''), ...context.pets.map((pet) => pet.name)]
    .map((name) => plain(name))
    .filter(Boolean);
  const isSubject = (word: string, determiners: boolean) => SUBJECT_PRONOUN.has(word)
    || (determiners && SUBJECT_DETERMINER.has(word))
    || named().some((name) => name === word || name.startsWith(`${word} `));
  // "could Sam deal with the recycling?" asks for something to be done, even with a "?".
  const modal = MODAL_REQUEST.exec(text);
  if (modal && isSubject(modal[1], false)) return false;
  const aux = AUX.exec(text);
  // "do the dishes" is an order, "do we need milk?" and "does the dishwasher need salt?" questions.
  if (aux && isSubject(aux[2], aux[1] !== 'do') && !(aux[1] === 'do' && !SUBJECT_PRONOUN.has(aux[2]))) return true;
  return /\?\s*$/.test(text);
};

/** Reads one sentence (see the module comment). */
export function readCommand(input: string, context: ReadingContext): CommandReading {
  let text = plain(input);
  if (!text) return { kind: 'empty' };
  // Request words first ("can you please add …"), possibly more than once.
  let polite = false;
  for (let round = 0; round < 3 && POLITE.test(text); round += 1) {
    text = text.replace(POLITE, '');
    polite = true;
  }
  if (polite) text = text.replace(POLITE_END, '').trim();
  if (!text) return { kind: 'empty' };
  if (NEGATION.test(text)) return { kind: 'negation', search: contentWords(text) };
  if (isQuestionShape(text, context)) return question(text.replace(TELL_ME, ''), context);
  // A plain sentence keeps its own wording (and case) for the parser.
  return { kind: 'action', text: polite ? text : input.trim() };
}

const wholeName = (name: string, text: string) => {
  const folded = plain(name);
  return folded.length > 0 && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(folded)}(?![\\p{L}\\p{N}])`, 'u').test(text);
};

function question(text: string, context: ReadingContext): CommandReading {
  const search = contentWords(text);
  const day: QuestionDay = /\btomorrow\b/.test(text) ? 'tomorrow' : /\b(?:overdue|late|missed)\b/.test(text) ? 'overdue' : 'today';
  const base = { kind: 'question' as const, day, who: null, pets: [] as QuickAddPet[], list: null, search };
  // A list named outright, or shopping wording ("list", "buy", "do we need"), decides
  // before the broad feeding words: "what's on the dog food list?" is about a list.
  // "What's expiring this week?" (QA3-4) asks the pantry, before "food" can make it a feeding question.
  if (EXPIRY_WORDS.test(text)) return { ...base, topic: 'pantry', withinDays: expiryWindow(text) };
  const list = context.lists.find((candidate) => wholeName(candidate.name, text)) ?? null;
  if (list || SHOPPING_WORDS.test(text)) return { ...base, topic: 'shopping', list };
  if (FEED_WORDS.test(text) && context.pets.length > 0) {
    const named = namedPets(text, context.pets);
    const byKind = named.length === 0 ? petsOfKind(text, context.pets) : [];
    const pets = named.length > 0 ? named : byKind.length > 0 ? byKind : [...context.pets];
    return { ...base, topic: 'feeding', pets };
  }
  if (CHORE_WORDS.test(text) || DAY_WORDS.test(text)) return { ...base, topic: 'chores', who: whoseChores(text, context.members) };
  return { ...base, topic: 'other' };
}

/** "my chores", "what do I have" → me; one member's first name → that member; else the household. */
function whoseChores(text: string, members: readonly QuickAddMember[]): 'me' | QuickAddMember | null {
  const words = new Set(text.replace(/[^\p{L}\p{N}' ]+/gu, ' ').split(' ').map((word) => word.replace(/'s$/, '')));
  const matches = members.filter((member) => {
    const first = plain(member.name.split(/\s+/)[0] ?? '');
    return first.length > 1 && words.has(first);
  });
  if (matches.length === 1) return matches[0];
  if (['i', 'me', 'my', 'mine', "i'm", 'im'].some((word) => words.has(word))) return 'me';
  return null;
}

/** Days ahead an expiry question covers: today 0, tomorrow 1, this or next week 7, otherwise the pantry's own "soon". */
function expiryWindow(text: string): number {
  if (/\btoday\b|\btonight\b/.test(text)) return 0;
  if (/\btomorrow\b/.test(text)) return 1;
  if (/\bweek\b|\b7 days\b/.test(text)) return 7;
  if (/\bmonth\b/.test(text)) return 31;
  return EXPIRING_HORIZON_DAYS;
}

export type ReadingAnswer = { title: string; detail?: string };

/**
 * "What's expiring this week?" (QA3-4), answered from the pantry the palette read: each
 * product whose soonest batch with packages left has expired or expires within the window,
 * soonest first ("3 expiring this week", "Greek yogurt tomorrow, Milk in 4 days"). Null
 * batches (the pantry could not be read) say so, never "nothing".
 */
export function pantryExpiringAnswer(batches: readonly PantryBatch[] | null, today: string, withinDays: number, timeZone?: string | null): ReadingAnswer {
  if (!batches) return { title: "Couldn't read the pantry", detail: 'Open the Pantry to see what is expiring' };
  const soon: Array<{ name: string; days: number }> = [];
  for (const product of groupPantryBatches(batches)) {
    let best: number | null = null;
    for (const batch of product.batches) {
      if (batch.packages <= 0) continue;
      const days = daysUntilDay(batch.expiryDate, today, timeZone);
      if (days === null || days > withinDays) continue;
      if (best === null || days < best) best = days;
    }
    if (best !== null) soon.push({ name: product.name.trim() || 'Pantry item', days: best });
  }
  soon.sort((a, b) => a.days - b.days || a.name.localeCompare(b.name));
  const span = withinDays === 0 ? 'today' : withinDays === 1 ? 'by tomorrow' : withinDays === 7 ? 'this week' : `in the next ${withinDays} days`;
  if (soon.length === 0) return { title: `Nothing expiring ${span}` };
  const expired = soon.filter((entry) => entry.days < 0).length;
  const fresh = soon.length - expired;
  const title = fresh === 0 ? `${count(expired, 'item', 'items')} expired` : `${count(fresh, 'item', 'items')} expiring ${span}${expired > 0 ? ` · ${expired} expired` : ''}`;
  return { title, detail: listNames(soon.map((entry) => `${entry.name} ${expiryWhen(entry.days)}`)) };
}

const listNames = (entries: readonly string[], limit = 5) => {
  const shown = entries.slice(0, limit);
  return entries.length > limit ? `${shown.join(', ')} +${entries.length - limit} more` : shown.join(', ');
};
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The answer to a chores question from the dashboard's own facts (`computeChoreFacts`'s
 * `todayWork`, computed for the day asked about): "3 chores due today: …", with the
 * overdue count when the question is about today.
 */
export function choreAnswer(work: readonly ChoreEntry[], question: ChoreQuestion): ReadingAnswer {
  const asked = question.who;
  const scoped = work.filter((entry) => asked === null || (asked === 'me' ? entry.mine : entry.assigneeKey === asked.uid));
  const forWhom = asked === null ? '' : asked === 'me' ? ' for you' : ` for ${asked.name.split(/\s+/)[0]}`;
  const overdue = scoped.filter((entry) => entry.due === 'overdue').map((entry) => entry.task);
  if (question.day === 'overdue') {
    return overdue.length === 0
      ? { title: `Nothing overdue${forWhom}` }
      : { title: `${count(overdue.length, 'chore', 'chores')} overdue${forWhom}`, detail: listNames(overdue) };
  }
  const due = scoped.filter((entry) => entry.due === 'today').map((entry) => entry.task);
  const dayWord = question.day === 'tomorrow' ? 'tomorrow' : 'today';
  const late = question.day === 'today' && overdue.length > 0 ? ` · ${overdue.length} overdue` : '';
  if (due.length === 0) return { title: `Nothing due ${dayWord}${forWhom}${late}`, ...(late ? { detail: `Overdue: ${listNames(overdue)}` } : {}) };
  return { title: `${count(due.length, 'chore', 'chores')} due ${dayWord}${forWhom}${late}`, detail: listNames(due) };
}

/** The answer when the chores could not be read: unknown, never "Nothing due". */
export const CHORES_UNREADABLE: ReadingAnswer = { title: "Couldn't read the chores", detail: 'Open Chores to see what is due' };

/** The raw chore records the palette index holds, for answering chores questions. */
export type ChoreSource = { chores: RawDoc[]; rooms: RawDoc[]; templates: RawDoc[]; members: RawDoc[] };

/**
 * The open chores that are overdue or due on the day asked about, exactly as the
 * dashboard lists them (`computeChoreFacts`: the household's day, repeating chores
 * folded into one series, hidden daily chores as there). "Tomorrow" is the same facts
 * on the household's next calendar day (its date key plus one, read at that day's
 * midday, so a daylight-saving change can neither repeat today nor skip tomorrow), of
 * which only the ones due that day are used.
 */
export function choreWork(source: ChoreSource, viewer: DashboardViewer, now: Date, timeZone: string | null | undefined, day: QuestionDay): ChoreEntry[] {
  const zone = householdDayZone(timeZone);
  const at = day === 'tomorrow' ? nextHouseholdDay(zone, now) : now;
  const today = householdToday(zone, at);
  const facts = computeChoreFacts(source.chores, source.rooms, viewer, at, recurringTemplateIdsFrom(source.templates, today), zone, source.members, SECTION_LIMITS, cadencesByTemplate(source.templates, today));
  return facts.todayWork ?? [];
}

/**
 * An instant inside the household's next calendar day: tomorrow's date key, at its
 * local midday (12 hours after its midnight, which a one-hour clock change cannot move
 * out of the day).
 */
export function nextHouseholdDay(timeZone: string | null | undefined, now: Date): Date {
  const zone = householdDayZone(timeZone);
  const tomorrow = addDaysToKey(householdToday(zone, now), 1);
  return new Date(householdDayStart(zone, tomorrow).getTime() + 12 * 3_600_000);
}

/**
 * A shopping question's answer for one list: "4 items on Weekly Groceries", the names as
 * detail. When the list's items could not be read it says so instead of "Nothing needed".
 */
export function shoppingAnswer(listName: string, items: readonly string[], unreadable = false): ReadingAnswer {
  if (unreadable) return { title: `Couldn't read ${listName}`, detail: 'Open the list to see what is needed' };
  if (items.length === 0) return { title: `Nothing needed on ${listName}` };
  return { title: `${count(items.length, 'item', 'items')} on ${listName}`, detail: listNames(items, 6) };
}
