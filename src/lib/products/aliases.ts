/**
 * Household product aliases (SH3-4): "milk" means "Whole milk" in this household, because a
 * member said so once. An alias is learned only when a member answers a product-match
 * question with "Increase quantity" (the typed name merged into a still-needed item it only
 * resembled), and only the server writes it, inside the add operation that performs that merge
 * (`addShoppingItemsAs`, src/lib/server/shopping-item-operations.ts). Stored one per typed name
 * under `households/{householdId}/product-aliases/{aliasKey}`; clients read them (members with
 * shopping.view, and a wall tablet with Shopping on) and feed them to the matcher
 * (`matchProducts(..., { aliases })`), where they give the kind `alias`: suggested, never
 * merged without the member's tap. Pure (no Firebase), unit tested in
 * tests/unit/product-matching.test.ts.
 */
import { productName } from './normalise';
import type { HouseholdAlias } from './matching';

/** The most aliases a household keeps: confirming one more forgets the oldest. */
export const MAX_HOUSEHOLD_ALIASES = 200;

/** The longest alias key (document id) stored. */
export const MAX_ALIAS_KEY_LENGTH = 200;

/**
 * A stored alias as clients read it: the typed name, the product it means, and its key, with
 * `confirmedAt` (milliseconds) when the document carries a readable time: a Forget remembers it,
 * so a newer confirmation of the same key is told apart from the one forgotten.
 */
export type StoredAlias = HouseholdAlias & { key: string; confirmedAt?: number };

/** Milliseconds of a stored time (a Firestore Timestamp, or its seconds and nanoseconds), or null. */
export function timeMillis(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const stamp = value as { toMillis?: unknown; seconds?: unknown; nanoseconds?: unknown };
  const millis = typeof stamp.toMillis === 'function'
    ? (stamp.toMillis as () => unknown)()
    : typeof stamp.seconds === 'number' ? stamp.seconds * 1000 + (typeof stamp.nanoseconds === 'number' ? Math.floor(stamp.nanoseconds / 1e6) : 0) : null;
  return typeof millis === 'number' && Number.isFinite(millis) ? millis : null;
}

/**
 * The document id an alias is stored under: the typed name's product key, so "Milk", "milk."
 * and "MILK" are one alias ("milk"). Null when the name has no key or the key cannot be a
 * Firestore document id.
 */
export function aliasKeyOf(name: string): string | null {
  const key = productName(typeof name === 'string' ? name : '').key;
  if (!key || key.length > MAX_ALIAS_KEY_LENGTH || key.includes('/') || key === '.' || key === '..' || /^__.*__$/.test(key)) return null;
  return key;
}

/**
 * The alias key worth remembering when `typed` was merged into the product called `target`,
 * or null: a typed name that is already the target's own product name ("Whole milk 1 gallon"
 * for "Whole milk") teaches nothing.
 */
export function aliasToRemember(typed: string, target: string): string | null {
  const key = aliasKeyOf(typed);
  if (!key) return null;
  const targetKey = productName(typeof target === 'string' ? target : '').key;
  if (!targetKey || targetKey === key) return null;
  return key;
}

/** One alias document as stored, or null when it is out of shape (never trusted further). */
export function readStoredAlias(id: string, data: Record<string, unknown> | undefined | null): StoredAlias | null {
  if (!data) return null;
  const { alias, name } = data;
  if (typeof alias !== 'string' || typeof name !== 'string' || !alias.trim() || !name.trim()) return null;
  if (aliasKeyOf(alias) !== id) return null;
  const confirmedAt = timeMillis(data.confirmedAt);
  return { key: id, alias, name, ...(confirmedAt !== null ? { confirmedAt } : {}) };
}

/** Alias documents as the matcher takes them (ignoring any that are out of shape), at most the cap. */
export function aliasesFromDocs(docs: ReadonlyArray<{ id: string; data: () => Record<string, unknown> | undefined }>): StoredAlias[] {
  return docs.flatMap((entry) => {
    const alias = readStoredAlias(entry.id, entry.data());
    return alias ? [alias] : [];
  }).slice(0, MAX_HOUSEHOLD_ALIASES);
}

/**
 * Which stored aliases to delete so that, once `incoming` are written, at most `cap` remain:
 * the ones confirmed longest ago first (unknown times first, then by key, so the choice is
 * deterministic). An incoming key is never pruned (it is being confirmed now).
 */
