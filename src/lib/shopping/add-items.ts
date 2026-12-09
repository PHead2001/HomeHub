'use client';

/**
 * The one save path for new shopping items (QA-6, SH-4, SH-16, SH-28a, BL-1),
 * shared by the Shopping list (dialog, quick add, scan) and the pantry's "Put on a
 * list" (the command palette and the share target add through the server's add since
 * EH-23, `addEntriesThroughServer` in personal-item-ops.ts):
 *
 * 1. Every entry saves at once with a category from the member's choice, else the
 *    name's remembered category, else the local keyword map, else `Other` marked
 *    `pending` (online) or `fallback` (offline). Nothing waits for AI.
 * 2. Online, a name still needed on the list merges into that item in a
 *    transaction (adds the entry's quantity; a scan adds 1). "Still needed" is
 *    the product-matching service's automatic match (`findMergeTarget`), or
 *    the item the member chose for the entry (`mergeTargetId`, SH3-4; null
 *    never merges). Offline nothing merges. A chosen item the automatic match
 *    would not have picked (a confirmed "Increase quantity" on a similar or
 *    alias match) is raised by the server's add operation instead
 *    (`mergeConfirmedOnServer`), which remembers the typed name as a
 *    household alias in the same transaction (SH3-4).
 * 3. Each write is classified by `trackWrite` (saved / stored-locally / sending /
 *    uncertain / failed), so the caller says only what is known.
 * 4. Then ONE batched AI call per submission (up to 40 names) for the `pending`
 *    items; each answer is written in a transaction only when the item is still
 *    `pending`/`local`, its name is unchanged and its household and list are still
 *    the active ones (`shouldApplyLateCategory`). A slow or failed call changes
 *    nothing: the items stay where they are.
 */

import { doc, getDocFromCache, runTransaction, setDoc } from 'firebase/firestore';
import { categorizeGroceryItems } from '@/ai/flows/categorize-grocery-items-flow';
import { MAX_CATEGORIZE_BATCH } from '@/ai/limits';
import { getAiActionContext, unwrapAiActionResult } from '@/ai/client';
import { auth, db, getLocalPersistence } from '@/lib/firebase';
import { isBrowserOffline } from '@/lib/firestore-offline';
import { onHouseholdForgotten } from '@/lib/auth/household-scope';
import { buildShoppingListItem } from '@/lib/shopping-items';
import type { ShoppingListItem } from '@/lib/types';
import { mergeIntoNeededItem } from './item-transactions';
import { mergeStampOf } from '@/lib/dashboard/quick-add-undo';
import { findMergeTarget, itemNameKey, mergeTargetFor, type QuickAddEntry } from './items';
import { mergeConfirmedOnServer, type ConfirmedMergeOutcome } from './confirmed-merge';
import { answerWithin, createUnresolvedOps, sendUntilAnswered, unresolvedMergeKey, UnresolvedSendError } from './resend';
import { initialCategory, lateResultTarget, rememberedCategories, shouldApplyLateCategory, type CategorySource } from './local-categories';
import { peekSettled, settleTimedOutMerge, trackWrite, type SaveState, type SettledState, type TrackWriteDeps } from './save-status';

export type AddEntry = QuickAddEntry & {
  size?: number;
  sizeUnit?: string;
  /**
   * The member's answer to a product-match question (SH3-4): the id of the
   * still-needed item to raise ("Increase quantity"), or null to add a new item
   * ("Add as a new item"). Absent: the automatic same-product merge decides.
   */
  mergeTargetId?: string | null;
};

export type EntryOutcome = {
  entry: AddEntry;
  /** Display name (the merged item's own name when merged). */
  name: string;
  merged: boolean;
  /** The created item, or the still-needed item it merged into (for quick add's Undo, QA-9). */
  itemId?: string;
  state: SaveState;
  category: string;
  categorySource?: CategorySource;
  error?: unknown;
  /** Final answer for entries that were still pending (resolves at once otherwise). */
  settled: Promise<SettledState>;
  /** Said with the pending status (a scan held only by this page: keep it open). */
  note?: string;
  /**
   * Where the entry ended up once `settled` says saved: the created item, or the
   * still-needed item it merged into (a timed-out merge may end as a create).
   * Null when it failed. Quick add's Undo reads it for late confirmations (QA-9).
   */
  saveTarget?: Promise<SaveTarget | null>;
  /** A merge's `editStamp` as its transaction read the item (QA-9). */
  editStamp?: string | null;
};

