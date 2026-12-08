'use server';

import { timeServerAction } from '@/lib/server/action-timing';
import { AuthorizationError } from '@/lib/server/auth';
import { OperationError } from '@/lib/server/operation-errors';
import { forgetProductAliasForMember, type ForgetAliasResult } from '@/lib/server/product-aliases';

// Household product aliases (SH3-4, docs/modules/product-matching/README.md): "Not the same?
// Forget" under a question that came from an alias. Logic: src/lib/server/product-aliases.ts.
// Aliases are learned only inside the add that performs a confirmed merge; there is no action
// that writes one.

export type AliasActionResult = { ok: true; data: ForgetAliasResult } | { ok: false; code: string };

export async function forgetProductAliasAction(input: { idToken: string; householdId: string; aliasKey: string }): Promise<AliasActionResult> {
  return timeServerAction('shopping.forgetAlias', async (): Promise<AliasActionResult> => {
    try {
      return { ok: true, data: await forgetProductAliasForMember(input) };
    } catch (error) {
      if (error instanceof AuthorizationError) return { ok: false, code: error.code };
      if (error instanceof OperationError) return { ok: false, code: error.code };
      console.error('Forget product alias failed', error instanceof Error ? error.message : String(error));
      return { ok: false, code: 'failed' };
    }
  });
}
