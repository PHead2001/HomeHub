import 'server-only';

import { isLedgerEntry, undoPlan, type OperationContext, type OperationHooks, type OperationUndoContext, type TxAuthorityCheck } from '@/lib/server/operation-context';
import { OperationError } from '@/lib/server/operation-errors';
import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import { slugify } from '@/lib/utils';
import { safeTimeZone } from '../../../functions/src/shared/calendar';
import { usualId } from '@/lib/shopping/usual-id';
import { clampPantryName, pantryBatchFields, planLegacyUpgrade, readPantryBatch } from '@/lib/shopping/pantry-batches';
import { storedPackageText } from '@/lib/shopping/scan';
import { itemNameKey } from '@/lib/shopping/items';
import {
  MAX_TRIP_DOCUMENT_BYTES,
  MAX_TRIP_WRITES,
  SCAN_CREDITS,
  chunked,
  decideTripItems,
  firestoreDocumentBytes,
  isDocId,
  isTripId,
  largestFittingCount,
  parseTripInput,
  planPantryReversal,
  planTripPantry,
  purchasesCreditedBy,
  scanCreditOf,
  tripPlanWrites,
  tripTargetStillValid,
  tripUndoOpen,
  usualAfterTrip,
  usualWithoutTrip,
  type PantryEffect,
  type SkipReason,
  type TripInput,
  type TripMode,
  type TripPantryPlan,
  type UsualFields,
} from '@/lib/shopping/trip-plan';

/** Why the server refused a trip or its Undo (the action maps each to a message). */
export type TripRefusalCode = 'list_missing' | 'too_large' | 'not_found' | 'not_latest' | 'expired';

export class TripRefused extends Error {
  constructor(readonly code: TripRefusalCode) {
    super(code);
    this.name = 'TripRefused';
  }
}

export type TripSummary = {
  tripId: string;
  listId: string;
  mode: TripMode;
  /** True when a trip document was written (now or by an earlier attempt with the same id). */
  applied: boolean;
  /** True when an earlier attempt with this id had already applied it (a retry or an interrupted response). */
  alreadyApplied: boolean;
  /** Shopping items whose purchase was credited to the pantry. */
  credited: number;
  /** Shopping item ids deleted from the list. */
  cleared: string[];
  /** Items left exactly as they were, with why. */
  skipped: Array<{ itemId: string; name: string; reason: SkipReason }>;
  /** Items left exactly as they were because the trip was full (writes or size), for another trip. */
  deferred: Array<{ itemId: string; name: string }>;
};

export type TripUndoSummary = {
  tripId: string;
  alreadyUndone: boolean;
  /** Cleared items put back on the list (only those still absent). */
  restored: number;
  /** Pantry documents whose credit was taken back (`clamped` ones had already been partly used). */
  reversed: number;
  clamped: number;
  /** Names of pantry batches left alone because someone changed or removed them since. */
  kept: string[];
};

type TripItemRecord = {
  itemId: string;
  name: string;
  quantity: number;
  category: string;
  /** The purchase this record is (the item's `purchaseOpId` when the trip applied it). */
  purchaseOpId: string | null;
  location: string | null;
  expiryDate: string | null;
  credited: boolean;
  /** Put in the pantry in full by scans (SH3-7): stamped by a "Put away" like a credited item, nothing added. */
  byScan?: boolean;
  cleared: boolean;
  /** The cleared item as it was, to put back if Undo finds it absent. */
  data: Record<string, unknown> | null;
};

const householdRef = (db: Firestore, householdId: string) => db.collection('households').doc(householdId);

