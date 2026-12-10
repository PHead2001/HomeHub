import 'server-only';

import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import { isDocId } from '@functions/shared/push-media';
import { publicDisplayName } from '@/lib/member-directory';
import { DEFAULT_SHOPPING_CATEGORIES, buildShoppingListItem, normalizeSourceUrl, normalizeStoredCategories } from '@/lib/shopping-items';
import { mergeStampOf } from '@/lib/dashboard/quick-add-undo';
import { MAX_ITEM_QUANTITY, findMergeTarget, isStillPurchased, itemNameKey, normalizeItemName } from '@/lib/shopping/items';
import { parseAddEntriesIndexed, type AddEntryInput } from '@/lib/shopping/add-entries';
import { aliasToRemember, aliasesToPrune } from '@/lib/products/aliases';
import { initialCategory, matchListCategory, rememberedCategories, type CategorySource } from '@/lib/shopping/local-categories';
import { MAX_CATEGORIZE_BATCH } from '@/ai/limits';
import { photoUrlAcceptedOnCreate } from '@/lib/barcode/library-writes';
import { isLedgerEntry, undoPlan, type OperationContext, type OperationUndoContext } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';
import { createdByOperation, type OpLedgerEntry } from '@/lib/server/op-ledger';
import { rememberOf, rememberRead, rememberUndo, rememberWrite, rememberedPhotoOf, rememberedRefOf, type RememberOutcome } from '@/lib/server/library-operations';
import { removeUndonePhoto, type RememberPhotoClaim, type UndonePhoto } from '@/lib/server/library-photo-uploads';

// Shopping item writes as an actor, on the server (docs/modules/shopping/README.md, "Wall
// tablets" and "Server operations"; docs/modules/devices/README.md, "Device actions: shopping";
// audit 3 EH-23). One implementation per operation, shared by every surface: a wall tablet's
// device actions (src/lib/server/device-shopping.ts) and a person's scans
// (src/lib/server/personal-scanner.ts), whose wrappers also carry the personal Shopping page's
// ticks, typed adds, edits, removes and their Undo through the offline queue
// (src/lib/shopping/personal-item-ops.ts). Each operation runs with the
// Admin SDK in one transaction, in the order every `…As` operation follows
// (operation-context.ts): the authority re-check and the context's precheck first, then the
// reads, then the writes, the finalize last. It knows nothing of the surface: refusals are
// neutral (`OperationError`), and who may undo comes from the context (`UndoAuthority`). The
// documents are the personal path's: `buildShoppingListItem` builds a new item, a name still
// needed on the list merges into that item (`findMergeTarget`, re-read inside the transaction)
// unless the entry chose a target (`mergeInto`) or a new item (`forceNew`), the category comes
// from `initialCategory` (no AI here: a name nothing knows is saved under Other as `fallback`, or
// as `pending` when the caller categorises it afterwards), and a tick writes the fields of
// `tickUpdate` with the server's time and the opId as `purchaseOpId`. The actor's uid goes into
// `addedByUid` / `purchasedByUid` (WT-18c); a tablet's attribution goes into
// `deviceAttribution` (a new item) and `purchaseDeviceAttribution` (a tick, bound to its
// `purchaseOpId`, so a later personal un-tick or re-tick never leaves a stale claim).

/** Every write lives under a list that still exists (the rules' `shoppingListExists`, SH-9b). */
const listRefOf = (db: Firestore, householdId: string, listId: string) =>
  db.collection('households').doc(householdId).collection('shopping-lists').doc(listId);

/** An add, tick or Undo whose input is out of shape (the neutral `invalid`). */
export class ShoppingOperationError extends OperationError {
  constructor() {
    super('invalid');
  }
}

const idOf = (value: unknown): string => {
  if (!isDocId(value)) throw new ShoppingOperationError();
  return value;
};

/** A new item's category with the AI's aisle (SH3-24) when nothing else knew the name. */
const withAiCategory = (
  initial: { category: string; categorySource: CategorySource },
  aiCategory: string | undefined,
  categories: readonly string[],
): { category: string; categorySource: CategorySource } => {
  if (initial.categorySource !== 'fallback' && initial.categorySource !== 'pending') return initial;
  const listed = matchListCategory(aiCategory, categories);
  return listed && listed.toLowerCase() !== 'other' ? { category: listed, categorySource: 'ai' } : initial;
};

/**
 * SH3-24: the names of an add that would be saved under Other because nothing deterministic knows
 * them (no choice, no item of the same name to merge into, no remembered category on the list, no
 * keyword), with the list's categories: what a tablet add asks the AI about before it runs. Read
 * outside any transaction (the add re-reads everything inside its own). Null when the list is gone
 * or the input is out of shape (the add then answers for itself); `names` is empty when nothing
 * needs AI, so a familiar item never costs an AI request.
 */
export async function aiSortCandidates(
  db: Firestore,
  householdId: string,
  input: { listId: unknown; entries: unknown; selectedCategory?: unknown },
): Promise<{ names: string[]; categories: string[] } | null> {
  if (!isDocId(input?.listId)) return null;
  const parsed = parseAddEntriesIndexed(input.entries);
  if (!parsed) return null;
  if (typeof input.selectedCategory === 'string' && input.selectedCategory) return { names: [], categories: [] };
  const listRef = listRefOf(db, householdId, input.listId);
  const [list, config, itemsSnapshot] = await Promise.all([
    listRef.get(),
    listRef.collection('config').doc('categories').get(),
    listRef.collection('items').get(),
  ]);
  if (!list.exists) return null;
  const categories = (config.exists ? normalizeStoredCategories(config.data()) : null) ?? DEFAULT_SHOPPING_CATEGORIES;
  const known = itemsSnapshot.docs.map((doc) => ({
    id: doc.id,
    name: typeof doc.get('name') === 'string' ? doc.get('name') as string : '',
    status: doc.get('status') === 'purchased' ? 'purchased' as const : 'needed' as const,
    category: typeof doc.get('category') === 'string' ? doc.get('category') as string : null,
    categorySource: typeof doc.get('categorySource') === 'string' ? doc.get('categorySource') as string : null,
    nameKey: typeof doc.get('nameKey') === 'string' ? doc.get('nameKey') as string : null,
  }));
  const remembered = rememberedCategories(known);
  const names = new Map<string, string>();
  for (const entry of parsed.entries) {
    if (entry.mergeInto !== undefined) continue;
    if (!entry.forceNew && findMergeTarget(known, entry.name)) continue;
    const { categorySource } = initialCategory({ name: entry.name, categories, remembered, aiAvailable: true });
    if (categorySource === 'pending' && !names.has(itemNameKey(entry.name))) names.set(itemNameKey(entry.name), entry.name);
  }
  return { names: [...names.values()].slice(0, MAX_CATEGORIZE_BATCH), categories: [...categories] };
}

