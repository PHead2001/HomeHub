import 'server-only';

import type { Firestore } from 'firebase-admin/firestore';
import { normalizeGtin } from '@/lib/barcode/gtin';
import { storedNutrition } from '@/lib/barcode/nutrition';
import { MAX_PRODUCT_NAME_LENGTH, newProductData, photoUrlAcceptedOnCreate, productName } from '@/lib/barcode/library-writes';
import type { OperationContext } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';

// Saving a product to the household library, on the server (docs/modules/barcode-library/
// README.md, "Server operations"; audit BL-19, BL-22, 3 EH-23). One implementation for every
// surface: a person's "Save to library" (src/lib/server/personal-scanner.ts) and a wall
// tablet's device action (src/lib/server/device-shopping.ts, `library.save`, PIN level; no
// tablet screen offers it yet). Create-only under the normalised barcode id, as the phone's
// client transaction was (`saveOfferToLibrary`): a product someone saved meanwhile is never
// replaced (`exists`, a no-op in the ledger). The Admin SDK bypasses the rules, so the
// operation re-applies what `validBarcodeItemFields` asks of a create: a name of at most 200
// characters (the app keeps 120), a photo URL of this household's library folder or Open Food
// Facts (`photoUrlAcceptedOnCreate`), at most 20 allergens and a Nutri-Score of a to e, the
// writer as `createdByUid`. No device field is stored on the product (its rules allow none, so
// phones keep editing it); a tablet is recorded in its op ledger.

export type LibrarySaveInput = { barcode?: unknown; name?: unknown; imageUrl?: unknown; allergens?: unknown; nutriScore?: unknown };

export type LibrarySaveResult =
  | { status: 'saved'; productId: string; name: string }
  /** Someone saved this barcode first: their product stays. */
  | { status: 'exists'; productId: string };

const productOf = (householdId: string, input: LibrarySaveInput | null | undefined) => {
  const normalized = normalizeGtin(input?.barcode);
  if (!normalized.ok) throw new OperationError('invalid');
  const name = typeof input?.name === 'string' ? productName(input.name).slice(0, MAX_PRODUCT_NAME_LENGTH).trim() : '';
  if (!name) throw new OperationError('invalid');
  const imageUrl = input?.imageUrl === undefined || input.imageUrl === '' ? ''
    : typeof input.imageUrl === 'string' && photoUrlAcceptedOnCreate(householdId, input.imageUrl) ? input.imageUrl : null;
  if (imageUrl === null) throw new OperationError('invalid');
  if (input?.allergens !== undefined && (!Array.isArray(input.allergens) || input.allergens.length > 20)) throw new OperationError('invalid');
  if (input?.nutriScore !== undefined && input.nutriScore !== null && !['a', 'b', 'c', 'd', 'e'].includes(input.nutriScore as string)) throw new OperationError('invalid');
  const { allergens, nutriScore } = storedNutrition({ allergens: input?.allergens, nutriScore: input?.nutriScore });
  return { id: normalized.id, name, imageUrl, allergens, nutriScore };
};

/**
 * Saves a scanned product to the household library as the actor (`library.save`): created
 * under its normalised barcode with the name, the photo (if any), allergens and Nutri-Score,
 * and the actor as `createdByUid`; a product already saved under that barcode is left as it is
 * (`exists`). The op ledger's target is the product, so the same opId sent for another
 * barcode is a `conflict`.
 */
export async function saveProductToLibraryAs(
  db: Firestore,
  householdId: string,
  input: LibrarySaveInput,
  ctx: OperationContext,
): Promise<LibrarySaveResult> {
  const product = productOf(householdId, input);
  const ref = db.collection('households').doc(householdId).collection('barcode-library').doc(product.id);
  return db.runTransaction(async (tx): Promise<LibrarySaveResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) {
      if (replay.targetPath !== ref.path) throw new OperationError('conflict');
      return replay.summary.result as LibrarySaveResult;
    }
    const existing = await tx.get(ref);
    if (existing.exists) {
      const result: LibrarySaveResult = { status: 'exists', productId: product.id };
      ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result, noop: true } });
      return result;
    }
    tx.create(ref, {
      ...newProductData({ name: product.name, photo: product.imageUrl ? { imageUrl: product.imageUrl } : null, uid: ctx.actor.uid, now: ctx.now }),
      ...(product.allergens.length > 0 ? { allergens: product.allergens } : {}),
      ...(product.nutriScore ? { nutriScore: product.nutriScore } : {}),
    });
    const result: LibrarySaveResult = { status: 'saved', productId: product.id, name: product.name };
    ctx.hooks?.finalize(tx, { targetPath: ref.path, summary: { result }, targetName: product.name });
    return result;
  });
}
