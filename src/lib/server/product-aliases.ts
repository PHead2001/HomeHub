import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { authorizeMember, type IdTokenVerifier } from '@/lib/server/auth';
import { OperationError } from '@/lib/server/operation-errors';
import { MAX_ALIAS_KEY_LENGTH } from '@/lib/products/aliases';

// Household product aliases on the server (docs/modules/product-matching/README.md, "Household
// aliases"; SH3-4). An alias is written only by the add operation that performs the member's
// confirmed merge (`addShoppingItemsAs` with `rememberAlias`, shopping-item-operations.ts);
// clients may read them and never write them (firestore.rules, `product-aliases`). The one
// other write is this: forgetting a wrong alias ("Not the same? Forget"), for a current member
// holding shopping.edit, the permission the add itself needs.

export type ForgetAliasInput = { idToken: unknown; householdId: unknown; aliasKey: unknown };
export type ForgetAliasResult = { status: 'forgotten' | 'absent'; aliasKey: string };

const keyOf = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > MAX_ALIAS_KEY_LENGTH || value.includes('/') || value === '.' || value === '..' || /^__.*__$/.test(value)) {
    throw new OperationError('invalid');
  }
  return value;
};

/**
 * Deletes one household alias (by its key, `aliasKeyOf` of the typed name). Only the caller's
 * own household is reachable: the path is built from the verified membership. Forgetting an
 * alias that is not there is `absent` (nothing to do), so a repeated tap is harmless.
 */
export async function forgetProductAliasForMember(input: ForgetAliasInput, options: { verify?: IdTokenVerifier } = {}): Promise<ForgetAliasResult> {
  const aliasKey = keyOf(input?.aliasKey);
  const member = await authorizeMember({ idToken: input?.idToken, householdId: input?.householdId }, 'shopping.edit', { verify: options.verify });
  const ref = adminDb.collection('households').doc(member.householdId).collection('product-aliases').doc(aliasKey);
  return adminDb.runTransaction(async (tx) => {
    await member.recheck(tx);
    const current = await tx.get(ref);
    if (!current.exists) return { status: 'absent', aliasKey } as const;
    tx.delete(ref);
    return { status: 'forgotten', aliasKey } as const;
  });
}
