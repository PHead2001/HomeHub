/**
 * The page to come back to after signing in (SL3-2). Only a path on this site is ever
 * accepted: never another host ("//host", "/\\host"), a scheme ("https:", "javascript:"),
 * a backslash, a control character or whitespace, including their percent-encoded forms.
 * Anything else gives null, and the caller stays where it is. Pure.
 */
const PLACEHOLDER_ORIGIN = 'https://return-path.invalid';

/** Decodes repeatedly (at most a few rounds) so "%252F" cannot hide a "/". Null when malformed. */
function fullyDecoded(value: string): string | null {
  let current = value;
  for (let round = 0; round < 4; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  return null;
}

/**
 * The same-origin path, query and hash of `raw`, normalised (dot segments resolved), or
 * null when `raw` is not a plain relative path that starts with a single "/".
 */
export function safeReturnPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  // The path part (before any query or hash) is also checked decoded, so "%2F%2F" or
  // "%5C" cannot stand in for "//" or "\\"; an encoded space in a query value is fine.
  const decoded = fullyDecoded(raw.split(/[?#]/, 1)[0]);
  if (decoded === null) return null;
  // One "/" first, never "//" or "/\\", no backslash, no whitespace or control character.
  for (const candidate of [raw, decoded]) {
    if (!candidate.startsWith('/') || candidate.startsWith('//')) return null;
    if (/[\\\s\p{Cc}]/u.test(candidate)) return null;
  }
  let url: URL;
  try {
    url = new URL(raw, PLACEHOLDER_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PLACEHOLDER_ORIGIN) return null;
  const path = `${url.pathname}${url.search}${url.hash}`;
  // The normalised path must still be a single-slash path (dot segments cannot climb to "//").
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  return path;
}
