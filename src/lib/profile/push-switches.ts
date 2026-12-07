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