/** The entries of one add, checked as the personal quick add parses them (`parseAddEntries`). */
const entriesOf = (value: unknown): { entries: AddEntryInput[]; entryOf: number[] } => {
  const parsed = parseAddEntriesIndexed(value);
  if (!parsed) throw new ShoppingOperationError();
  return parsed;
};

/** One item an add touched, as stored in the op ledger: a new item, or a needed item it raised. */
export type AddedItem =
  /** `pendingCategory`: saved under Other for the caller's AI categorisation (`categorize: 'later'` only). */
  | { itemId: string; name: string; quantity: number; created: true; category: string; pendingCategory?: true }
  /**
   * A merge: `quantity` is what this add put on it in total (several entries into one item are one record).
   * `mergeStamp`: the item's version as this add read it (`mergeStampOf`: its edit stamp, restore and
   * last tick; absent when it has none), so the command palette's own Undo (QA-9, `itemUndoPlan`) can
   * tell whether anyone changed it since. The merge itself writes none of those fields.
   */
  | { itemId: string; name: string; quantity: number; created: false; before: number; after: number; mergeStamp?: string };

export type AddResult =
  /**
   * `library`: only with the scan card's "Remember this barcode" on (SH3-22): saved by this add, or already saved.
   * `aliases`: the household aliases this add remembered (SH3-4, entries with `rememberAlias`), by key.
   */
  | {
    status: 'added'; listId: string; items: AddedItem[]; library?: RememberOutcome; aliases?: string[];
    /**
     * The item each submitted entry went to, in the order sent (several entries of one name are
     * folded into one, so they name the same item): the created item, or the needed item it
     * raised, also when the automatic match ("Eggs" raising "Egg") gives it another name. Absent
     * in an answer stored before it existed (a replay of an older add).
     */
    entryItemIds?: string[];
  }
  /** The list was deleted meanwhile: nothing was written. */
  | { status: 'gone'; listId: string }
  /**
   * An entry's explicit `mergeInto` target is no longer a still-needed item of this list
   * (deleted, bought, or never on it): nothing was written. Recorded as a no-op, so a retry
   * with the same opId gets this answer again; the caller asks again with a new opId.
   */
  | { status: 'target_changed'; listId: string; itemIds: string[] };

/** The quantity a merge may store (the rules' item bound). */
const QUANTITY_CEILING = 100_000;

/** The optional extras of an add, checked as the rules check an item a phone writes. */
export type AddExtras = {
  /** A category of the list chosen by the person (`manual`); one not on the list is ignored. */
  selectedCategory?: unknown;
  /** The scanned code, stored on every new item (scan to tick matches by it). */
  barcode?: unknown;
  /** The product photo (the household library's or Open Food Facts'), on every new item. */
  imageUrl?: unknown;
  /**
   * The share target's saved link (EH-23), on every new item (never on a merge): an absolute
   * http(s) URL of at most 2,048 characters as `normalizeSourceUrl` keeps it (the rules' bound on
   * `sourceUrl`). Anything else is `invalid`. Only a person's add passes it; a tablet never does.
   */
  sourceUrl?: unknown;
  /**
   * `later`: a name nothing knows is saved under Other as `pending`, for the caller's own
   * batched AI categorisation afterwards (as the phone's save path). Absent: `fallback`
   * (no AI, as on a tablet).
   */
  categorize?: unknown;
  /**
   * The scan card's "Remember this barcode" (SH3-22): on, the product's fields besides its
   * barcode and name (`RememberInput`); the product is saved to the household library in this
   * add's transaction under the scanned `barcode` (required, 6 to 32 digits) with the name of
   * the single entry, create-only. Off: absent, null or false.
   */
  remember?: unknown;
  /**
   * SH3-23, set only by the wall tablet's device layer (never from a client field): the tablet
   * upload `remember`'s product takes as its photo (`rememberOf`).
   */
  rememberPhoto?: RememberPhotoClaim | null;
};

const extrasOf = (householdId: string, input: AddExtras) => {
  const barcode = input.barcode === undefined ? undefined
    : typeof input.barcode === 'string' && input.barcode.trim() && input.barcode.trim().length <= 128 ? input.barcode.trim() : null;
  const imageUrl = input.imageUrl === undefined || input.imageUrl === '' ? undefined
    : typeof input.imageUrl === 'string' && photoUrlAcceptedOnCreate(householdId, input.imageUrl) ? input.imageUrl : null;
  const selected = input.selectedCategory === undefined || input.selectedCategory === '' ? undefined
    : typeof input.selectedCategory === 'string' && input.selectedCategory.length <= 100 ? input.selectedCategory : null;
  const sourceUrl = input.sourceUrl === undefined ? undefined
    : typeof input.sourceUrl === 'string' && normalizeSourceUrl(input.sourceUrl) === input.sourceUrl ? input.sourceUrl : null;
  if (barcode === null || imageUrl === null || selected === null || sourceUrl === null) throw new ShoppingOperationError();
  if (input.categorize !== undefined && input.categorize !== 'later') throw new ShoppingOperationError();
  return { barcode, imageUrl, selected, sourceUrl, aiLater: input.categorize === 'later' };
};

