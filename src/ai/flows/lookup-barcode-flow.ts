'use server';

import { z } from 'zod';
import {
  executeAuthorizedAiAction,
  type AiActionContext,
  type AuthorizedHouseholdUser,
} from '@/ai/action-auth';
import type { AiActionResult } from '@/ai/errors';
import { lookupBarcodeForHousehold, type BarcodeLookupOutput } from '@/lib/server/barcode-lookup';

const LookupBarcodeInputSchema = z.object({
  barcode: z.string().trim().regex(/^\d{6,32}$/),
});
export type LookupBarcodeInput = z.infer<typeof LookupBarcodeInputSchema>;

/** The household library, then Open Food Facts (src/lib/server/barcode-lookup.ts). */
export type LookupBarcodeOutput = BarcodeLookupOutput;

// Not exported: every export of a 'use server' module is a server action anyone can call, and
// this takes an already-authorized user from its caller (audit 3 EH-12; only lookupBarcode,
// which authorizes first, calls it).
const lookupBarcodeForAuthorizedUser = async (
  rawInput: LookupBarcodeInput,
  user: AuthorizedHouseholdUser
): Promise<LookupBarcodeOutput> => {
  const { barcode } = LookupBarcodeInputSchema.parse(rawInput);
  return lookupBarcodeForHousehold(user.householdId, barcode);
};

export async function lookupBarcode(
  input: LookupBarcodeInput,
  context: AiActionContext
): Promise<AiActionResult<LookupBarcodeOutput>> {
  return executeAuthorizedAiAction({
    context,
    input,
    permission: 'shopping.view',
    flowName: 'barcode-lookup',
    maxRequestsPerMinute: 30,
    // Model-free (household library, then Open Food Facts): never spends or needs
    // the daily AI quota, so scanning keeps working when AI capacity is used up.
    consumeQuota: false,
    task: user => lookupBarcodeForAuthorizedUser(input, user),
  });
}