/** Where a saved entry ended up; a merge carries the item's edit stamp as the merge read it. */
export type SaveTarget = {
  itemId: string; merged: boolean; editStamp?: string | null;
  /**
   * What the add put on the item as a whole, when the server says (its answer): a created item's
   * quantity, or a merge's `after - before` (less than asked at the quantity ceiling, 0 when the
   * item was already there). The command palette's Undo takes back exactly this.
   */
  quantity?: number;
};

export type CategorizationReport = {
  /** Names sent to the model (0 when nothing needed it, offline, or no AI). */
  requested: number;
  /** Names whose category the answer changed. */
  applied: string[];
  /**
   * The call failed: names whose write the server had confirmed by then (they
   * stay under Other), and names still unconfirmed (only "not sorted": their
   * write may yet fail). Entries that had already failed are in neither.
   */
  unavailable: string[];
  unconfirmed: string[];
  reason?: string;
};

export type ActiveTarget = { householdId: string | null; listId: string | null } | null;

type KnownItem = Pick<ShoppingListItem, 'id' | 'name' | 'status' | 'category'> & Partial<Pick<ShoppingListItem, 'categorySource' | 'nameKey'>>;

/** Categories remembered this session per household (AI answers and manual picks), on top of the list's items. */
const sessionMemory = new Map<string, Map<string, string>>();
const remember = (householdId: string, name: string, category: string) => {
  const memory = sessionMemory.get(householdId) ?? new Map<string, string>();
  memory.set(itemNameKey(name), category);
  sessionMemory.set(householdId, memory);
};
// A household this device no longer shows (SL-3) leaves nothing behind here.
onHouseholdForgotten((householdId) => {
  if (householdId === null) sessionMemory.clear();
  else sessionMemory.delete(householdId);
  unresolvedMerges.forget(householdId);
});

// One batched call at a time per page: the server allows one in-flight request per
// user and flow, so a second submission waits for the first instead of failing busy.
let aiQueue: Promise<unknown> = Promise.resolve();
const AI_CLIENT_TIMEOUT_MS = 20_000;
/** How long a confirmed merge through the server is waited for before it shows as pending (SH3-4). */
const CONFIRMED_MERGE_WAIT_MS = 8_000;
/**
 * Confirmed merges whose outcome is not known yet (SH3-4), by household, list, item and entry:
 * adding the same entry to the same item again reuses the held opId until the server answers.
 */
const unresolvedMerges = createUnresolvedOps();

const trackDeps = (kind: TrackWriteDeps['kind'], cacheReflectsWrite?: () => Promise<boolean>): TrackWriteDeps => ({
  kind,
  persistence: getLocalPersistence,
  offline: isBrowserOffline,
  cacheReflectsWrite,
});

const aiReason = (error: unknown) => error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error';