/**
 * Adds items to a list as the actor (`shopping.add`, a tablet's quick add or a personal scan).
 * Each entry goes where its choice says, decided on the items read in this transaction:
 * - no choice (the default): into the list's still-needed item of the same name
 *   (`findMergeTarget`), else a new item;
 * - `mergeInto`: into that item, which must still be a needed item of this list
 *   (`target_changed` otherwise, nothing written);
 * - `forceNew`: always a new needed item (ids carry a random suffix, so a same-name item is never touched).
 * An entry with `rememberAlias` (a confirmed "Increase quantity", SH3-4) also stores its typed
 * name as a household alias of the item it raised (`product-aliases/{aliasKey}`), in this
 * transaction and only when the add writes: never for an item the automatic merge would have
 * picked anyway, nor for a name that is already the item's own product name. The household keeps
 * at most `MAX_HOUSEHOLD_ALIASES`; the oldest confirmed are deleted to make room.
 * A merge raises the quantity (several entries into one item add up, capped at the rules'
 * bound) and stamps `mergedAt`; a new item has the actor as `addedByUid` and, on a tablet,
 * its `deviceAttribution`. A list deleted meanwhile is `gone` (nothing is written; the ledger
 * records a no-op). The op ledger's target is the list, so the same opId sent for another list
 * is a `conflict`.
 */
export async function addShoppingItemsAs(
  db: Firestore,
  householdId: string,
  input: { listId: unknown; entries: unknown } & AddExtras,
  ctx: OperationContext,
  /**
   * SH3-24, set only by the wall tablet's device layer (never from a client field): aisles the
   * AI chose for names nothing deterministic knows (by `itemNameKey`), asked before this add as
   * the person adding (`aiSortCandidates`). Used only for a new item whose category would
   * otherwise be Other (`fallback` or `pending`), and only when it is one of the list's
   * categories; such an item is stored with `categorySource: 'ai'`, in this one write.
   */
  options: { aiCategories?: ReadonlyMap<string, string> } = {},
): Promise<AddResult> {
  const listId = idOf(input?.listId);
  const { entries, entryOf } = entriesOf(input?.entries);
  const extras = extrasOf(householdId, input ?? {});
  const listRef = listRefOf(db, householdId, listId);
  // The card adds one product: remembering needs exactly one entry and the scanned barcode.
  const remembering = input?.remember !== undefined && input.remember !== null && input.remember !== false;
  if (remembering && (entries.length !== 1 || extras.barcode === undefined)) throw new ShoppingOperationError();
  const rememberProduct = remembering ? rememberOf(householdId, input.remember, extras.barcode, entries[0].name, input.rememberPhoto) : null;
  return db.runTransaction(async (tx): Promise<AddResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) {
      if (replay.targetPath !== listRef.path) throw new OperationError('conflict');
      return replay.summary.result as AddResult;
    }
    // SH3-4: the household's aliases, read only when an entry confirms one (to keep the cap).
    const aliasesRef = db.collection('households').doc(householdId).collection('product-aliases');
    const learning = entries.some((entry) => entry.rememberAlias);
    const [list, config, itemsSnapshot, saved, storedAliases] = await Promise.all([
      tx.get(listRef),
      tx.get(listRef.collection('config').doc('categories')),
      tx.get(listRef.collection('items')),
      rememberRead(tx, db, householdId, rememberProduct),
      learning ? tx.get(aliasesRef) : Promise.resolve(null),
    ]);
    if (!list.exists) {
      const result: AddResult = { status: 'gone', listId };
      ctx.hooks?.finalize(tx, { targetPath: listRef.path, summary: { result, noop: true } });
      return result;
    }
    const categories = (config.exists ? normalizeStoredCategories(config.data()) : null) ?? DEFAULT_SHOPPING_CATEGORIES;
    const known = itemsSnapshot.docs.map((doc) => ({
      id: doc.id,
      name: typeof doc.get('name') === 'string' ? doc.get('name') as string : '',
      status: doc.get('status') === 'purchased' ? 'purchased' as const : 'needed' as const,
      category: typeof doc.get('category') === 'string' ? doc.get('category') as string : null,
      categorySource: typeof doc.get('categorySource') === 'string' ? doc.get('categorySource') as string : null,
      nameKey: typeof doc.get('nameKey') === 'string' ? doc.get('nameKey') as string : null,
      quantity: typeof doc.get('quantity') === 'number' ? doc.get('quantity') as number : 1,
      mergeStamp: mergeStampOf(doc.data()),
    }));
    // An explicit target must still be a needed item of this list (re-read here).
    const stale = entries
      .filter((entry) => entry.mergeInto !== undefined && !known.some((item) => item.id === entry.mergeInto && item.status === 'needed'))
      .map((entry) => entry.mergeInto!);
    if (stale.length > 0) {
      const result: AddResult = { status: 'target_changed', listId, itemIds: [...new Set(stale)] };
      ctx.hooks?.finalize(tx, { targetPath: listRef.path, summary: { result, noop: true } });
      return result;
    }
    const selectedCategory = extras.selected === undefined ? undefined
      : categories.find((category) => category.toLowerCase() === extras.selected!.toLowerCase());
    const remembered = rememberedCategories(known);
    const actor = ctx.actor;
    const merges = new Map<string, Extract<AddedItem, { created: false }>>();
    const items: AddedItem[] = [];
    const learned = new Map<string, { alias: string; name: string }>();
    /** The item each parsed entry went to. */
    const itemOfEntry: string[] = [];
    for (const entry of entries) {
      const target = entry.forceNew ? undefined
        : entry.mergeInto !== undefined ? known.find((item) => item.id === entry.mergeInto)
          : findMergeTarget(known, entry.name);
      if (target && entry.rememberAlias && target.name && findMergeTarget(known, entry.name)?.id !== target.id) {
        const key = aliasToRemember(entry.name, target.name);
        if (key) learned.set(key, { alias: entry.name, name: target.name });
      }
      if (target) {
        const merged = merges.get(target.id);
        const before = merged?.after ?? target.quantity;
        const after = Math.min(QUANTITY_CEILING, before + entry.quantity);
        if (merged) {
          merged.after = after;
          merged.quantity += entry.quantity;
        } else {
          const record = {
            itemId: target.id, name: target.name || entry.name, quantity: entry.quantity, created: false as const, before, after,
            ...(target.mergeStamp ? { mergeStamp: target.mergeStamp } : {}),
          };
          merges.set(target.id, record);
          items.push(record);
        }
        itemOfEntry.push(target.id);
        continue;
      }
      const { category, categorySource } = withAiCategory(
        initialCategory({ name: entry.name, categories, selectedCategory, remembered, aiAvailable: extras.aiLater }),
        options.aiCategories?.get(itemNameKey(entry.name)),
        categories,
      );
      const { itemId, data } = buildShoppingListItem({
        name: entry.name, quantity: entry.quantity, category, categorySource, addedByUid: actor.uid,
        barcode: extras.barcode, imageUrl: extras.imageUrl, sourceUrl: extras.sourceUrl, size: entry.size, sizeUnit: entry.sizeUnit, packCount: entry.packCount, packageText: entry.packageText,
      });
      tx.create(listRef.collection('items').doc(itemId), {
        ...data,
        createdAt: Timestamp.fromDate(ctx.now),
        ...(actor.device ? { deviceAttribution: actor.device } : {}),
      });
      itemOfEntry.push(itemId);
      items.push({ itemId, name: entry.name, quantity: entry.quantity, created: true, category, ...(categorySource === 'pending' ? { pendingCategory: true as const } : {}) });
    }
    // One write per merged item, with everything this add put on it.
    for (const merged of merges.values()) {
      // mergedAt: the addition counts as the list's use (SH3-15), as a phone's merge.
      tx.update(listRef.collection('items').doc(merged.itemId), { quantity: merged.after, mergedAt: FieldValue.serverTimestamp() });
    }
    // Remembered only when the add itself writes (a `gone` or `target_changed` add saves nothing).
    const library = rememberWrite(tx, db, householdId, rememberProduct, saved, ctx);
    // SH3-4: the confirmed aliases, and the oldest ones beyond the household's cap removed.
    if (learned.size > 0 && storedAliases) {
      const existing = storedAliases.docs.map((doc) => {
        const at = doc.get('confirmedAt');
        return { key: doc.id, confirmedMs: at instanceof Timestamp ? at.toMillis() : null };
      });
      for (const key of aliasesToPrune(existing, [...learned.keys()])) tx.delete(aliasesRef.doc(key));
      for (const [key, alias] of learned) {
        tx.set(aliasesRef.doc(key), { alias: alias.alias, name: alias.name, confirmedByUid: actor.uid, confirmedAt: Timestamp.fromDate(ctx.now) });
      }
    }
    const aliases = learned.size > 0 && storedAliases ? [...learned.keys()] : [];
    const result: AddResult = {
      status: 'added', listId, items, ...(library ? { library } : {}), ...(aliases.length > 0 ? { aliases } : {}),
      entryItemIds: entryOf.map((index) => itemOfEntry[index]),
    };
    ctx.hooks?.finalize(tx, { targetPath: listRef.path, summary: { result }, targetName: typeof list.get('name') === 'string' ? list.get('name') as string : null });
    return result;
  });
}

