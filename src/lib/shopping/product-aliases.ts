'use client';

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { collection, onSnapshot } from 'firebase/firestore';
import { db, auth } from '@/lib/firebase';
import { forgetProductAliasAction } from '@/app/shopping/alias-actions';
import { aliasesFromDocs, createForgottenAliases, type StoredAlias } from '@/lib/products/aliases';
import { useLive } from './live';
import { liveKey } from './live-state';

/**
 * The household's product aliases (SH3-4, `product-aliases`), live, for every phone and desktop
 * matcher caller (quick add, Add Item, the scan cards). Written only by the server (see
 * src/lib/products/aliases.ts); the household keeps at most `MAX_HOUSEHOLD_ALIASES`, so the
 * listener stays small. Out-of-shape documents are ignored. An alias this device forgot is left
 * out at once, before the listener has seen the server's delete (`forgottenAliases`).
 */
const NO_ALIASES: StoredAlias[] = [];

/** This page's forgotten aliases (one store for every hook and the command palette). */
export const forgottenAliases = createForgottenAliases();

/** Re-renders when an alias is forgotten or restored on this device. */
export function useForgottenAliasesVersion(): number {
  return useSyncExternalStore(forgottenAliases.subscribe, forgottenAliases.version, forgottenAliases.version);
}

export function useProductAliases(householdId: string | null | undefined): readonly StoredAlias[] {
  const key = liveKey('product-aliases', householdId);
  const state = useLive(key, NO_ALIASES, (next, fail) => onSnapshot(
    collection(db, 'households', householdId as string, 'product-aliases'),
    { includeMetadataChanges: true },
    (snapshot) => next(aliasesFromDocs(snapshot.docs), snapshot.metadata),
    fail,
  ));
  const version = useForgottenAliasesVersion();
  // Only data the server confirmed ends a Forget's override: the cache may still hold the alias.
  const confirmed = Boolean(householdId) && state.status === 'ready' && !state.fromCache;
  // Also on `version`: a key forgotten when the confirmed data already lacks it settles at once.
  useEffect(() => {
    if (confirmed && householdId) forgottenAliases.settle(householdId, state.value);
  }, [confirmed, householdId, state.value, version]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` is the store's change signal.
  return useMemo(() => forgottenAliases.hide(householdId, state.value), [householdId, state.value, version]);
}

/**
 * "Not the same? Forget": removes one alias through the server. The alias stops being offered on
 * this device at once (before the server answers) and comes back if the server refuses; a newer
 * confirmation of the same name (`confirmedAt` of the alias forgotten) is still offered; throws
 * with the refusal when it fails.
 */
export async function forgetProductAlias(householdId: string, aliasKey: string, confirmedAt?: number | null): Promise<void> {
  forgottenAliases.forget(householdId, aliasKey, confirmedAt);
  try {
    const user = auth.currentUser;
    if (!user) throw new Error('Your sign-in could not be verified. Sign in again.');
    const result = await forgetProductAliasAction({ idToken: await user.getIdToken(), householdId, aliasKey });
    if (!result.ok) throw Object.assign(new Error(`Could not forget it (${result.code}).`), { code: result.code });
  } catch (error) {
    forgottenAliases.restore(householdId, aliasKey);
    throw error;
  }
}
