'use client';

import { collection, onSnapshot } from 'firebase/firestore';
import { db, auth } from '@/lib/firebase';
import { forgetProductAliasAction } from '@/app/shopping/alias-actions';
import { aliasesFromDocs, type StoredAlias } from '@/lib/products/aliases';
import { useLive } from './live';
import { liveKey } from './live-state';

/**
 * The household's product aliases (SH3-4, `product-aliases`), live, for every phone and desktop
 * matcher caller (quick add, Add Item, the scan cards). Written only by the server (see
 * src/lib/products/aliases.ts); the household keeps at most `MAX_HOUSEHOLD_ALIASES`, so the
 * listener stays small. Out-of-shape documents are ignored.
 */
const NO_ALIASES: StoredAlias[] = [];

export function useProductAliases(householdId: string | null | undefined): readonly StoredAlias[] {
  const key = liveKey('product-aliases', householdId);
  return useLive(key, NO_ALIASES, (next, fail) => onSnapshot(
    collection(db, 'households', householdId as string, 'product-aliases'),
    { includeMetadataChanges: true },
    (snapshot) => next(aliasesFromDocs(snapshot.docs), snapshot.metadata),
    fail,
  )).value;
}

/** "Not the same? Forget": removes one alias through the server. Throws with the refusal when it fails. */
export async function forgetProductAlias(householdId: string, aliasKey: string): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error('Your sign-in could not be verified. Sign in again.');
  const result = await forgetProductAliasAction({ idToken: await user.getIdToken(), householdId, aliasKey });
  if (!result.ok) throw Object.assign(new Error(`Could not forget it (${result.code}).`), { code: result.code });
}
