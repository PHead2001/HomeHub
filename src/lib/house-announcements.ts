/**
 * "Message the house" (NO-25): an owner or admin posts a short household-wide message
 * ("Dinner at 6", "Plumber coming 2 pm"). It is a `general` notification addressed to
 * everyone (`['*']`) with `sourceType: 'house-announcement'`, written only by the server
 * (src/lib/server/house-announcements.ts), shown in every member's bell and pinned in
 * registered wall tablets' top bar until it expires; a push to phones is optional. Pure:
 * shared by the form, the server and the tablet.
 */
export const HOUSE_ANNOUNCEMENT_SOURCE_TYPE = 'house-announcement';
export const HOUSE_ANNOUNCEMENT_MAX_LENGTH = 200;
/** How long a message stays up, in hours (the notification's expiry; at most the 7-day window). */
export const HOUSE_ANNOUNCEMENT_HOURS = [2, 6, 12, 24, 72] as const;
export const HOUSE_ANNOUNCEMENT_DEFAULT_HOURS = 12;

/**
 * Quick messages (HO3-5, OD-9 b): the presets offered by Quick Add on phones and tablets, in
 * this order, plus custom text. A quick message is pushed to phones (held during household
 * quiet hours, as any household push) and stays up for `QUICK_MESSAGE_HOURS`.
 */
export const QUICK_MESSAGE_PRESETS = ['Dinner is ready.', 'Come downstairs.', "I'm heading out.", 'Can someone help me?'] as const;
export const QUICK_MESSAGE_HOURS = 2;
export const QUICK_MESSAGE_PUSH = true;

/** The same message sent again within this window is the one already sent (duplicate prevention). */
export const HOUSE_MESSAGE_DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

/** A message sent within the duplicate window, keyed in the state by the digest of its `houseMessageKey`. */
export type RecentHouseMessage = { atMs: number; notificationId: string; expiresAt: string };

/**
 * The messages still inside the duplicate window (Codex #357: every one of them, not only the
 * latest, so "Dinner is ready.", "Come downstairs.", "Dinner is ready." sends the third as a
 * duplicate). Malformed or out-of-window entries are dropped; a future `atMs` (clock skew
 * between servers) is kept until the window has passed from it.
 */
export function recentHouseMessages(entries: unknown, nowMs: number): Record<string, RecentHouseMessage> {
  const kept: Record<string, RecentHouseMessage> = {};
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return kept;
  for (const [digest, value] of Object.entries(entries as Record<string, unknown>)) {
    const entry = value as Partial<RecentHouseMessage> | null;
    if (!/^[0-9a-f]{32}$/.test(digest) || !entry || typeof entry.atMs !== 'number' || typeof entry.notificationId !== 'string' || typeof entry.expiresAt !== 'string') continue;
    if (nowMs - entry.atMs >= HOUSE_MESSAGE_DUPLICATE_WINDOW_MS) continue;
    kept[digest] = { atMs: entry.atMs, notificationId: entry.notificationId, expiresAt: entry.expiresAt };
  }
  return kept;
}

/** What counts as the same message: case, spacing and a trailing full stop or "!" ignored. */
export const houseMessageKey = (message: string): string =>
  message.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!\s]+$/, '');

export type HouseAnnouncementInput = { message: string; hours: number; push: boolean };

export type HouseAnnouncementValidation =
  | { ok: true; value: HouseAnnouncementInput }
  | { ok: false; message: string };

// Control characters other than newline are refused (they could hide text in a push).
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f]/;

export function validateHouseAnnouncement(input: unknown): HouseAnnouncementValidation {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, message: 'Write a message.' };
  const { message, hours, push } = input as Record<string, unknown>;
  if (typeof message !== 'string' || !message.trim()) return { ok: false, message: 'Write a message.' };
  const text = message.trim().replace(/\r\n?/g, '\n');
  if (text.length > HOUSE_ANNOUNCEMENT_MAX_LENGTH) return { ok: false, message: `Keep it under ${HOUSE_ANNOUNCEMENT_MAX_LENGTH} characters.` };
  if (CONTROL.test(text)) return { ok: false, message: 'Use plain text.' };
  if (typeof hours !== 'number' || !(HOUSE_ANNOUNCEMENT_HOURS as readonly number[]).includes(hours)) return { ok: false, message: 'Choose how long it stays up.' };
  if (typeof push !== 'boolean') return { ok: false, message: 'Choose whether to send a push.' };
  return { ok: true, value: { message: text, hours, push } };
}

/**
 * The newest house message still up, for the tablet's top bar (NO-25). Only `general`
 * notices count: that category is the one only owners and admins may write, so a member
 * allowed to send other categories (for example `chores`) cannot pin a banner by copying
 * the source type.
 */
export function pinnedAnnouncement<T extends { category?: string | null; sourceType?: string | null; createdAt: Date | null; expiresAt?: Date | null }>(
  notices: T[],
  nowMs: number,
): T | null {
  const live = notices.filter((notice) => notice.category === 'general' && notice.sourceType === HOUSE_ANNOUNCEMENT_SOURCE_TYPE
    && (!notice.expiresAt || notice.expiresAt.getTime() > nowMs));
  live.sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
  return live[0] ?? null;
}