export type TickResult =
  | { status: 'ticked'; listId: string; itemId: string; name: string }
  /** Someone ticked it first: their purchase stays (never ticked again). */
  | { status: 'already'; listId: string; itemId: string; name: string; byName: string | null }
  /** The item or its list was removed meanwhile. */
  | { status: 'gone'; listId: string; itemId: string };

/**
 * Ticks a needed item as the actor (`shopping.tick` on a tablet): `status: 'purchased'`, the
 * actor as `purchasedByUid`, the server's time as `purchasedAt`, the opId as `purchaseOpId`
 * (an earlier `undoOpId` removed), as `tickUpdate` writes it. An item already purchased keeps
 * its buyer (`already`), one gone (or its list) is `gone`; both are no-ops in the ledger.
 */
export async function tickShoppingItemAs(
  db: Firestore,
  householdId: string,
  input: { listId: unknown; itemId: unknown },
  ctx: OperationContext,
): Promise<TickResult> {
  const listId = idOf(input?.listId);
  const itemId = idOf(input?.itemId);
  const listRef = listRefOf(db, householdId, listId);
  const itemRef = listRef.collection('items').doc(itemId);
  const opId = ctx.opId;
  if (!opId) throw new ShoppingOperationError();
  return db.runTransaction(async (tx): Promise<TickResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) {
      if (replay.targetPath !== itemRef.path) throw new OperationError('conflict');
      return replay.summary.result as TickResult;
    }
    const [list, item] = await Promise.all([tx.get(listRef), tx.get(itemRef)]);
    const name = typeof item.get('name') === 'string' ? item.get('name') as string : 'Item';
    if (!list.exists || !item.exists) {
      const result: TickResult = { status: 'gone', listId, itemId };
      ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, noop: true } });
      return result;
    }
    if (item.get('status') === 'purchased') {
      const buyer = item.get('purchasedByUid');
      const member = typeof buyer === 'string' && isDocId(buyer) ? await tx.get(listRef.parent.parent!.collection('members').doc(buyer)) : null;
      const byName = member?.exists ? publicDisplayName(member.get('displayName'), '') || null : null;
      const result: TickResult = { status: 'already', listId, itemId, name, byName };
      ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, noop: true } });
      return result;
    }
    tx.update(itemRef, {
      status: 'purchased',
      purchasedByUid: ctx.actor.uid,
      purchasedAt: Timestamp.fromDate(ctx.now),
      purchaseOpId: opId,
      undoOpId: FieldValue.delete(),
      ...(ctx.actor.device ? { purchaseDeviceAttribution: { ...ctx.actor.device, purchaseOpId: opId } } : {}),
    });
    const result: TickResult = { status: 'ticked', listId, itemId, name };
    ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result }, targetName: name });
    return result;
  });
}

/* -------------------------------------------------------------------------- */
/* Undo (WT-20a/b, EH-23): by the original's opId, compare-and-revert          */
/* -------------------------------------------------------------------------- */

export type ShoppingUndoResult =
  /** `library` (an add that saved the product to the library, SH3-22): `removed` with the items, or `kept` because it was used or corrected meanwhile. */
  | { status: 'undone'; library?: 'removed' | 'kept' }
  /** Undone before, or the action changed nothing (a no-op): nothing to take back. */
  | { status: 'already' }
  /** The action never arrived: a tombstone now holds its opId, so it is refused if it comes later. */
  | { status: 'not_applied' };

