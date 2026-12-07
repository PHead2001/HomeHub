/**
 * PR3-2: Profile shows one "Push to my phone" switch per notification category, on unless
 * the member turned it off. The stored field is unchanged: `prefs.mutedCategories` in
 * `users/{email}/private/push` (`functions/src/shared/push-prefs.ts`), the categories
 * never pushed, which the push function reads. A switch is on exactly when its category is
 * not in that list, so nothing is migrated and nobody's earlier choice changes: a category
 * turned off before stays off, and one never touched stays on. Pure; unit tested.
 */

/** Whether pushes of this category are on for the member. */
export function pushSwitchOn(mutedCategories: readonly string[], category: string): boolean {
  return !mutedCategories.includes(category);
}

/**
 * The stored opt-out list after one switch changes. Every other entry is kept as it was,
 * including categories this member cannot see (their switches are not shown).
 */
export function withPushSwitch(mutedCategories: readonly string[], category: string, on: boolean): string[] {
  const rest = mutedCategories.filter((entry) => entry !== category);
  return on ? rest : [...rest, category];
}

/**
 * Switches changed on this screen and not yet seen in the stored list: category to the
 * state the member chose. Only the changed category is held, so a change another device
 * makes to a different category shows at once.
 */
export type PendingSwitches = Readonly<Record<string, boolean>>;

/** The opt-out list to show: the stored one with this screen's unsettled changes applied. */
export function shownMutedCategories(stored: readonly string[], pending: PendingSwitches): string[] {
  return Object.entries(pending).reduce<string[]>((muted, [category, on]) => withPushSwitch(muted, category, on), [...stored]);
}

/**
 * The pending changes still unsettled: an entry leaves once the stored list shows that
 * category in the chosen state, whatever else the stored list holds. Returns the same
 * object when nothing settled.
 */
export function unsettledSwitches(stored: readonly string[], pending: PendingSwitches): PendingSwitches {
  const left = Object.entries(pending).filter(([category, on]) => pushSwitchOn(stored, category) !== on);
  return left.length === Object.keys(pending).length ? pending : Object.fromEntries(left);
}

/** Quiet hours that can be saved: two "HH:mm" times that differ. */
export function validQuietTimes(start: string, end: string): boolean {
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  return time.test(start) && time.test(end) && start !== end;
}
