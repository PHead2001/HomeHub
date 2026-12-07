// How current a vehicle's odometer is (MA-19, MA-6e, MA3-3): "48,750 mi · Updated 12 days ago",
// "48,750 mi · Date unknown" or "Mileage not recorded". Pure.
import { differenceInCalendarDays, isValid, parseISO } from 'date-fns';
import type { Vehicle } from '../types';
import { mileageWarningMessage } from './action-call';
import { mileageWarning } from './operations';

/** A reading older than this many days is stale: shown with emphasis, and mileage countdowns say how old it is. */
export const MILEAGE_STALE_DAYS = 30;

/**
 * `label` is the date part alone ("Updated today", "Date unknown"), for a place that already
 * shows the mileage; `message` is the whole line. A vehicle can have a known mileage without a
 * known reading day (saved before the day was recorded): that is `unknown`, never "not recorded".
 */
export type MileageFreshness =
  | { state: 'missing'; label: null; message: string }
  | { state: 'unknown'; label: string; message: string }
  | { state: 'fresh' | 'stale'; days: number; label: string; message: string };

/** "today", "yesterday", "45 days ago". */
export const readingAgeLabel = (days: number) => (days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`);

/**
 * Household days since the odometer reading on `mileageUpdatedAt` (a day or an ISO time), or
 * null when that day is missing or unreadable. Never negative.
 */
export const mileageReadingAge = (mileageUpdatedAt: unknown, today: string): number | null => {
  if (typeof mileageUpdatedAt !== 'string' || !mileageUpdatedAt.trim()) return null;
  const updated = parseISO(mileageUpdatedAt);
  const now = parseISO(today);
  if (!isValid(updated) || !isValid(now)) return null;
  return Math.max(0, differenceInCalendarDays(now, updated));
};

/**
 * How current the odometer is, in household days: no mileage at all is `missing` ("Mileage not
 * recorded"), a mileage without a readable `mileageUpdatedAt` is `unknown` ("Date unknown"),
 * older than MILEAGE_STALE_DAYS is `stale`.
 */
export const mileageFreshness = (vehicle: Pick<Vehicle, 'currentMileage' | 'mileageUpdatedAt'>, today: string): MileageFreshness => {
  if (typeof vehicle.currentMileage !== 'number') {
    return { state: 'missing', label: null, message: 'Mileage not recorded' };
  }
  const miles = `${vehicle.currentMileage.toLocaleString('en-US')} mi`;
  const days = mileageReadingAge(vehicle.mileageUpdatedAt, today);
  if (days === null) return { state: 'unknown', label: 'Date unknown', message: `${miles} · Date unknown` };
  const label = `Updated ${readingAgeLabel(days)}`;
  return { state: days > MILEAGE_STALE_DAYS ? 'stale' : 'fresh', days, label, message: `${miles} · ${label}` };
};

/** The Update mileage form's check of what was typed (a whole number 0 to 2,000,000). */
export const parseMileageInput = (raw: string): number | null => {
  const text = raw.replace(/[,\s]/g, '');
  if (!/^\d{1,7}$/.test(text)) return null;
  const value = Number(text);
  return value <= 2_000_000 ? value : null;
};

export type MileageConfirmation = { reading: number; kind: 'lower' | 'jump'; message: string };

/**
 * What pressing Save in Update mileage does: ask once (a reading lower than the recorded mileage
 * shows the correction copy, a jump of more than 20,000 asks too), or send, as a correction when
 * the person confirmed a lower reading. `confirmed` is the question already on screen for this
 * reading.
 */
export const planMileageSave = (reading: number, recorded: number | undefined, confirmed: MileageConfirmation | null):
  | { kind: 'ask'; confirmation: MileageConfirmation }
  | { kind: 'send'; correction: boolean } => {
  const warning = mileageWarning(reading, recorded);
  if (warning && typeof recorded === 'number' && confirmed?.reading !== reading) {
    return { kind: 'ask', confirmation: { reading, kind: warning, message: mileageWarningMessage(warning, recorded, reading, 'correction') } };
  }
  return { kind: 'send', correction: warning === 'lower' || (confirmed?.reading === reading && confirmed.kind === 'lower') };
};

/**
 * The server refused a reading as lower than the mileage recorded now (someone raised it while the
 * dialog was open, PR #211 review): ask for the correction against that latest mileage, so the next
 * Save sends it as a correction. Without the latest value the question names none.
 */
export const correctionAfterRefusal = (reading: number, latest: number | undefined): MileageConfirmation => ({
  reading,
  kind: 'lower',
  message: typeof latest === 'number'
    ? mileageWarningMessage('lower', latest, reading, 'correction')
    : `The odometer was updated meanwhile to more than ${reading.toLocaleString('en-US')} mi. Saving corrects it down to ${reading.toLocaleString('en-US')} mi. Save anyway?`,
});