/**
 * An Undo's context: the actor and hooks of the surface, and its `UndoAuthority` (who may
 * undo and when: a tablet's ledger, credential generation and window, or the personal
 * ledger's same person and window). See `undoPlan` in operation-context.ts.
 */
export type ShoppingUndoContext = OperationUndoContext;

/** The list a ledger entry of `shopping.add` points at (`households/h/shopping-lists/<id>`). */
const listOfEntry = (db: Firestore, householdId: string, entry: OpLedgerEntry): DocumentReference => {
  const prefix = `households/${householdId}/shopping-lists/`;
  const id = entry.targetPath?.startsWith(prefix) ? entry.targetPath.slice(prefix.length) : '';
  if (!isDocId(id)) throw new OperationError('not_undoable');
  return listRefOf(db, householdId, id);
};

/** The item a ledger entry of `shopping.tick` points at. */
const itemOfEntry = (db: Firestore, householdId: string, entry: OpLedgerEntry): DocumentReference => {
  const prefix = `households/${householdId}/shopping-lists/`;
  const rest = entry.targetPath?.startsWith(prefix) ? entry.targetPath.slice(prefix.length).split('/') : [];
  if (rest.length !== 3 || rest[1] !== 'items' || !isDocId(rest[0]) || !isDocId(rest[2])) throw new OperationError('not_undoable');
  return listRefOf(db, householdId, rest[0]).collection('items').doc(rest[2]);
};

/**
 * A new item this add created, untouched since (no tick, edit, late category or re-create by
 * anyone): created in the add's own commit (`createdByOperation`: an item deleted and
 * restored under the same id is a later document and does not count), added by this person,
 * on this tablet (a device context) or on no tablet (a personal one).
 */
const createdByThisAdd = (snapshot: DocumentSnapshot, ledger: DocumentSnapshot, ctx: ShoppingUndoContext): boolean =>
  createdByOperation(snapshot, ledger)
  && snapshot.get('addedByUid') === ctx.actor.uid
  && (snapshot.get('deviceAttribution.deviceId') ?? null) === (ctx.actor.device?.deviceId ?? null);

/**
 * The Undo of an add (`shopping.add.undo`, a tablet's or a person's): every item it created is deleted while
 * it is still the document the add created and unchanged since (`createdByOperation`: no tick,
 * edit, category change, or delete and restore by anyone), and every needed item it merged into goes back to its earlier quantity while it is
 * still needed at exactly the quantity this add left. Anything changed since (by a phone,
 * another tablet or this one) is `changed_since` and nothing is written: Undo never
 * overwrites a later change (WT-20b).
 */
export async function undoShoppingAddAs(db: Firestore, householdId: string, ctx: ShoppingUndoContext): Promise<ShoppingUndoResult> {
  // The photo of a product this Undo removed, deleted after the commit (SH3-23, `removeUndonePhoto`).
  let undonePhoto = null as UndonePhoto | null;
  const outcome = await db.runTransaction(async (tx): Promise<ShoppingUndoResult> => {
    undonePhoto = null;
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const listRef = listOfEntry(db, householdId, planned);
    const stored = (planned.summary.result ?? {}) as { status?: unknown; items?: unknown };
    if (stored.status !== 'added' || !Array.isArray(stored.items)) throw new OperationError('not_undoable');
    const added = stored.items as AddedItem[];
    const refs = added.map((entry) => listRef.collection('items').doc(idOf(entry.itemId)));
    // The add's ledger entry was created in the add's own transaction, so its creation time is
    // the commit time of every item the add merged into: an item whose last write is still
    // that one was changed by nobody since (no rename, no quantity there and back, no delete
    // and restore under the same id).
    const ledger = await tx.get(ctx.undo.ledgerRef);
    const addedAt = ledger.exists ? ledger.createTime : undefined;
    const snapshots = refs.length > 0 ? await tx.getAll(...refs) : [];
    const libraryRef = rememberedRefOf(db, householdId, stored as Record<string, unknown>);
    const product = libraryRef ? await tx.get(libraryRef) : null;
    const unchanged = added.every((entry, index) => {
      const snapshot = snapshots[index];
      if (!snapshot?.exists) return false;
      if (entry.created) return createdByThisAdd(snapshot, ledger, ctx);
      return Boolean(addedAt && snapshot.updateTime?.isEqual(addedAt))
        && snapshot.get('status') === 'needed' && snapshot.get('quantity') === entry.after;
    });
    if (!unchanged) throw new OperationError('changed_since');
    added.forEach((entry, index) => {
      if (entry.created) tx.delete(refs[index]);
      else tx.update(refs[index], { quantity: entry.before });
    });
    // A product the card saved with this add: removed while still untouched, else kept.
    const library = rememberUndo(tx, product, ledger, ctx.actor.uid);
    if (library === 'removed') undonePhoto = rememberedPhotoOf(householdId, product, stored as Record<string, unknown>);
    const result: ShoppingUndoResult = library ? { status: 'undone', library } : { status: 'undone' };
    ctx.hooks!.finalize(tx, { targetPath: listRef.path, summary: { result }, undo: 'reversed' });
    return result;
  });
  if (undonePhoto) await removeUndonePhoto(db, householdId, undonePhoto, ctx.actor.uid);
  return outcome;
}

/**
 * The Undo of a tick (`shopping.tick.undo`): back to needed with the fields of
 * `undoTickUpdate` (`undoOpId` = the tick's opId, buyer and time cleared) and the purchase
 * attribution removed, only while the item is still purchased under this tick's
 * `purchaseOpId` by the same person. A newer tick or un-tick by anyone, or a removed item, is
 * `changed_since` and nothing is written.
 */