export async function addItemsToList({
  householdId,
  listId,
  uid,
  entries,
  categories,
  knownItems = [],
  selectedCategory,
  imageUrl,
  barcode,
  sourceUrl,
  allowMerge = true,
  active,
  onLateError,
}: {
  householdId: string;
  listId: string;
  /** Signed-in uid, written as `addedByUid`. */
  uid: string | null | undefined;
  entries: readonly AddEntry[];
  categories: readonly string[];
  /** Items already on the list (merge targets and remembered categories). */
  knownItems?: readonly KnownItem[];
  selectedCategory?: string;
  imageUrl?: string;
  barcode?: string;
  sourceUrl?: string;
  /** False: always create, never merge (with `sourceUrl`, a saved link). */
  allowMerge?: boolean;
  /** The household and list a late AI answer may still touch. */
  active: () => ActiveTarget;
  /** A write that was still pending and later failed. */
  onLateError?: (name: string, error: unknown) => void;
}): Promise<{ outcomes: EntryOutcome[]; categorization: Promise<CategorizationReport> }> {
  const offline = isBrowserOffline();
  const remembered = rememberedCategories(knownItems);
  sessionMemory.get(householdId)?.forEach((category, key) => { if (!remembered.has(key)) remembered.set(key, category); });
  const itemsRef = (itemId: string) => doc(db, 'households', householdId, 'shopping-lists', listId, 'items', itemId);
  const toCategorize: Array<{ itemId: string; name: string; settled: Promise<SettledState> }> = [];

  const create = async (entry: AddEntry, aiAvailable: boolean): Promise<EntryOutcome> => {
    const { category, categorySource } = initialCategory({ name: entry.name, categories, selectedCategory, remembered, aiAvailable });
    if (categorySource === 'manual') remember(householdId, entry.name, category);
    const { itemId, data } = buildShoppingListItem({
      name: entry.name,
      quantity: entry.quantity,
      category,
      categorySource,
      addedByUid: uid,
      imageUrl,
      barcode,
      sourceUrl,
      size: entry.size,
      sizeUnit: entry.sizeUnit,
    });
    const ref = itemsRef(itemId);
    const tracked = await trackWrite(setDoc(ref, data), trackDeps('write', async () => {
      const cached = await getDocFromCache(ref);
      return cached.exists() && cached.get('nameKey') === data.nameKey;
    }));
    const settled = tracked.settled.then((result) => {
      if (result.state === 'failed' && tracked.state !== 'failed') onLateError?.(entry.name, result.error);
      return result.state;
    });
    if (categorySource === 'pending' && tracked.state !== 'failed') toCategorize.push({ itemId, name: entry.name, settled });
    const saveTarget = settled.then((state) => (state === 'saved' ? { itemId, merged: false } : null));
    return { entry, name: entry.name, merged: false, itemId, state: tracked.state, category, categorySource, error: tracked.error, settled, saveTarget };
  };

  const saveEntry = async (entry: AddEntry): Promise<EntryOutcome> => {
    const target = allowMerge && !offline ? mergeTargetFor(knownItems, entry) : undefined;
    if (!target) return create(entry, !offline);
    if (entry.mergeTargetId && findMergeTarget(knownItems, entry.name)?.id !== target.id) return mergeConfirmed(entry, target);
    // The item's version as the merge read it: Undo keeps the item if someone edits, restores or ticks it after (QA-9).
    let editStamp: string | null = null;
    const tracked = await trackWrite(mergeIntoNeededItem(itemsRef(target.id), entry.quantity, (data) => {
      editStamp = mergeStampOf(data);
    }), trackDeps('transaction'));
    if (tracked.state === 'saved' && tracked.value) {
      return {
        entry, name: target.name, merged: true, itemId: target.id, state: 'saved', category: target.category, editStamp,
        settled: Promise.resolve('saved'), saveTarget: Promise.resolve({ itemId: target.id, merged: true, editStamp }),
      };
    }
    if (tracked.state === 'saved') return create(entry, !offline); // bought or deleted meanwhile
    if (tracked.state === 'failed') {
      return { entry, name: entry.name, merged: false, state: 'failed', category: target.category, error: tracked.error, settled: Promise.resolve('failed') };
    }
    // No answer in time: show it pending; when it settles, a "not merged" answer
    // still creates the item (without asking the model again). Every late
    // failure, including a fallback create refused at once, reaches onLateError.
    let fallback: EntryOutcome | null = null;
    const settled = tracked.settled.then((result) => settleTimedOutMerge(
      result,
      async () => (fallback = await create(entry, false)),
      (error) => onLateError?.(entry.name, error),
    ));
    // The fallback create's own item when it was not merged after all.
    const saveTarget = settled.then((state) => {
      if (state !== 'saved') return null;
      const created = fallback as EntryOutcome | null;
      if (!created) return { itemId: target.id, merged: true, editStamp };
      return created.itemId ? { itemId: created.itemId, merged: false } : null;
    });
    return { entry, name: target.name, merged: true, state: tracked.state, category: target.category, settled, saveTarget };
  };

  /**
   * A confirmed "Increase quantity" (SH3-4), through the server so the alias is remembered with
   * the merge. Its Undo is quick add's own: the item's edit stamp as this page knew it (a change
   * since makes Undo keep the item, never take back someone else's edit).
   */
  const mergeConfirmed = async (entry: AddEntry, target: KnownItem): Promise<EntryOutcome> => {
    // One opId for this merge, kept until a definite answer: every resend uses it, and so does a
    // later add of the same entry to the same item while the outcome is unknown, so the server's
    // ledger answers it and a merge whose answer was lost is never applied twice.
    const key = unresolvedMergeKey(householdId, listId, target.id, entry);
    const opId = unresolvedMerges.opIdFor(key, () => crypto.randomUUID());
    const editStamp = mergeStampOf(target);
    const call = sendUntilAnswered((id) => mergeConfirmedOnServer({ opId: id, householdId, listId, targetId: target.id, entry }), opId, {
      // After a lost send only the ledger's kind of answer is definite; a refusal of the resend
      // says nothing about whether the lost send was applied.
      isDefinite: (answer) => answer.status !== 'failed',
      keepGoing: () => unresolvedMerges.holds(key, opId),
    }).then((answer) => {
      unresolvedMerges.settle(key, opId);
      return answer;
    });
    const failedWith = (answer: ConfirmedMergeOutcome) => new Error(answer.status === 'gone' ? 'This list was deleted.' : `Could not add it (${answer.status === 'failed' ? answer.code : 'failed'}).`);
    const merged = (): EntryOutcome => ({
      entry, name: target.name, merged: true, itemId: target.id, state: 'saved', category: target.category, editStamp,
      settled: Promise.resolve('saved'), saveTarget: Promise.resolve({ itemId: target.id, merged: true, editStamp }),
    });
    const answer = await answerWithin(call, CONFIRMED_MERGE_WAIT_MS).catch(() => null);
    if (answer === null) {
      // No answer in time, or none at all yet: "Checking…" while it is resent with the same opId,
      // until the server answers. Never a failure while unknown: a failure invites a retry. Only
      // when the sending stops without an answer (signed out, the household left, the resend
      // refused) is it told, as unknown ("It may have been saved"), and its opId stays held, so
      // adding it again is answered from the server's ledger.
      let fallback: EntryOutcome | null = null;
      const settled = call.then(async (late): Promise<SettledState> => {
        if (late.status === 'merged') return 'saved';
        if (late.status === 'target_changed') {
          fallback = await create(entry, false);
          if (fallback.state === 'failed') onLateError?.(entry.name, fallback.error);
          return fallback.settled;
        }
        onLateError?.(entry.name, failedWith(late));
        return 'failed';
      }, (caught: unknown): SettledState => {
        onLateError?.(entry.name, caught instanceof UnresolvedSendError ? caught : new UnresolvedSendError(opId, { cause: caught }));
        return 'failed';
      });
      const saveTarget = settled.then((state): SaveTarget | null => {
        if (state !== 'saved') return null;
        const created = fallback as EntryOutcome | null;
        if (!created) return { itemId: target.id, merged: true, editStamp };
        return created.itemId ? { itemId: created.itemId, merged: false } : null;
      });
      return { entry, name: target.name, merged: true, state: 'uncertain', category: target.category, settled, saveTarget };
    }
    if (answer.status === 'merged') return merged();
    // Bought or removed meanwhile: a new item, as a client merge that finds it gone.
    if (answer.status === 'target_changed') return create(entry, !offline);
    return { entry, name: entry.name, merged: false, state: 'failed', category: target.category, error: failedWith(answer), settled: Promise.resolve('failed') };
  };

  // Each entry is its own write, so one failure never hides which were saved.
  const settledEntries = await Promise.allSettled(entries.map((entry) => saveEntry(entry)));
  const outcomes = settledEntries.map((result, index): EntryOutcome => result.status === 'fulfilled' ? result.value : {
    entry: entries[index], name: entries[index].name, merged: false, state: 'failed', category: 'Other', error: result.reason, settled: Promise.resolve('failed'),
  });

  const batch = toCategorize.slice(0, MAX_CATEGORIZE_BATCH);
  const categorization = batch.length === 0
    ? Promise.resolve<CategorizationReport>({ requested: 0, applied: [], unavailable: [], unconfirmed: [] })
    : categorizeLater({ householdId, listId, categories, batch, active });
  return { outcomes, categorization };
}

