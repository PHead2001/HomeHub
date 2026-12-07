// User-facing copy for reminder cards. The status badge says what state the item
// is in; the detail line says when, so nothing is said twice (D16).
import { format } from 'date-fns';
import { diffDays, isDayString } from '../../../functions/src/shared/calendar';
import type {
  MaintenanceReminder,
  ReminderGroup,
  ReminderStatus,
} from '../../../functions/src/shared/maintenance-reminders';
import { MILEAGE_STALE_DAYS, mileageReadingAge, readingAgeLabel } from './mileage-freshness';

const expires = (group: ReminderGroup) => group === 'warranty' || group === 'vehicle_document';

/** Badge text. Warranties and documents expire; they are never "overdue". */
export const reminderStatusLabel = (group: ReminderGroup, status: ReminderStatus) => {
  if (expires(group)) {
    return { overdue: 'Expired', due_today: 'Expires today', due_soon: 'Expires soon', upcoming: 'Upcoming' }[status];
  }
  return { overdue: 'Overdue', due_today: 'Due today', due_soon: 'Due soon', upcoming: 'Upcoming' }[status];
};

/**
 * Badge text for a reminder card: "Snoozed" while a snooze quiets it (the
 * builder only snoozes an upcoming or due-soon date, never overdue work),
 * otherwise `reminderStatusLabel`.
 */
export const reminderBadgeLabel = (reminder: Pick<MaintenanceReminder, 'group' | 'status' | 'snoozed'>) =>
  (reminder.snoozed && (reminder.status === 'upcoming' || reminder.status === 'due_soon')
    ? 'Snoozed'
    : reminderStatusLabel(reminder.group, reminder.status));

const plural = (count: number, word: string) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;

/** "3 days", "5 weeks", "4 months": coarse enough to read at a glance. */
export const spanLabel = (days: number) => {
  const value = Math.abs(days);
  if (value < 14) return plural(value, 'day');
  if (value < 60) return plural(Math.floor(value / 7), 'week');
  if (value < 730) return plural(Math.floor(value / 30), 'month');
  return plural(Math.floor(value / 365), 'year');
};

const shortDate = (day: string) => format(new Date(`${day}T12:00:00`), 'MMM d, yyyy');

/** "Snoozed until Nov 12, 2026" while a reminder is snoozed; null otherwise. */
export const reminderSnoozeLabel = (reminder: Pick<MaintenanceReminder, 'snoozed' | 'snoozedUntil'>) => {
  if (!reminder.snoozed || !reminder.snoozedUntil) return null;
  const day = reminder.snoozedUntil.slice(0, 10);
  return isDayString(day) ? `Snoozed until ${shortDate(day)}` : null;
};

/**
 * "250 mi to go" from the vehicle's current reading, or "1,000 mi over". The odometer only
 * rises, so "over" is always true; "to go" is only as good as the reading, so a reading older
 * than MILEAGE_STALE_DAYS, or of an unknown day, says so (MA3-3): "250 mi to go by the last
 * reading, 45 days ago", "250 mi to go by the last reading, date unknown".
 */
export const milesLeftLabel = (left: number, mileageUpdatedAt: unknown, today: string) => {
  if (left <= 0) return `${Math.abs(left).toLocaleString('en-US')} mi over`;
  const toGo = `${left.toLocaleString('en-US')} mi to go`;
  const age = mileageReadingAge(mileageUpdatedAt, today);
  if (age === null) return `${toGo} by the last reading, date unknown`;
  return age > MILEAGE_STALE_DAYS ? `${toGo} by the last reading, ${readingAgeLabel(age)}` : toGo;
};

/**
 * One line of "when" for a reminder card, e.g. "Due Aug 1, 2026 · 2 weeks ago",
 * "At 49,000 mi · 250 mi to go", "Expired Jul 30, 2026". It never repeats the
 * status word the badge already shows.
 */
export const reminderDueDetail = (
  reminder: Pick<MaintenanceReminder, 'group' | 'status' | 'dueDate' | 'dueMileage' | 'currentMileage'> & Partial<Pick<MaintenanceReminder, 'mileageUpdatedAt'>>,
  today: string,
) => {
  const parts: string[] = [];
  const dueDay = reminder.dueDate && isDayString(reminder.dueDate) ? reminder.dueDate : reminder.dueDate?.slice(0, 10);
  if (dueDay && isDayString(dueDay)) {
    const days = diffDays(dueDay, today);
    const verb = expires(reminder.group) ? (days < 0 ? 'Expired' : 'Expires') : 'Due';
    if (days === 0) parts.push(`${verb} ${shortDate(dueDay)}`);
    else parts.push(`${verb} ${shortDate(dueDay)} · ${days < 0 ? `${spanLabel(days)} ago` : `in ${spanLabel(days)}`}`);
  }
  if (typeof reminder.dueMileage === 'number') {
    const at = `At ${reminder.dueMileage.toLocaleString('en-US')} mi`;
    if (typeof reminder.currentMileage === 'number') {
      const left = reminder.dueMileage - reminder.currentMileage;
      parts.push(`${at} · ${milesLeftLabel(left, reminder.mileageUpdatedAt, today)}`);
    } else {
      parts.push(at);
    }
  }
  return parts.join(' or ');
};