const summaryOf = (tripId: string, data: Record<string, unknown>, alreadyApplied: boolean): TripSummary => {
  const items = (Array.isArray(data.items) ? data.items : []) as TripItemRecord[];
  return {
    tripId,
    listId: String(data.listId ?? ''),
    mode: data.mode === 'putAway' ? 'putAway' : 'putAwayAndClear',
    applied: true,
    alreadyApplied,
    credited: items.filter((item) => item.credited).length,
    cleared: items.filter((item) => item.cleared).map((item) => item.itemId),
    skipped: (Array.isArray(data.skipped) ? data.skipped : []) as TripSummary['skipped'],
    deferred: (Array.isArray(data.deferred) ? data.deferred : []) as TripSummary['deferred'],
  };
};

const usualWrite = (fields: UsualFields) => ({
  name: fields.name,
  nameKey: fields.nameKey,
  category: fields.category,
  count: fields.count,
  recent: fields.recent,
  lastBoughtAt: fields.lastBoughtAtMs === null ? null : Timestamp.fromMillis(fields.lastBoughtAtMs),
  cadenceDays: fields.cadenceDays,
  updatedAt: FieldValue.serverTimestamp(),
});

/**
 * Applies one trip (S5: SH-2b/c, SH-32a) in a single Admin SDK transaction,
 * idempotent by `input.tripId`:
 *
 * 1. Reads `trips/{tripId}` first: if it exists, an earlier attempt applied this
 *    trip (a retry, or a response lost on the way back), so nothing is done
 *    twice and its summary is returned.
 * 2. Reads the list, every chosen item and the earlier trips (not undone) that
 *    credited any of those purchases (`creditedPurchaseOpIds`), and keeps only
 *    the items that are still exactly the purchase the member confirmed
 *    (`decideTripItems`); items gone, un-ticked, renamed, re-counted or bought
 *    again stay as they are. A purchase already in the pantry (its credit
 *    stamp, or an earlier trip that credited its purchase id, which survives a
 *    delete and its Undo) is cleared but never credited or counted again. What
 *    scans already put in the pantry for a purchase (its unused scan credit,
 *    `scan-credits/{purchaseOpId}`, SH3-7) is subtracted: the trip credits only
 *    the rest, and marks the credit as used by it (`consumedScanCredits`; Undo
 *    hands it back).
 * 3. Re-reads each planned pantry merge target (planned from a read made just
 *    before the transaction) and the usuals.
 * 4. Takes the longest run of those items, in the order sent, whose writes fit
 *    `MAX_TRIP_WRITES` and whose trip document fits `MAX_TRIP_DOCUMENT_BYTES`
 *    (Firestore's storage size in UTF-8 bytes, `firestoreDocumentBytes`); the
 *    others are left exactly as they are and reported as `deferred`, for
 *    another trip.
 * 5. Writes: the pantry credit (Pantry v2 batches, split at 10,000 packages per
 *    batch), then for `putAwayAndClear` deletes exactly the applied items, for
 *    `putAway` stamps the credited ones with `pantryCreditedAt`/`creditTripId`
 *    (server-only fields), updates the usuals (Grocery lists only), and creates
 *    one trip document with item snapshots, the purchase ids it credited and the
 *    pantry effects for Undo.
 *
 * Concurrent shoppers serialize on the items: the second transaction finds them
 * deleted or credited and applies nothing (no trip document is written when
 * nothing applies, so history has no empty duplicates).
 */