export async function undoShoppingTickAs(db: Firestore, householdId: string, ctx: ShoppingUndoContext): Promise<ShoppingUndoResult> {
  return db.runTransaction(async (tx): Promise<ShoppingUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const itemRef = itemOfEntry(db, householdId, planned);
    const item = await tx.get(itemRef);
    const opId = ctx.opId!;
    const stillThisTick = item.exists
      && item.get('status') === 'purchased'
      && item.get('purchaseOpId') === opId
      && item.get('purchasedByUid') === ctx.actor.uid;
    if (!stillThisTick) throw new OperationError('changed_since');
    tx.update(itemRef, {
      status: 'needed',
      undoOpId: opId,
      purchasedByUid: null,
      purchasedAt: null,
      purchaseDeviceAttribution: FieldValue.delete(),
    });
    const result: ShoppingUndoResult = { status: 'undone' };
    ctx.hooks!.finalize(tx, { targetPath: itemRef.path, summary: { result }, undo: 'reversed', targetName: typeof item.get('name') === 'string' ? item.get('name') as string : null });
    return result;
  });
}


/* -------------------------------------------------------------------------- */
/* The cart and the item sheet (SH3-7, SH3-8): Not bought, edit, remove      */
/* -------------------------------------------------------------------------- */

/** The item of a list an operation acts on (both ids checked). */
const itemTarget = (db: Firestore, householdId: string, input: { listId: unknown; itemId: unknown }) => {
  const listId = idOf(input?.listId);
  const itemId = idOf(input?.itemId);
  const listRef = listRefOf(db, householdId, listId);
  return { listId, itemId, listRef, itemRef: listRef.collection('items').doc(itemId) };
};

const nameOf = (snapshot: DocumentSnapshot): string => (typeof snapshot.get('name') === 'string' ? snapshot.get('name') as string : 'Item');

const millisOf = (value: unknown): number | null => (value instanceof Timestamp ? value.toMillis() : null);

/**
 * The item is still exactly what the operation left: its last write is the operation's own
 * commit (the ledger entry was created in that transaction). A tick, edit, un-tick, put-away
 * stamp or category change by anyone since is a later write.
 */
const unchangedSince = (snapshot: DocumentSnapshot, ledger: DocumentSnapshot): boolean =>
  Boolean(snapshot.exists && ledger.exists && ledger.createTime && snapshot.updateTime?.isEqual(ledger.createTime));

/** A replay of the same opId must name the same item (else `conflict`). */
const replayOf = <T,>(replay: { targetPath: string | null; summary: Record<string, unknown> }, path: string): T => {
  if (replay.targetPath !== path) throw new OperationError('conflict');
  return replay.summary.result as T;
};

export type UntickResult =
  | { status: 'unticked'; listId: string; itemId: string; name: string }
  /** Not in the cart (someone un-ticked it first, or it was never bought): nothing changed. */
  | { status: 'not_purchased'; listId: string; itemId: string; name: string }
  /** The item or its list was removed meanwhile (put away and cleared, or deleted). */
  | { status: 'gone'; listId: string; itemId: string };

/**
 * "Not bought" from the cart (`shopping.untick`, SH3-7): a purchased item back to needed with
 * the fields of the phone's un-tick (`untickUpdate`: buyer and time cleared), and the tablet's
 * purchase attribution removed with the purchase it described. The purchase it reverses
 * (buyer, time, `purchaseOpId`, attribution) is kept in the op ledger for the Undo. An item
 * not in the cart is `not_purchased` and one gone is `gone` (no-ops in the ledger).
 */
export async function untickShoppingItemAs(
  db: Firestore,
  householdId: string,
  input: { listId: unknown; itemId: unknown },
  ctx: OperationContext,
): Promise<UntickResult> {
  const { listId, itemId, listRef, itemRef } = itemTarget(db, householdId, input);
  return db.runTransaction(async (tx): Promise<UntickResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) return replayOf<UntickResult>(replay, itemRef.path);
    const [list, item] = await Promise.all([tx.get(listRef), tx.get(itemRef)]);
    if (!list.exists || !item.exists) {
      const result: UntickResult = { status: 'gone', listId, itemId };
      ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, noop: true } });
      return result;
    }
    const name = nameOf(item);
    if (item.get('status') !== 'purchased') {
      const result: UntickResult = { status: 'not_purchased', listId, itemId, name };
      ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, noop: true } });
      return result;
    }
    const attribution = item.get('purchaseDeviceAttribution');
    const purchase = {
      purchasedByUid: typeof item.get('purchasedByUid') === 'string' ? item.get('purchasedByUid') as string : null,
      purchasedAtMs: millisOf(item.get('purchasedAt')),
      purchaseOpId: typeof item.get('purchaseOpId') === 'string' ? item.get('purchaseOpId') as string : null,
      device: attribution && typeof attribution === 'object' ? attribution as Record<string, unknown> : null,
    };
    tx.update(itemRef, { status: 'needed', purchasedByUid: null, purchasedAt: null, purchaseDeviceAttribution: FieldValue.delete() });
    const result: UntickResult = { status: 'unticked', listId, itemId, name };
    ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, purchase }, targetName: name });
    return result;
  });
}

/**
 * The Undo of "Not bought" (`shopping.untick.undo`): the item back in the cart as it was
 * (the same buyer, time, `purchaseOpId` and attribution), only while nobody has written it
 * since the un-tick (compare-and-revert: its last write is still the un-tick's commit). A tick,
 * edit or removal since is `changed_since` and nothing is written.
 */
export async function undoShoppingUntickAs(db: Firestore, householdId: string, ctx: ShoppingUndoContext): Promise<ShoppingUndoResult> {
  return db.runTransaction(async (tx): Promise<ShoppingUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const itemRef = itemOfEntry(db, householdId, planned);
    const purchase = planned.summary.purchase as { purchasedByUid?: unknown; purchasedAtMs?: unknown; purchaseOpId?: unknown; device?: unknown } | undefined;
    if (!purchase) throw new OperationError('not_undoable');
    const [ledger, item] = await Promise.all([tx.get(ctx.undo.ledgerRef), tx.get(itemRef)]);
    if (!unchangedSince(item, ledger) || item.get('status') !== 'needed') throw new OperationError('changed_since');
    tx.update(itemRef, {
      status: 'purchased',
      purchasedByUid: typeof purchase.purchasedByUid === 'string' ? purchase.purchasedByUid : null,
      purchasedAt: typeof purchase.purchasedAtMs === 'number' ? Timestamp.fromMillis(purchase.purchasedAtMs) : null,
      ...(typeof purchase.purchaseOpId === 'string' ? { purchaseOpId: purchase.purchaseOpId } : {}),
      ...(purchase.device && typeof purchase.device === 'object' ? { purchaseDeviceAttribution: purchase.device } : {}),
    });
    const result: ShoppingUndoResult = { status: 'undone' };
    ctx.hooks!.finalize(tx, { targetPath: itemRef.path, summary: { result }, undo: 'reversed', targetName: nameOf(item) });
    return result;
  });
}