export function aliasesToPrune(
  existing: ReadonlyArray<{ key: string; confirmedMs: number | null }>,
  incoming: readonly string[],
  cap: number = MAX_HOUSEHOLD_ALIASES,
): string[] {
  const keep = new Set(incoming);
  const total = new Set([...existing.map((entry) => entry.key), ...incoming]).size;
  const excess = total - Math.max(0, cap);
  if (excess <= 0) return [];
  return existing
    .filter((entry) => !keep.has(entry.key))
    .sort((a, b) => (a.confirmedMs ?? -Infinity) - (b.confirmedMs ?? -Infinity) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, excess)
    .map((entry) => entry.key);
}

/**
 * The aliases this device has forgotten ("Not the same? Forget") that its alias data may still
 * hold. The listener (and the command palette's one-shot read) catches up with the server's
 * delete a moment later, and a forgotten alias must never be offered again on the very next add.
 * `forget` records the exact confirmation forgotten: the key and its `confirmedAt` (null when
 * unknown). That confirmation (and any older one) is hidden in every read, whenever it was taken;
 * a newer confirmation of the same key (taught again by any member or the wall tablet) is shown.
 * A known confirmation is never stored again once deleted, so its record is kept for the page's
 * life and nothing a later snapshot holds (the key absent, or confirmed again) ends it: a stale
 * read, such as an open palette's index, keeps hiding it. Only an unknown one is ended by
 * server-confirmed data without the key (`settle`). Readers keep the alias data as read and hide
 * at use, so `restore` (the Forget failed) brings the alias back everywhere, an open palette
 * included. This device teaching the same alias again (`taughtAgain`) gives a newer confirmation,
 * shown anyway, so it ends only an unknown confirmation's override. Scoped by household; `version` changes on
 * every change, for `useSyncExternalStore`.
 */
export type ForgottenAliases = {
  forget(householdId: string, key: string, confirmedAt?: number | null): void;
  restore(householdId: string, key: string): void;
  /** This device taught `key` again: a newer confirmation, shown anyway; ends only an unknown one's override. */
  taughtAgain(householdId: string, key: string): void;
  /** `aliases` without the forgotten ones; the same array when none of them is forgotten. */
  hide<T extends { key: string; confirmedAt?: number }>(householdId: string | null | undefined, aliases: readonly T[]): readonly T[];
  /** Server-confirmed alias data arrived: ends an override of an unknown confirmation it no longer holds. */
  settle(householdId: string, aliases: ReadonlyArray<{ key: string; confirmedAt?: number }>): void;
  subscribe(listener: () => void): () => void;
  version(): number;
};

/** Whether `alias` is the one forgotten (confirmed at `forgotten`, null: unknown), not a newer confirmation. */
const isForgotten = (alias: { confirmedAt?: number }, forgotten: number | null) =>
  forgotten === null || alias.confirmedAt === undefined || alias.confirmedAt <= forgotten;

export function createForgottenAliases(): ForgottenAliases {
  const byHousehold = new Map<string, Map<string, number | null>>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  return {
    forget(householdId, key, confirmedAt = null) {
      const keys = byHousehold.get(householdId) ?? new Map<string, number | null>();
      const stamp = confirmedAt ?? null;
      if (keys.has(key) && keys.get(key) === stamp) return;
      keys.set(key, stamp);
      byHousehold.set(householdId, keys);
      changed();
    },
    restore(householdId, key) {
      const keys = byHousehold.get(householdId);
      if (!keys?.delete(key)) return;
      if (keys.size === 0) byHousehold.delete(householdId);
      changed();
    },
    taughtAgain(householdId, key) {
      const keys = byHousehold.get(householdId);
      if (!keys || !keys.has(key) || keys.get(key) !== null) return;
      keys.delete(key);
      if (keys.size === 0) byHousehold.delete(householdId);
      changed();
    },
    hide(householdId, aliases) {
      const keys = householdId ? byHousehold.get(householdId) : undefined;
      if (!keys || keys.size === 0) return aliases;
      const kept = aliases.filter((alias) => !keys.has(alias.key) || !isForgotten(alias, keys.get(alias.key) ?? null));
      return kept.length === aliases.length ? aliases : kept;
    },
    settle(householdId, aliases) {
      const keys = byHousehold.get(householdId);
      if (!keys) return;
      const present = new Set(aliases.map((alias) => alias.key));
      let dropped = false;
      for (const [key, stamp] of [...keys]) {
        // A known confirmation stays recorded (see above); an unknown one ends once the key is gone.
        if (stamp === null && !present.has(key)) {
          keys.delete(key);
          dropped = true;
        }
      }
      if (keys.size === 0) byHousehold.delete(householdId);
      if (dropped) changed();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    version: () => version,
  };
}
