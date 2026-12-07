/**
 * Pets views (P4: PE-9, PE-13), pure: the status band a board card shows, the
 * layout a screen gets, and how the board fills the screen. Read by
 * `src/components/pets/pet-views.tsx`; unit tested.
 */
import { feedingCountLabel, feedingFactLine, feedingHeadline, type FeedingStatus, type MedicationDue } from './care';
import { mealAttention, mealCountLabel, mealHeadline, type MealStatus } from './meal-plan';
import { medicationAttention } from './medication-course';

/**
 * The band's tone: `overdue` red (a medication dose is overdue), `due` amber (a
 * confirmed meal is due or was missed today), `fed` green (today's meals or
 * feedings are done), `neutral` (nothing due yet, an off-day, or a pet without
 * confirmed meal times that is not done: never amber, D-P3), `unknown` (the
 * history is loading or could not be read: no claim either way).
 */
export type BoardTone = 'overdue' | 'due' | 'fed' | 'neutral' | 'unknown';

export type BoardStatus = {
  tone: BoardTone;
  /** The band's text label, so colour is never the only signal (PE-9b). */
  label: string;
  /** The feeding status line, under the pet's name and the band (smaller than the name). */
  line: string;
  /** A smaller second line: today's count or who fed last. */
  detail: string | null;
  /** The overdue medication, when the band is red for it. */
  medication: string | null;
  /**
   * The medication read failed: the card says so, and a "Fed" band is not green
   * (it would imply no dose is due when that is unknown).
   */
  medicationUnavailable: boolean;
};

export type BoardInput = {
  meal: MealStatus | null;
  status: FeedingStatus | null;
  dues: readonly MedicationDue[];
  feedingsLoading: boolean;
  feedingsFailed: boolean;
  medicationFailed: boolean;
  now: Date;
  timeZone?: string | null;
};

/** The band and lines of one pet on the board, from the shared slot status (P2) and medication attention (P3). */
export function boardStatus(input: BoardInput): BoardStatus {
  const medication = input.medicationFailed ? null : medicationAttention(input.dues);
  const medicationUnavailable = input.medicationFailed;
  if (input.feedingsLoading) {
    return { tone: medication ? 'overdue' : 'unknown', label: medication ? 'Medication overdue' : 'Checking', line: 'Checking feedings…', detail: null, medication, medicationUnavailable };
  }
  if (input.feedingsFailed || !input.meal || !input.status) {
    return { tone: medication ? 'overdue' : 'unknown', label: medication ? 'Medication overdue' : 'Unavailable', line: 'Feeding status unavailable', detail: null, medication, medicationUnavailable };
  }
  const { meal, status } = input;
  let tone: BoardTone;
  let label: string;
  let line: string;
  let detail: string | null;
  if (meal.kind === 'slots') {
    line = mealHeadline(meal);
    detail = status.last ? feedingHeadline(status, input.now, input.timeZone) : mealCountLabel(meal);
    const attention = mealAttention(meal);
    if (meal.due) {
      tone = 'due';
      label = 'Meal due';
    } else if (attention) {
      tone = 'due';
      label = 'Meal missed';
    } else if (meal.complete) {
      tone = 'fed';
      label = 'Fed';
    } else {
      tone = 'neutral';
      label = meal.offDay ? 'No meals today' : 'Not due yet';
    }
  } else {
    // The band is the state; the line under it is the fact and the detail the
    // goal, so no line repeats the band (PE3-1): "Not fed today" / "Last fed
    // yesterday by Sam" / "0 of 2 today"; without a goal, "Fed today" / "Fed
    // once today, just now by Sam" / "No daily goal set" (PE3-3).
    const done = status.complete && Boolean(status.perDay);
    line = done ? 'All fed today' : feedingFactLine(status, input.now, input.timeZone);
    detail = status.perDay ? feedingCountLabel(status) : status.nonDaily ? null : 'No daily goal set';
    tone = done ? 'fed' : 'neutral';
    label = done ? 'Fed' : status.fedToday > 0 ? 'Fed today' : status.nonDaily ? 'No daily plan' : 'Not fed today';
  }
  if (medication) return { tone: 'overdue', label: 'Medication overdue', line, detail, medication, medicationUnavailable };
  // An unknown medication state never shows as an all-clear green band.
  if (medicationUnavailable && tone === 'fed') return { tone: 'unknown', label: 'Fed · medication unknown', line, detail, medication: null, medicationUnavailable };
  return { tone, label, line, detail, medication: null, medicationUnavailable };
}

/* ------------------------------------------------------------------------- */
/* Layout                                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Which view a screen gets: `board` on every wide landscape screen (D-P1: at
 * least 1024 CSS px wide and wider than tall, personal accounts included),
 * `rows` on phones (narrower than 640 px, PE-13a), `grid` otherwise.
 */
export type PetsLayout = 'board' | 'rows' | 'grid';

export const BOARD_QUERY = '(min-width: 1024px) and (orientation: landscape)';
export const ROWS_QUERY = '(max-width: 639px)';

export function petsLayoutFor(matches: { board: boolean; rows: boolean }): PetsLayout {
  if (matches.rows) return 'rows';
  return matches.board ? 'board' : 'grid';
}

/** Up to this many pets share the screen (D-P14); more make the board taller than the screen. */
export const BOARD_FIT = 6;

/**
 * The board's grid for `count` pets: one or two pets share the screen (PE-9d),
 * three in a row, four as two by two, five and six as three by two; past six the
 * board keeps three columns and grows past the screen (`scroll`: the page scrolls).
 */
export function boardGrid(count: number): { columns: number; rows: number; scroll: boolean } {
  if (count <= 0) return { columns: 1, rows: 1, scroll: false };
  if (count <= 3) return { columns: count, rows: 1, scroll: false };
  if (count === 4) return { columns: 2, rows: 2, scroll: false };
  if (count <= BOARD_FIT) return { columns: 3, rows: 2, scroll: false };
  return { columns: 3, rows: Math.ceil(count / 3), scroll: true };
}

/**
 * The board's grid and its minimum height for a measured `height` (the screen
 * below the board's top). Up to six pets the rows share that height; past six
 * each row keeps the six-up height, so the board is taller than the screen. The
 * rows are `minmax(min-content, 1fr)` (`PetsBoard`): a card taller than its
 * share grows its row and the page scrolls, never the card (owner request).
 */
export function boardRowPlan(count: number, height: number | null, gap = 16): { columns: number; rows: number; minHeight: number | null } {
  const { columns, rows, scroll } = boardGrid(count);
  if (height === null) return { columns, rows, minHeight: null };
  if (!scroll) return { columns, rows, minHeight: height };
  const rowHeight = Math.floor((height - gap) / 2);
  return { columns, rows, minHeight: rows * rowHeight + gap * (rows - 1) };
}