export async function applyTrip(
  db: Firestore,
  { householdId, uid, input, nowMs, authorize, hooks, afterPrecheck, device }: {
    householdId: string; uid: string; input: TripInput; nowMs: number; authorize?: TxAuthorityCheck;
    /** A ledger's hooks (a wall tablet's put-away, keyed by the trip id): precheck before any read, finalize last. */
    hooks?: OperationHooks;
    /** Runs right after the precheck (the actor's permissions as just re-read); throws to refuse. */
    afterPrecheck?: () => void;
    /** The tablet's attribution (read after the precheck), stored on the trip document. */
    device?: () => Record<string, unknown> | null | undefined;
  },
): Promise<TripSummary> {
  const house = householdRef(db, householdId);
  const listRef = house.collection('shopping-lists').doc(input.listId);
  const trips = house.collection('trips');
  const tripRef = trips.doc(input.tripId);
  const pantry = house.collection('pantry-inventory');
  const itemRef = (id: string) => listRef.collection('items').doc(id);
  // Merge candidates; each target is re-read and re-checked inside the transaction.
  const existing = (await pantry.get()).docs.map((snapshot) => ({ id: snapshot.id, data: snapshot.data() }));
  const stamp = () => ({ updatedByUid: uid, updatedAt: FieldValue.serverTimestamp() });
  const purchaseIds = [...new Set(input.items.flatMap((choice) => (choice.seen.purchaseOpId ? [choice.seen.purchaseOpId] : [])))];

  return db.runTransaction(async (transaction) => {
    await authorize?.(transaction);
    // A tablet's ledger first: a replay of the same trip id answers as before and writes nothing.
    const { replay } = (await hooks?.precheck(transaction)) ?? {};
    if (replay) {
      if (replay.targetPath !== tripRef.path) throw new OperationError('conflict');
      return replay.summary.result as TripSummary;
    }
    afterPrecheck?.();
    const attribution = device?.() ?? null;
    const done = (summary: TripSummary, noop: boolean) => {
      hooks?.finalize(transaction, { targetPath: tripRef.path, summary: noop ? { result: summary, noop: true } : { result: summary } });
      return summary;
    };
    // --- Reads (all before any write; recomputed on every retry) ---
    const trip = await transaction.get(tripRef);
    if (trip.exists) return done(summaryOf(input.tripId, trip.data() ?? {}, true), true);
    // Expiry days are household days (D-6): a legacy ISO expiry is read in the household's zone.
    const timeZone = safeTimeZone((await transaction.get(house)).get('timeZone'));
    const list = await transaction.get(listRef);
    if (!list.exists) throw new TripRefused('list_missing');
    const listData = list.data() ?? {};
    const itemSnapshots = await transaction.getAll(...input.items.map((choice) => itemRef(choice.itemId)));
    const read = new Map(itemSnapshots.map((snapshot, index) => [input.items[index].itemId, snapshot.exists ? snapshot.data() : undefined]));
    const earlier: Array<Record<string, unknown>> = [];
    for (const group of chunked(purchaseIds)) {
      const found = await transaction.get(trips.where('creditedPurchaseOpIds', 'array-contains-any', group));
      earlier.push(...found.docs.map((snapshot) => snapshot.data()));
    }
    // What scans already put in the pantry for these purchases (SH3-7): the trip credits only the rest.
    const creditRefs = purchaseIds.filter((id) => isDocId(id)).map((id) => house.collection(SCAN_CREDITS).doc(id));
    const creditSnapshots = creditRefs.length > 0 ? await transaction.getAll(...creditRefs) : [];
    const scanCredits = new Map(creditSnapshots.flatMap((snapshot) => {
      const quantity = scanCreditOf(snapshot.exists ? snapshot.data() : undefined);
      return quantity > 0 ? [[snapshot.id, quantity] as const] : [];
    }));
    const decision = decideTripItems(input.items, read, purchasesCreditedBy(earlier, purchaseIds), scanCredits);
    // "Put away" keeps the items on the list: only the ones it credits are part of it.
    const eligible = input.mode === 'putAwayAndClear' ? decision.apply : decision.apply.filter((entry) => entry.credit || entry.byScan);
    const nothing: TripSummary = {
      tripId: input.tripId, listId: input.listId, mode: input.mode, applied: false, alreadyApplied: false, credited: 0, cleared: [], skipped: decision.skipped, deferred: [],
    };
    if (eligible.length === 0) return done(nothing, true);
    type Entry = (typeof eligible)[number];

    const creditsOf = (entries: readonly Entry[]) => entries.filter((entry) => entry.credit).map((entry) => ({
      name: String(entry.data.name),
      quantity: entry.quantity,
      location: entry.choice.location!,
      expiryDate: entry.choice.expiryDate,
      // A package the scan card kept as written (SH3-22) goes to the pantry with the purchase.
      ...(entry.data.packageUnresolved === true && storedPackageText(entry.data.packageText) ? { packageText: storedPackageText(entry.data.packageText) } : {}),
    }));
    // Every target any run of the items can plan (a plan's target depends only on its merge key).
    const allPlans = planTripPantry(creditsOf(eligible), existing, timeZone);
    const targetIds = [...new Set(allPlans.flatMap((plan) => (plan.targetId ? [plan.targetId] : [])))];
    const targets = targetIds.length > 0 ? await transaction.getAll(...targetIds.map((id) => pantry.doc(id))) : [];
    const targetById = new Map(targets.map((snapshot) => [snapshot.id, snapshot]));

    // Usuals (Grocery lists): one per name bought; a purchase an earlier trip already counted is not counted again.
    const usualOf = (entry: Entry) => (listData.type === 'Grocery' && !entry.alreadyCredited ? usualId(String(entry.data.name)) : null);
    const allUsualIds = [...new Set(eligible.flatMap((entry) => {
      const id = usualOf(entry);
      return id ? [id] : [];
    }))];
    const usualSnapshots = allUsualIds.length > 0 ? await transaction.getAll(...allUsualIds.map((id) => house.collection('shopping-usuals').doc(id))) : [];
    const usualById = new Map(usualSnapshots.map((snapshot) => [snapshot.id, snapshot]));

    // --- Plan every write of a run of the items from those reads ---
    const clear = input.mode === 'putAwayAndClear';
    const build = (entries: readonly Entry[]) => {
      const writes: Array<() => void> = [];
      const effects: PantryEffect[] = [];
      // BL-16: a new batch keeps the barcode its scanned shopping item carried, so the
      // pantry finds its photo (and a scan finds its stock) by barcode, not by name.
      const barcodeKey = (name: string, location: string) => `${itemNameKey(clampPantryName(name))}|${location}`;
      const barcodes = new Map<string, string>();
      for (const entry of entries) {
        const code = entry.data.barcode;
        if (!entry.credit || typeof code !== 'string' || !code || code.length > 128) continue;
        const key = barcodeKey(String(entry.data.name), entry.choice.location!);
        if (!barcodes.has(key)) barcodes.set(key, code);
      }
      // The merge key a recorded effect is checked against at Undo (with an unresolved package's text).
      const keyOf = (plan: TripPantryPlan) => ({ name: plan.name, location: plan.location, expiryDate: plan.expiryDate, ...(plan.packageText ? { packageText: plan.packageText } : {}) });
      const createBatch = (plan: TripPantryPlan, packages: number) => {
        const ref = pantry.doc(slugify(plan.name));
        effects.push({ pantryId: ref.id, kind: 'create', packages, ...keyOf(plan) });
        const barcode = barcodes.get(barcodeKey(plan.name, plan.location)) ?? null;
        writes.push(() => transaction.set(ref, {
          ...pantryBatchFields({ name: plan.name, location: plan.location, unit: 'items', packages, packageSize: null, expiryDate: plan.expiryDate, barcode, packageText: plan.packageText ?? null }),
          addedByUid: uid,
          ...stamp(),
        }));
      };
      for (const plan of planTripPantry(creditsOf(entries), existing, timeZone)) {
        const snapshot = plan.targetId ? targetById.get(plan.targetId) : undefined;
        const data = snapshot?.exists ? snapshot.data() : undefined;
        const valid = Boolean(snapshot && tripTargetStillValid(data, plan, timeZone));
        const batch = valid ? readPantryBatch(snapshot!.id, data, timeZone) : null;
        const { toTarget, newBatches } = tripPlanWrites(plan, batch);
        if (batch && toTarget > 0) {
          const ref = snapshot!.ref;
          effects.push({ pantryId: ref.id, kind: batch.legacy ? 'upgrade' : 'increment', packages: toTarget, ...keyOf(plan) });
          writes.push(() => transaction.update(ref, batch.legacy
            ? { ...planLegacyUpgrade(batch, toTarget).fields, ...stamp() }
            : { packages: FieldValue.increment(toTarget), quantity: FieldValue.increment(toTarget), ...stamp() }));
        }
        for (const packages of newBatches) createBatch(plan, packages);
      }

      const records: TripItemRecord[] = entries.map(({ choice, data, credit, byScan }) => ({
        itemId: choice.itemId,
        name: String(data.name),
        quantity: Number(data.quantity),
        category: typeof data.category === 'string' ? data.category : 'Other',
        purchaseOpId: choice.seen.purchaseOpId,
        location: credit ? choice.location : null,
        expiryDate: credit ? choice.expiryDate : null,
        credited: credit,
        ...(byScan ? { byScan: true } : {}),
        cleared: clear,
        data: clear ? data : null,
      }));
      for (const record of records) {
        if (record.cleared) writes.push(() => transaction.delete(itemRef(record.itemId)));
        else if (record.credited || record.byScan) {
          writes.push(() => transaction.update(itemRef(record.itemId), {
            pantryCreditedAt: FieldValue.serverTimestamp(),
            creditTripId: input.tripId,
          }));
        }
      }
      const usuals = new Map<string, { name: string; category: string }>();
      for (const entry of entries) {
        const id = usualOf(entry);
        if (id && !usuals.has(id)) {
          usuals.set(id, {
            name: String(entry.data.name),
            category: typeof entry.data.category === 'string' && entry.data.category ? entry.data.category : 'Other',
          });
        }
      }
      for (const [id, bought] of usuals) {
        const snapshot = usualById.get(id)!;
        const fields = usualAfterTrip(snapshot.exists ? snapshot.data() : undefined, { ...bought, tripId: input.tripId, atMs: nowMs });
        writes.push(() => transaction.set(snapshot.ref, usualWrite(fields), { merge: true }));
      }
      const creditedPurchaseOpIds = [...new Set(records.flatMap((record) => ((record.credited || record.byScan) && record.purchaseOpId ? [record.purchaseOpId] : [])))];
      // The scan credits this trip took into account are used up (its Undo hands them back).
      const consumedScanCredits = [...new Set(entries.flatMap((entry) => (entry.scanned > 0 && entry.choice.seen.purchaseOpId ? [entry.choice.seen.purchaseOpId] : [])))];
      for (const purchaseOpId of consumedScanCredits) {
        writes.push(() => transaction.update(house.collection(SCAN_CREDITS).doc(purchaseOpId), { consumedByTripId: input.tripId }));
      }
      return { writes, effects, records, usualIds: [...usuals.keys()], creditedPurchaseOpIds, consumedScanCredits };
    };
    // The trip document for the first `count` items (the rest are deferred).
    const tripOf = (count: number) => {
      const plan = build(eligible.slice(0, count));
      const deferred = eligible.slice(count).map(({ choice, data }) => ({ itemId: choice.itemId, name: String(data.name) }));
      const document = {
        listId: input.listId,
        listName: typeof listData.name === 'string' ? listData.name : '',
        listType: typeof listData.type === 'string' ? listData.type : null,
        mode: input.mode,
        appliedAt: FieldValue.serverTimestamp(),
        appliedByUid: uid,
        items: plan.records,
        creditedPurchaseOpIds: plan.creditedPurchaseOpIds,
        consumedScanCredits: plan.consumedScanCredits,
        pantryEffects: plan.effects,
        skipped: decision.skipped,
        deferred,
        usualIds: plan.usualIds,
        ...(attribution ? { deviceAttribution: attribution } : {}),
        undoneAt: null,
        undoneByUid: null,
      };
      return { plan, document };
    };
    // Monotone in `count`: each item adds writes, and its record is larger than its deferred entry.
    const fits = (count: number) => {
      const { plan, document } = tripOf(count);
      return plan.writes.length + 1 <= MAX_TRIP_WRITES && firestoreDocumentBytes(tripRef.path, document) <= MAX_TRIP_DOCUMENT_BYTES;
    };
    const count = largestFittingCount(eligible.length, fits);
    // Thrown before any write is applied: the transaction commits nothing.
    if (count === 0) throw new TripRefused('too_large');
    const { plan: { writes, records }, document } = tripOf(count);
    const { deferred } = document;

    // --- Writes ---
    for (const write of writes) write();
    transaction.create(tripRef, document);
    return done(summaryOf(input.tripId, { listId: input.listId, mode: input.mode, items: records, skipped: decision.skipped, deferred }, false), false);
  });
}

