'use client';

import { auth } from '@/lib/firebase';
import { addScannedItemsAction } from '@/app/shopping/scanner-actions';
import { forgottenAliases } from './product-aliases';

/**
 * A member's confirmed "Increase quantity" (SH3-4) from a phone or desktop typed add (quick add,
 * Add Item, the command palette), sent through the server's add operation
 * (`addShoppingItemsForMember`, the person's `shopping.add` with its op ledger) instead of the
 * client's merge transaction, so the household alias it teaches ("milk" means "Whole milk") is
 * written by the server in the same transaction as the merge (`rememberAlias`). Online only:
 * offline nothing is asked, so nothing is confirmed. The caller gives the opId and resends with the
 * same one when a send never answered (`sendUntilAnswered`), so a lost answer never merges twice.
 *
 * - `merged`: the item was raised (and the alias remembered when it teaches one; an alias this
 *   device had just forgotten and taught again is offered again at once, `forgottenAliases`);
 * - `target_changed`: the item was bought or removed meanwhile; nothing was written (the
 *   caller adds a new item, as for a client merge that finds the item gone);
 * - `gone`: the list was deleted; nothing was written;
 * - `failed`: refused or unreachable (`code` says which); nothing is known to be written.
 */
export type ConfirmedMergeOutcome =
  | { status: 'merged' | 'target_changed' | 'gone' }
  | { status: 'failed'; code: string };

export async function mergeConfirmedOnServer(input: {
  opId: string;
  householdId: string;
  listId: string;
  targetId: string;
  entry: { name: string; quantity: number; size?: number; sizeUnit?: string };
}): Promise<ConfirmedMergeOutcome> {
  const user = auth.currentUser;
  if (!user) return { status: 'failed', code: 'unauthenticated' };
  const { name, quantity, size, sizeUnit } = input.entry;
  const answer = await addScannedItemsAction({
    idToken: await user.getIdToken(),
    householdId: input.householdId,
    uid: user.uid,
    opId: input.opId,
    listId: input.listId,
    entries: [{
      name,
      quantity,
      ...(size !== undefined && sizeUnit !== undefined ? { size, sizeUnit } : {}),
      mergeInto: input.targetId,
      rememberAlias: true,
    }],
  });
  if (!answer.ok) return { status: 'failed', code: answer.code };
  const result = answer.data;
  // An alias forgotten on this device and taught again here is offered again.
  if (result.status === 'added') for (const key of result.aliases ?? []) forgottenAliases.taughtAgain(input.householdId, key);
  if (result.status === 'added') return result.items.some((item) => !item.created && item.itemId === input.targetId) ? { status: 'merged' } : { status: 'failed', code: 'failed' };
  return { status: result.status };
}