/** What the item sheet may change (SH3-8): any of them, at least one. */
/**
 * `status`: the state the editor saw the item in (`needed` when absent, as a wall tablet's sheet
 * edits only needed items); an item no longer in that state is `gone`, so a queued edit never
 * lands on an item bought or put back meanwhile.
 */
export type ItemEditInput = { listId: unknown; itemId: unknown; name?: unknown; quantity?: unknown; category?: unknown; status?: unknown };

export type ItemEditResult =
  | { status: 'saved'; listId: string; itemId: string; name: string }
  /** The item was bought, or it or its list was removed, meanwhile: nothing written. */
  | { status: 'gone'; listId: string; itemId: string };

/** The fields an edit writes and its Undo puts back (absent before: removed again). */
const EDIT_FIELDS = ['name', 'nameKey', 'quantity', 'category', 'categorySource', 'editedByUid', 'editedAt'] as const;

/**
 * An edit from the item sheet (`shopping.editItem`, SH3-8): the changed fields only, as the
 * phone's sheet writes them (`editUpdate`): a name normalised as typed names are
 * (`normalizeItemName`, with its `nameKey`), a whole quantity from 1 to 999, an aisle of the
 * list's own categories as a `manual` choice; signed with `editedByUid` and the time. The
 * values it replaced are kept in the op ledger for the Undo. A field left out is not touched,
 * so another person's change to it meanwhile stays. An item gone, or no longer needed (bought meanwhile), is `gone` (a no-op).
 */
export async function editShoppingItemAs(db: Firestore, householdId: string, input: ItemEditInput, ctx: OperationContext): Promise<ItemEditResult> {
  const { listId, itemId, listRef, itemRef } = itemTarget(db, householdId, input);
  const changes: { name?: string; nameKey?: string; quantity?: number } = {};
  if (input.name !== undefined) {
    const name = typeof input.name === 'string' ? normalizeItemName(input.name) : '';
    if (!name) throw new ShoppingOperationError();
    changes.name = name;
    changes.nameKey = itemNameKey(name);
  }
  if (input.quantity !== undefined) {
    const quantity = input.quantity;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ITEM_QUANTITY) throw new ShoppingOperationError();
    changes.quantity = quantity;
  }
  if (input.category !== undefined && (typeof input.category !== 'string' || !input.category || input.category.length > 100)) throw new ShoppingOperationError();
  if (Object.keys(changes).length === 0 && input.category === undefined) throw new ShoppingOperationError();
  if (input.status !== undefined && input.status !== 'needed' && input.status !== 'purchased') throw new ShoppingOperationError();
  const seen = input.status === 'purchased' ? 'purchased' : 'needed';
  return db.runTransaction(async (tx): Promise<ItemEditResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) return replayOf<ItemEditResult>(replay, itemRef.path);
    const [list, item, config] = await Promise.all([tx.get(listRef), tx.get(itemRef), tx.get(listRef.collection('config').doc('categories'))]);
    // The sheet edits the item as it saw it (a tablet: needed): one bought or put back meanwhile
    // (a queued edit, or a tick while the tablet waited for a face) is left exactly as it is, as
    // one removed is.
    if (!list.exists || !item.exists || item.get('status') !== seen) {
      const result: ItemEditResult = { status: 'gone', listId, itemId };
      ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, noop: true } });
      return result;
    }
    const update: FirebaseFirestore.DocumentData = { ...changes };
    if (input.category !== undefined) {
      const categories = (config.exists ? normalizeStoredCategories(config.data()) : null) ?? DEFAULT_SHOPPING_CATEGORIES;
      const category = categories.find((entry) => entry.toLowerCase() === (input.category as string).toLowerCase());
      if (!category) throw new ShoppingOperationError();
      update.category = category;
      update.categorySource = 'manual';
    }
    update.editedByUid = ctx.actor.uid;
    update.editedAt = Timestamp.fromDate(ctx.now);
    // What this edit replaces (Timestamps as milliseconds), for its Undo.
    const before = Object.fromEntries(Object.keys(update).map((key) => {
      const value = item.get(key);
      return [key, value instanceof Timestamp ? { ms: value.toMillis() } : value === undefined ? null : value];
    }));
    tx.update(itemRef, update);
    const name = changes.name ?? nameOf(item);
    const result: ItemEditResult = { status: 'saved', listId, itemId, name };
    ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, before: Object.entries(before).map(([k, v]) => ({ k, v })) }, targetName: name });
    return result;
  });
}

/**
 * The Undo of an edit (`shopping.editItem.undo`): every field it changed back to the value it
 * replaced (a field that was absent is removed), only while nobody has written the item since
 * (compare-and-revert). Anything later is `changed_since` and nothing is written.
 */
export async function undoShoppingEditAs(db: Firestore, householdId: string, ctx: ShoppingUndoContext): Promise<ShoppingUndoResult> {
  return db.runTransaction(async (tx): Promise<ShoppingUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const itemRef = itemOfEntry(db, householdId, planned);
    const stored = planned.summary.before;
    if (!Array.isArray(stored)) throw new OperationError('not_undoable');
    const [ledger, item] = await Promise.all([tx.get(ctx.undo.ledgerRef), tx.get(itemRef)]);
    if (!unchangedSince(item, ledger)) throw new OperationError('changed_since');
    const revert: FirebaseFirestore.DocumentData = {};
    for (const entry of stored as Array<{ k?: unknown; v?: unknown }>) {
      if (!(EDIT_FIELDS as readonly unknown[]).includes(entry?.k)) throw new OperationError('not_undoable');
      const value = entry.v;
      revert[entry.k as string] = value === null || value === undefined ? FieldValue.delete()
        : typeof value === 'object' && typeof (value as { ms?: unknown }).ms === 'number' ? Timestamp.fromMillis((value as { ms: number }).ms)
          : value;
    }
    tx.update(itemRef, revert);
    const result: ShoppingUndoResult = { status: 'undone' };
    ctx.hooks!.finalize(tx, { targetPath: itemRef.path, summary: { result }, undo: 'reversed', targetName: nameOf(item) });
    return result;
  });
}