const readEffects = (value: unknown): PantryEffect[] => (Array.isArray(value) ? value : [])
  .filter((effect): effect is PantryEffect => Boolean(effect) && typeof effect.pantryId === 'string' && typeof effect.packages === 'number');

const sameTime = (a: unknown, b: unknown) => a instanceof Timestamp && b instanceof Timestamp && a.isEqual(b);

/**
 * Undoes a trip (SH-2d, SH-17c) in one Admin SDK transaction: only the
 * household's latest trip, only within `TRIP_UNDO_WINDOW_MS` of when it was
 * applied (server clock), and only once (`undoneAt`; a repeat reports
 * `alreadyUndone`). It never writes back a stale copy:
 *
 * - each pantry effect is reversed on the batch as just read: what the trip
 *   added is subtracted, never below zero; a batch someone renamed, moved or
 *   re-dated since (a newer edit) or removed is left alone and named in `kept`;
 *   a batch the trip created that nobody touched since is deleted when empty;
 * - a cleared item is put back as it was only if it is absent (and its list
 *   still exists), so an item someone re-added or restored is not overwritten;
 * - a credit stamp is removed only while the item still carries this trip's
 *   `creditTripId`;
 * - the usuals drop this trip.
 */
export async function undoTripOnServer(
  db: Firestore,
  { householdId, uid, tripId, nowMs, authorize }: { householdId: string; uid: string; tripId: string; nowMs: number; authorize?: TxAuthorityCheck },
): Promise<TripUndoSummary> {
  return db.runTransaction(async (transaction) => {
    await authorize?.(transaction);
    return undoTripIn(db, transaction, { householdId, uid, tripId, nowMs });
  });
}

