/**
 * Keeps only the latest of several overlapping async steps (a photo shrunk while another is
 * picked or the first is removed): `begin()` starts a step and invalidates every earlier one;
 * a step applies its result only while `isCurrent(token)` holds. Pure; no React.
 */
export function latestOnly() {
  let current = 0;
  return {
    begin: (): number => {
      current += 1;
      return current;
    },
    isCurrent: (token: number): boolean => token === current,
  };
}