export type RemoveResult =
  | { status: 'removed'; listId: string; itemId: string; name: string }
  /** Already removed (or its list): nothing to remove. */
  | { status: 'gone'; listId: string; itemId: string };

/**
 * "Remove" from the item sheet (`shopping.remove`, SH3-8; the permission a phone's delete
 * needs, shopping.delete): the item deleted. Its document as it was is kept in the op ledger
 * (field by field, so no field is read as a person's name) for the Undo.
 */
export async function removeShoppingItemAs(db: Firestore, householdId: string, input: { listId: unknown; itemId: unknown }, ctx: OperationContext): Promise<RemoveResult> {
  const { listId, itemId, listRef, itemRef } = itemTarget(db, householdId, input);
  return db.runTransaction(async (tx): Promise<RemoveResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) return replayOf<RemoveResult>(replay, itemRef.path);
    const [list, item] = await Promise.all([tx.get(listRef), tx.get(itemRef)]);
    if (!list.exists || !item.exists) {
      const result: RemoveResult = { status: 'gone', listId, itemId };
      ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, noop: true } });
      return result;
    }
    const name = nameOf(item);
    tx.delete(itemRef);
    const result: RemoveResult = { status: 'removed', listId, itemId, name };
    const removed = Object.entries(item.data() ?? {}).map(([k, v]) => ({ k, v }));
    ctx.hooks?.finalize(tx, { targetPath: itemRef.path, summary: { result, removed }, targetName: name });
    return result;
  });
}

/**
 * The Undo of "Remove" (`shopping.remove.undo`): the item put back exactly as it was, only
 * while it is still absent and its list still exists (an item re-created or a list deleted
 * since is `changed_since`, nothing written).
 */
export async function undoShoppingRemoveAs(db: Firestore, householdId: string, ctx: ShoppingUndoContext): Promise<ShoppingUndoResult> {
  return db.runTransaction(async (tx): Promise<ShoppingUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const itemRef = itemOfEntry(db, householdId, planned);
    const removed = planned.summary.removed;
    if (!Array.isArray(removed) || removed.length === 0) throw new OperationError('not_undoable');
    const [list, item] = await Promise.all([tx.get(itemRef.parent.parent!), tx.get(itemRef)]);
    if (!list.exists || item.exists) throw new OperationError('changed_since');
    const data = Object.fromEntries((removed as Array<{ k?: unknown; v?: unknown }>).flatMap((entry) => (typeof entry?.k === 'string' ? [[entry.k, entry.v]] : [])));
    tx.create(itemRef, data);
    const result: ShoppingUndoResult = { status: 'undone' };
    ctx.hooks!.finalize(tx, { targetPath: itemRef.path, summary: { result }, undo: 'reversed', targetName: typeof data.name === 'string' ? data.name : null });
    return result;
  });
}

/* -------------------------------------------------------------------------- */
/* Clear purchased (EH-23): the Shopping page's "Clear purchased" / "Clear only" */
/* -------------------------------------------------------------------------- */

/** At most this many items in one clear (the page sends a longer list in parts). */
export const MAX_CLEAR_ITEMS = 200;

export type ClearResult =
  /** `deleted`: those of the ids that were still purchased (the rest were left). */
  | { status: 'cleared'; listId: string; deleted: string[] }
  /** The list was deleted meanwhile: nothing was written. */
  | { status: 'gone'; listId: string; deleted: [] };

/**
 * "Clear purchased" (`shopping.clear`; the permission a phone's delete needs, shopping.delete):
 * deletes those of `itemIds` (the purchased items the person confirmed, captured when they
 * pressed Clear) that are still purchased now, re-read in this transaction, and answers which.
 * An item another member un-ticked (or removed) since is left alone; never "whatever is
 * purchased now". No Undo (the page's clear has none; Put away & clear is the trip's).
 */
export async function clearPurchasedItemsAs(db: Firestore, householdId: string, input: { listId: unknown; itemIds: unknown }, ctx: OperationContext): Promise<ClearResult> {
  const listId = idOf(input?.listId);
  const ids = input?.itemIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_CLEAR_ITEMS) throw new ShoppingOperationError();
  const itemIds = ids.map(idOf);
  if (new Set(itemIds).size !== itemIds.length) throw new ShoppingOperationError();
  const listRef = listRefOf(db, householdId, listId);
  return db.runTransaction(async (tx): Promise<ClearResult> => {
    await ctx.authorize?.(tx);
    const { replay } = (await ctx.hooks?.precheck(tx)) ?? {};
    if (replay) return replayOf<ClearResult>(replay, listRef.path);
    const list = await tx.get(listRef);
    if (!list.exists) {
      const result: ClearResult = { status: 'gone', listId, deleted: [] };
      ctx.hooks?.finalize(tx, { targetPath: listRef.path, summary: { result, noop: true } });
      return result;
    }
    const snapshots = await Promise.all(itemIds.map((id) => tx.get(listRef.collection('items').doc(id))));
    const deleted: string[] = [];
    snapshots.forEach((snapshot) => {
      if (snapshot.exists && isStillPurchased(snapshot.data())) {
        tx.delete(snapshot.ref);
        deleted.push(snapshot.id);
      }
    });
    const result: ClearResult = { status: 'cleared', listId, deleted };
    ctx.hooks?.finalize(tx, { targetPath: listRef.path, summary: { result, ...(deleted.length === 0 ? { noop: true } : {}) }, targetName: nameOf(list) });
    return result;
  });
}