/**
 * The batched AI categorisation for items another save path created as `pending` (the
 * server's scanner add with `categorize: 'later'`, audit 3 EH-23): the same call, rules and
 * late-answer checks as step 4 above, for items the server already saved.
 */
export function categorizeSavedItems(input: {
  householdId: string;
  listId: string;
  categories: readonly string[];
  items: ReadonlyArray<{ itemId: string; name: string }>;
  active: () => ActiveTarget;
}): Promise<CategorizationReport> {
  const batch = input.items.slice(0, MAX_CATEGORIZE_BATCH).map((item) => ({ ...item, settled: Promise.resolve<SettledState>('saved') }));
  if (batch.length === 0) return Promise.resolve({ requested: 0, applied: [], unavailable: [], unconfirmed: [] });
  return categorizeLater({ householdId: input.householdId, listId: input.listId, categories: input.categories, batch, active: input.active });
}

async function categorizeLater({
  householdId,
  listId,
  categories,
  batch,
  active,
}: {
  householdId: string;
  listId: string;
  categories: readonly string[];
  batch: Array<{ itemId: string; name: string; settled: Promise<SettledState> }>;
  active: () => ActiveTarget;
}): Promise<CategorizationReport> {
  const names = batch.map((item) => item.name);
  // A late answer acts only for the account that asked: another account signing in on this
  // device meanwhile (same household or not) gets no write and no remembered category.
  const startedBy = auth.currentUser?.uid ?? null;
  const stillActive = () => lateResultTarget(active(), startedBy, auth.currentUser?.uid ?? null);
  const run = aiQueue.then(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => unwrapAiActionResult(await categorizeGroceryItems(
          { itemNames: names, categories: [...categories] },
          await getAiActionContext(householdId),
        )))(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('categorization-timeout'), { code: 'timeout' })), AI_CLIENT_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
  aiQueue = run.catch(() => undefined);

  let answer: { categories: string[] };
  try {
    answer = await run;
  } catch (error) {
    const states = await Promise.all(batch.map(({ settled }) => peekSettled(settled)));
    return {
      requested: names.length,
      applied: [],
      unavailable: names.filter((_, index) => states[index] === 'saved'),
      unconfirmed: names.filter((_, index) => states[index] === 'pending'),
      reason: aiReason(error),
    };
  }

  const listRef = doc(db, 'households', householdId, 'shopping-lists', listId);
  const applied: string[] = [];
  await Promise.all(batch.map(async ({ itemId, name, settled }, index) => {
    const aiCategory = answer.categories[index];
    if (!aiCategory) return;
    // The item must have reached the server before a transaction can read it.
    if (await settled !== 'saved') return;
    const itemRef = doc(listRef, 'items', itemId);
    const changed = await runTransaction(db, async (transaction) => {
      const [listSnapshot, itemSnapshot] = await Promise.all([transaction.get(listRef), transaction.get(itemRef)]);
      const item = itemSnapshot.exists() ? itemSnapshot.data() as ShoppingListItem : undefined;
      if (!shouldApplyLateCategory({
        item,
        listExists: listSnapshot.exists(),
        expectedNameKey: itemNameKey(name),
        aiCategory,
        categories,
        target: { householdId, listId },
        active: stillActive(),
      })) return false;
      const category = categories.find((candidate) => candidate.toLowerCase() === aiCategory.toLowerCase()) ?? aiCategory;
      transaction.update(itemRef, { category, categorySource: 'ai' });
      return category !== item?.category;
    }).catch(() => false);
    const target = stillActive();
    if (aiCategory.toLowerCase() !== 'other' && target?.householdId === householdId && target.listId === listId) {
      remember(householdId, name, aiCategory);
    }
    if (changed) applied.push(name);
  }));
  return { requested: names.length, applied, unavailable: [], unconfirmed: [] };
}