/** The body of a trip's Undo, inside the caller's transaction (all reads, then the writes). */
async function undoTripIn(
  db: Firestore,
  transaction: FirebaseFirestore.Transaction,
  { householdId, uid, tripId, nowMs }: { householdId: string; uid: string; tripId: string; nowMs: number },
): Promise<TripUndoSummary> {
  const house = householdRef(db, householdId);
  const trips = house.collection('trips');
  const tripRef = trips.doc(tripId);
  const pantry = house.collection('pantry-inventory');

  const trip = await transaction.get(tripRef);
  if (!trip.exists) throw new TripRefused('not_found');
  const data = trip.data() ?? {};
  if (data.undoneAt) return { tripId, alreadyUndone: true, restored: 0, reversed: 0, clamped: 0, kept: [] };
  const latest = await transaction.get(trips.orderBy('appliedAt', 'desc').limit(1));
  if (latest.docs[0]?.id !== tripId) throw new TripRefused('not_latest');
  const appliedAt = data.appliedAt instanceof Timestamp ? data.appliedAt : null;
  if (!tripUndoOpen(appliedAt?.toMillis() ?? null, nowMs)) throw new TripRefused('expired');
  const timeZone = safeTimeZone((await transaction.get(house)).get('timeZone'));

  const listRef = house.collection('shopping-lists').doc(String(data.listId));
  const items = (Array.isArray(data.items) ? data.items : []) as TripItemRecord[];
  const effects = readEffects(data.pantryEffects);
  const usualIds = (Array.isArray(data.usualIds) ? data.usualIds : []).filter((id): id is string => typeof id === 'string');
  const list = await transaction.get(listRef);
  const pantrySnapshots = effects.length > 0 ? await transaction.getAll(...effects.map((effect) => pantry.doc(effect.pantryId))) : [];
  const itemSnapshots: DocumentSnapshot[] = items.length > 0
    ? await transaction.getAll(...items.map((item) => listRef.collection('items').doc(item.itemId)))
    : [];
  const usualSnapshots = usualIds.length > 0 ? await transaction.getAll(...usualIds.map((id) => house.collection('shopping-usuals').doc(id))) : [];
  const consumed = (Array.isArray(data.consumedScanCredits) ? data.consumedScanCredits : []).filter((id): id is string => isDocId(id));
  const creditSnapshots = consumed.length > 0 ? await transaction.getAll(...consumed.map((id) => house.collection(SCAN_CREDITS).doc(id))) : [];

  const summary: TripUndoSummary = { tripId, alreadyUndone: false, restored: 0, reversed: 0, clamped: 0, kept: [] };
  const stamp = { updatedByUid: uid, updatedAt: FieldValue.serverTimestamp() };
  effects.forEach((effect, index) => {
    const snapshot = pantrySnapshots[index];
    const current = snapshot.exists ? snapshot.data() : undefined;
    const untouched = Boolean(current) && sameTime(current!.updatedAt, appliedAt) && current!.updatedByUid === data.appliedByUid;
    const reversal = planPantryReversal(effect, current, untouched, timeZone);
    if (reversal.kind === 'skip') {
      summary.kept.push(effect.name);
      return;
    }
    summary.reversed += 1;
    if (reversal.kind === 'delete') {
      transaction.delete(snapshot.ref);
      return;
    }
    if (reversal.clamped) summary.clamped += 1;
    const batch = readPantryBatch(snapshot.id, current, timeZone);
    transaction.update(snapshot.ref, {
      packages: reversal.packages,
      quantity: reversal.packages,
      schemaVersion: 2,
      ...(current?.nameKey === undefined ? { nameKey: batch.nameKey } : {}),
      ...stamp,
    });
  });
  items.forEach((item, index) => {
    const snapshot = itemSnapshots[index];
    if (item.cleared) {
      if (!snapshot.exists && list.exists && item.data) {
        transaction.set(snapshot.ref, item.data);
        summary.restored += 1;
      }
    } else if ((item.credited || item.byScan) && snapshot.exists && snapshot.get('creditTripId') === tripId) {
      transaction.update(snapshot.ref, { pantryCreditedAt: FieldValue.delete(), creditTripId: FieldValue.delete() });
    }
  });
  // The scan credits this trip used count again (only while still marked as its own).
  for (const snapshot of creditSnapshots) {
    if (snapshot.exists && snapshot.get('consumedByTripId') === tripId) transaction.update(snapshot.ref, { consumedByTripId: null });
  }
  usualSnapshots.forEach((snapshot) => {
    const reversal = usualWithoutTrip(snapshot.exists ? snapshot.data() : undefined, tripId);
    if (reversal.action === 'delete') transaction.delete(snapshot.ref);
    else if (reversal.action === 'set') transaction.set(snapshot.ref, usualWrite(reversal.fields), { merge: true });
  });
  transaction.update(tripRef, {
    undoneAt: FieldValue.serverTimestamp(),
    undoneByUid: uid,
    undo: { restored: summary.restored, reversed: summary.reversed, clamped: summary.clamped, kept: summary.kept },
  });
  return summary;
}


