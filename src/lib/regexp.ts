/**
 * Escapes every regular-expression syntax character in `value`, so text from
 * the user (or matched from it) can be put into `new RegExp(...)` and only ever
 * matches itself. Pure; unit tested in tests/unit/regexp.test.ts.
 */
export const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
