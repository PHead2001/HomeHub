/**
 * One way to print an amount with its unit (SH3-16): count units are singular for
 * exactly one ("1 item", "1 can", "1 pack") and plural otherwise ("2 items",
 * "0 cans"); measured units stay as written ("1 kg", "250 g", "1 fl oz"). Pure,
 * no imports, so the pantry, the recipe card, the AI stand-in and the server can
 * all share it. Unit tested in tests/unit/quantity.test.ts.
 */

/** Plural count units and their singular. Anything else (a measured unit) is never changed. */
const SINGULAR: Readonly<Record<string, string>> = {
  items: 'item',
  cans: 'can',
  bottles: 'bottle',
  pieces: 'piece',
  slices: 'slice',
  packs: 'pack',
  packages: 'package',
  bags: 'bag',
  boxes: 'box',
  jars: 'jar',
};

const PLURAL: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(SINGULAR).map(([plural, singular]) => [singular, plural]));

/** `unit` as it reads after `count`: "item" for 1, "items" otherwise; measured units unchanged. */
export function unitForCount(count: number, unit: string): string {
  const key = unit.trim();
  if (count === 1) return SINGULAR[key] ?? key;
  return PLURAL[key] ?? key;
}

/** "1 item", "3 cans", "2.5 kg". `shown` is the count as it should print (a rounded amount), when it differs from `count`. */
export function formatQuantity(count: number, unit: string, shown: string | number = count): string {
  const label = unitForCount(count, unit);
  return label ? `${shown} ${label}` : String(shown);
}
