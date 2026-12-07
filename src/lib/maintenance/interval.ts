// How a schedule's repeat reads (MA3-4): one formatter for every place that prints an
// interval, so a single unit reads "Every month", never "Every 1 months". Pure.

const UNIT_WORDS: Record<string, [singular: string, plural: string]> = {
  day: ['day', 'days'], days: ['day', 'days'],
  week: ['week', 'weeks'], weeks: ['week', 'weeks'],
  month: ['month', 'months'], months: ['month', 'months'],
  year: ['year', 'years'], years: ['year', 'years'],
  mile: ['mile', 'miles'], miles: ['mile', 'miles'],
};

const usable = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** "month" for 1, "3 months" for 3, "5,000 miles": the span without "Every". Null for no usable value or unit. */
export const intervalSpan = (value: unknown, unit: unknown): string | null => {
  if (!usable(value) || typeof unit !== 'string') return null;
  const words = UNIT_WORDS[unit.trim().toLowerCase()];
  if (!words) return null;
  return value === 1 ? words[0] : `${value.toLocaleString('en-US')} ${words[1]}`;
};

/** "Every month", "Every 3 months", "Every 5,000 miles"; null when there is no usable interval. */
export const formatInterval = (value: unknown, unit: unknown): string | null => {
  const span = intervalSpan(value, unit);
  return span ? `Every ${span}` : null;
};

/**
 * A vehicle service's repeat: "Every 5,000 miles or 6 months", "Every 7,500 miles", "Every 12
 * months", "Every 1,000 miles or every month" (a bare "or month" would not read). Null when neither is set.
 */
export const formatVehicleInterval = (intervalMiles: unknown, intervalMonths: unknown): string | null => {
  const miles = intervalSpan(intervalMiles, 'miles');
  const months = intervalSpan(intervalMonths, 'months');
  if (miles && months) return `Every ${miles} or ${months === 'month' ? 'every month' : months}`;
  return miles ? `Every ${miles}` : months ? `Every ${months}` : null;
};
