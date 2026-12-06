/**
 * Repeating chores as series, not occurrences (audit 3 HP3-2, HP3-3, CH3-4, HO3-9).
 * Server upkeep generates about 30 days of each repeating chore ahead of time; those
 * generated days are not 30 responsibilities. Lists show each series once, at its next
 * relevant occurrence, with its cadence ("daily"); counts of open work look one week
 * ahead and count a series' future days once. Overdue days are never hidden here: they
 * stay counted one by one (the Chores page folds them into "N earlier missed",
 * `collapseMissedRecurring`). Completion history and points are untouched.
 *
 * Pure, so the dashboard, the Household page, the Chores leaderboard and the server's
 * AI facts use the same rule.
 */
import { normalizeRecurrence, type RecurrenceInput } from '../../../functions/src/shared/recurrence';
import { choreDueKey, diffDayKeys, type ChoreRecord } from './dates';
import { isGeneratedInstance } from './recurrence-edits';

/** How far ahead open work is counted and listed: the next week. */
export const OPEN_WINDOW_DAYS = 7;

type SeriesChore = Pick<ChoreRecord, 'id' | 'templateId' | 'sourceType' | 'roomIds' | 'isCompleted' | 'dueDate' | 'originalDueDate'> & { occurrenceKey?: string | null };

/**
 * The series a generated chore belongs to (its template and rooms), or null for a
 * one-time chore. The assignee is not part of it: with a rotation each day has its own
 * assignee, and per-person counts filter by assignee before they collapse.
 */
export function choreSeriesKey(chore: SeriesChore): string | null {
  if (!isGeneratedInstance({ id: chore.id, templateId: chore.templateId, sourceType: chore.sourceType, occurrenceKey: chore.occurrenceKey, roomIds: chore.roomIds })) return null;
  return `${chore.templateId}|${[...(chore.roomIds ?? [])].sort().join(',')}`;
}

/**
 * Open future days hidden behind their series' listed day: when a series has an open
 * day due today or earlier, every later open day of it; otherwise every open day after
 * its nearest one. Completed and undated chores are never hidden.
 */
export function laterOccurrenceIds(chores: readonly SeriesChore[], today: string): Set<string> {
  const bySeries = new Map<string, Array<{ id: string; due: string }>>();
  for (const chore of chores) {
    if (chore.isCompleted === true) continue;
    const due = choreDueKey(chore);
    if (!due) continue;
    const key = choreSeriesKey(chore);
    if (!key) continue;
    const days = bySeries.get(key) ?? [];
    days.push({ id: chore.id, due });
    bySeries.set(key, days);
  }
  const hidden = new Set<string>();
  for (const days of bySeries.values()) {
    const future = days.filter((day) => day.due > today).sort((a, b) => a.due.localeCompare(b.due));
    const keepFirst = !days.some((day) => day.due <= today);
    future.slice(keepFirst ? 1 : 0).forEach((day) => hidden.add(day.id));
  }
  return hidden;
}

/**
 * Open work for the coming week: overdue, due today and due within
 * `OPEN_WINDOW_DAYS`, each series' future days counted once (undated chores count).
 * Pass the chores already filtered to the person whose work this is.
 */
export function openThisWeek<T extends SeriesChore>(chores: readonly T[], today: string): T[] {
  const open = chores.filter((chore) => chore.isCompleted !== true);
  const hidden = laterOccurrenceIds(open, today);
  return open.filter((chore) => {
    if (hidden.has(chore.id)) return false;
    const due = choreDueKey(chore);
    return !due || diffDayKeys(today, due) <= OPEN_WINDOW_DAYS;
  });
}

/**
 * A repeating schedule's cadence as a short lower-case tag: "daily", "weekdays",
 * "every 3 days", "weekly", "every 2 weeks", "monthly", "every 3 months".
 */
export function cadenceLabel(recurrence: RecurrenceInput | null | undefined, today: string): string | null {
  const rule = normalizeRecurrence(recurrence, today);
  if (!rule) return null;
  const every = Math.max(1, Math.floor(Number(rule.interval) || 1));
  switch (rule.frequency) {
    case 'daily':
      if (rule.dailyOptions?.excludeWeekends && every === 1) return 'weekdays';
      return every === 1 ? 'daily' : `every ${every} days`;
    case 'weekly':
      return every === 1 ? 'weekly' : `every ${every} weeks`;
    case 'biweekly':
      return 'every 2 weeks';
    case 'monthly':
      return every === 1 ? 'monthly' : `every ${every} months`;
    default:
      return null;
  }
}

/** Cadence tags by template id, for templates with a valid repeating schedule. */
export function cadencesByTemplate(templates: ReadonlyArray<{ id: string; recurrence?: unknown }>, today: string): Map<string, string> {
  const cadences = new Map<string, string>();
  for (const template of templates) {
    const label = cadenceLabel(template.recurrence as RecurrenceInput | null | undefined, today);
    if (label) cadences.set(template.id, label);
  }
  return cadences;
}