/* -------------------------------------------------------------------------- */
/* Put away from a wall tablet (SH3-7): the same trip, recorded by opId        */
/* -------------------------------------------------------------------------- */

/** A put-away the operation could not apply (nothing written): the list is gone, or the trip is too large. */
export type PutAwayOutcome = { status: 'applied'; trip: TripSummary } | { status: 'refused'; code: 'list_missing' | 'too_large' };

/**
 * A trip put away as an actor (`shopping.putAway` on a wall tablet, SH3-7): `applyTrip`, the
 * phone's own transaction, with the context's ledger hooks and the opId as the trip id, so a
 * resend never applies it twice and the Undo is by opId. "Put away & clear" deletes the items,
 * so it needs the permission a phone's clear needs (shopping.delete), checked on the actor as
 * re-read in the transaction (`mayClear`); without it only "Put away" is allowed (`forbidden`).
 */
export async function putAwayTripAs(
  db: Firestore,
  householdId: string,
  input: { listId: unknown; mode: unknown; items: unknown },
  ctx: OperationContext,
  mayClear: () => boolean,
): Promise<PutAwayOutcome> {
  const trip = parseTripInput({ tripId: ctx.opId, listId: input?.listId, mode: input?.mode, items: input?.items });
  if (!trip) throw new OperationError('invalid');
  try {
    const summary = await applyTrip(db, {
      householdId, uid: ctx.actor.uid, input: trip, nowMs: ctx.now.getTime(), authorize: ctx.authorize, hooks: ctx.hooks,
      afterPrecheck: () => {
        if (trip.mode === 'putAwayAndClear' && !mayClear()) throw new OperationError('forbidden');
      },
      device: () => ctx.actor.device ?? null,
    });
    return { status: 'applied', trip: summary };
  } catch (error) {
    if (error instanceof TripRefused && (error.code === 'list_missing' || error.code === 'too_large')) return { status: 'refused', code: error.code };
    throw error;
  }
}

export type PutAwayUndoResult =
  | { status: 'undone'; restored: number; reversed: number; clamped: number; kept: string[] }
  /** Undone before (here or on a phone), or the put-away changed nothing. */
  | { status: 'already' }
  | { status: 'not_applied' };

/**
 * The Undo of a tablet's put-away (`shopping.putAway.undo`): the trip's own Undo
 * (`undoTripOnServer`'s rules: only the household's latest trip, each effect reversed only on
 * what nobody changed since, a cleared item put back only while absent), by the original's
 * opId, the original person, inside the tablet's window. A later trip is `changed_since`.
 */
export async function undoPutAwayAs(db: Firestore, householdId: string, ctx: OperationUndoContext): Promise<PutAwayUndoResult> {
  return db.runTransaction(async (tx): Promise<PutAwayUndoResult> => {
    const planned = await undoPlan(tx, ctx);
    if (!isLedgerEntry(planned)) return planned;
    const prefix = `households/${householdId}/trips/`;
    const tripId = planned.targetPath?.startsWith(prefix) ? planned.targetPath.slice(prefix.length) : '';
    if (!isTripId(tripId)) throw new OperationError('not_undoable');
    let summary: TripUndoSummary;
    try {
      summary = await undoTripIn(db, tx, { householdId, uid: ctx.actor.uid, tripId, nowMs: ctx.now.getTime() });
    } catch (error) {
      if (error instanceof TripRefused) throw new OperationError(error.code === 'expired' ? 'undo_expired' : 'changed_since');
      throw error;
    }
    if (summary.alreadyUndone) return { status: 'already' };
    const result: PutAwayUndoResult = { status: 'undone', restored: summary.restored, reversed: summary.reversed, clamped: summary.clamped, kept: summary.kept };
    ctx.hooks!.finalize(tx, { targetPath: planned.targetPath!, summary: { result }, undo: 'reversed' });
    return result;
  });
}
