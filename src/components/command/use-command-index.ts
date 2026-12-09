'use client';

/**
 * What the command palette can search, loaded once each time the palette opens
 * (read-only, only sections the member can view). Also supplies the members,
 * pets, lists, rooms, vehicles and assets the quick-add parser resolves names
 * against.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DATA_CHANGED_EVENT } from '@/lib/data-changed';
import { HOUSEHOLD_FORGOTTEN_EVENT } from '@/lib/auth/household-scope';
import { indexCacheKey } from '@/lib/dashboard/command-search';
import { collection, query, where, type DocumentData, type QuerySnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { householdCollectionQuery } from '@/lib/household/listed-members';
import { getDocsOfflineAware } from '@/lib/firestore-offline';
import { readListDestination } from '@/lib/shopping/destination-reads';
import { useAuth } from '@/hooks/use-auth';
import type { QuickAddAsset, QuickAddList, QuickAddMember, QuickAddPet, QuickAddRoom, QuickAddVehicle } from '@/lib/dashboard/quick-add';
import { allReadable, INDEX_SECTIONS, sectionUnreadable, type IndexSection } from '@/lib/dashboard/quick-add-preview';
import { choresRoomHref, PANTRY_HREF, shoppingListHref } from '@/lib/dashboard/links';
import { feedingPlan } from '@/lib/pets/care';
import type { PetProfile } from '@/lib/pets/types';
import { publicDisplayName } from '@/lib/member-directory';
import { pantryCandidates, shoppingCandidates, type ProductCandidate } from '@/lib/products/matching';
import { aliasesFromDocs, type StoredAlias } from '@/lib/products/aliases';
import { readPantryBatch } from '@/lib/shopping/pantry-batches';
import { forgottenAliases, useForgottenAliasesVersion } from '@/lib/shopping/product-aliases';
import type { ChoreSource } from '@/lib/dashboard/command-reading';
import type { PantryBatch } from '@/lib/shopping/pantry-batches';
import type { EverydayCourse, EverydaySchedule } from '@/lib/dashboard/everyday';
import { readCourse, type CourseView } from '@/lib/pets/medication-course';
import { isActionableAssetSchedule, isActionableVehicleSchedule, scheduleKeyFor, type ScheduleCompletionTarget } from '@/lib/maintenance/schedules';
import type { HomeAsset, HomeAssetSchedule, Vehicle, VehicleServiceSchedule } from '@/lib/types';

export type IndexEntry = {
  id: string;
  label: string;
  detail?: string;
  /** More words that find it (vehicle make and model, the chore's assignee and room): QA-11. */
  keywords?: string;
  href: string;
  /** The row to outline once the page opens (`data-row-id`, QA-12). */
  hitId?: string;
  group: 'Chores' | 'Rooms' | 'Shopping' | 'Pantry' | 'Pets' | 'Maintenance';
};

export type CommandIndex = {
  entries: IndexEntry[];
  members: QuickAddMember[];
  pets: QuickAddPet[];
  lists: QuickAddList[];
  /**
   * Where a shopping add goes when no list is named (SH3-15, QA3-3): the shared
   * destination resolver's answer (`readListDestination`: the household default,
   * else the Grocery list used most recently by anyone; with no Grocery list, the
   * list of any kind used most recently), or null to let the parser fall back.
   */
  shoppingDestinationId: string | null;
  rooms: QuickAddRoom[];
  /** Active vehicles (retired and sold ones are left out, as in Maintenance's reminders). */
  vehicles: QuickAddVehicle[];
  /** Home assets that are not retired. */
  assets: QuickAddAsset[];
  /**
   * The open chores, rooms, chore templates and members as read, so a question ("what's
   * due today?") is answered with the dashboard's own chore facts (QA3-1). Null without
   * `chores.view`, or when one of those reads failed or came back empty from the offline
   * cache (then the answer says the chores could not be read).
   */
  choreSource: ChoreSource | null;
  /**
   * Lists whose needed items could not be read (the read failed, or the offline cache
   * came back empty and cannot prove there are none). Their items are unknown, never
   * "nothing needed", so a shopping question about one says so (QA3-1).
   */
  unreadItemLists: string[];
  /**
   * Sections the member may view whose read failed. Kept apart from "loaded and
   * empty", so a preview never treats "no vehicles" as "none could be read".
   */
  failed: IndexSection[];
  /**
   * The needed shopping items of every list (each with its `listId`) and the
   * pantry batches, as product-matching candidates (SH3-4): quick add says
   * "Whole milk is already on the list · +1" from these, with no extra read.
   */
  products: ProductCandidate[];
  /** The household's product aliases (SH3-4, `product-aliases`), passed to the matcher with `products`. */
  aliases: readonly StoredAlias[];
  /**
   * Everyday sentences (QA3-4). `courses`: every pet's active medication courses, read only
   * with `pets.addLogs` (null: not read, or a read failed, so no dose is offered).
   * `schedules`: the actionable schedules of active assets and vehicles, only with
   * `maintenance.edit` and `maintenance.createLogs` (what Log service needs). `pantry`: the
   * pantry batches (null: not shared, or unreadable).
   */
  courses: Array<EverydayCourse & { view: CourseView }> | null;
  schedules: EverydaySchedule<ScheduleCompletionTarget>[];
  pantry: PantryBatch[] | null;
  loading: boolean;
  /** Reads the index again (after a failure). */
  retry: () => void;
};

const EMPTY: Omit<CommandIndex, 'retry'> = { entries: [], members: [], pets: [], lists: [], shoppingDestinationId: null, rooms: [], vehicles: [], assets: [], choreSource: null, unreadItemLists: [], failed: [], products: [], aliases: [], courses: null, schedules: [], pantry: null, loading: false };
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const str = (value: unknown, fallback = '') => (typeof value === 'string' && value.trim() ? value.trim() : fallback);
const rows = (snapshot: QuerySnapshot<DocumentData>) => snapshot.docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string }));

/**
 * The last fully read index, reused for a minute by the next open (QA-12, QA-21: an
 * always-on tablet no longer pays every read on every open). Keyed by household,
 * person and view permissions; an index with a failed section is never kept; any
 * quick-add write (`notifyDataChanged`) clears it.
 */
const CACHE_MS = 60_000;
let cache: { key: string; at: number; value: Omit<CommandIndex, 'retry'> } | null = null;
// SH3-4: a Forget (or its undo) drops the cached index, so the next open reads the aliases afresh.
forgottenAliases.subscribe(() => {
  cache = null;
});
if (typeof window !== 'undefined') {
  window.addEventListener(DATA_CHANGED_EVENT, () => { cache = null; });
  // A household this device forgets (sign-out, access ended) leaves nothing cached.
  window.addEventListener(HOUSEHOLD_FORGOTTEN_EVENT, () => { cache = null; });
}
const cached = (key: string | null) => (key && cache && cache.key === key && Date.now() - cache.at < CACHE_MS ? cache.value : null);

/** At most this many pets' courses are read when the palette opens. */
const MAX_COURSE_PETS = 20;

/** The actionable schedules of active assets and vehicles, as Log service and mark done takes them (QA3-4). */
function everydaySchedules(assetRows: Array<Record<string, unknown> & { id: string }>, vehicleRows: Array<Record<string, unknown> & { id: string }>): EverydaySchedule<ScheduleCompletionTarget>[] {
  const found: EverydaySchedule<ScheduleCompletionTarget>[] = [];
  for (const row of assetRows) {
    if (row.status === 'retired' || !Array.isArray(row.schedules)) continue;
    const asset = row as unknown as HomeAsset;
    (row.schedules as HomeAssetSchedule[]).forEach((schedule, scheduleIndex) => {
      if (!schedule || typeof schedule !== 'object' || !isActionableAssetSchedule(schedule)) return;
      const name = str(schedule.scheduleName, 'Scheduled maintenance');
      found.push({ key: scheduleKeyFor(asset.id, schedule, scheduleIndex, 'home_asset'), name, ownerName: str(asset.name, 'Home asset'), ownerWords: [str(asset.name), str(row.location), str(row.category)].filter(Boolean), target: { targetType: 'home_asset', asset, scheduleIndex, schedule } });
    });
  }
  for (const row of vehicleRows) {
    if (row.status === 'retired' || row.status === 'sold' || !Array.isArray(row.serviceSchedules)) continue;
    const vehicle = row as unknown as Vehicle;
    (row.serviceSchedules as VehicleServiceSchedule[]).forEach((schedule, scheduleIndex) => {
      if (!schedule || typeof schedule !== 'object' || !isActionableVehicleSchedule(schedule)) return;
      const name = str(schedule.serviceName, 'Scheduled service');
      found.push({ key: scheduleKeyFor(vehicle.id, schedule, scheduleIndex, 'vehicle'), name, ownerName: str(vehicle.nickname, 'Vehicle'), ownerWords: [str(vehicle.nickname), str(row.make), str(row.model), 'car', 'vehicle'].filter(Boolean), target: { targetType: 'vehicle', vehicle, scheduleIndex, schedule } });
    });
  }
  return found;
}

export function useCommandIndex(open: boolean): CommandIndex {
  const { currentUser, currentMember, permissions } = useAuth();
  const householdId = currentUser?.householdId ?? null;
  const cacheKey = householdId && currentUser ? indexCacheKey(householdId, currentUser.uid, permissions) : null;
  // The palette remounts on every open, so a fresh cache is used from the first render.
  const [index, setIndex] = useState<Omit<CommandIndex, 'retry'>>(() => cached(cacheKey) ?? EMPTY);
  const [loaded, setLoaded] = useState(() => cached(cacheKey) !== null);
  const [attempt, setAttempt] = useState(0);
  const approved = Boolean(currentMember && currentMember.role !== 'newuser');
  const fromCache = useRef(loaded);

  useEffect(() => {
    if (!open || !householdId || !approved) return;
    if (fromCache.current && attempt === 0) return;
    let cancelled = false;
    const base = (...path: string[]) => collection(db, 'households', householdId, ...path);
    const safe = <T,>(promise: Promise<T>) => promise.catch(() => null);

    (async () => {
      const [members, lists, pets, chores, assets, vehicles, rooms, pantry, templates, aliasDocs] = await Promise.all([
        safe(getDocsOfflineAware(householdCollectionQuery(base('members')))),
        permissions['shopping.view'] ? safe(getDocsOfflineAware(base('shopping-lists'))) : null,
        permissions['pets.view'] ? safe(getDocsOfflineAware(base('pets'))) : null,
        permissions['chores.view'] ? safe(getDocsOfflineAware(query(base('chores'), where('isCompleted', '==', false)))) : null,
        permissions['maintenance.view'] ? safe(getDocsOfflineAware(base('home-assets'))) : null,
        permissions['maintenance.view'] ? safe(getDocsOfflineAware(base('vehicles'))) : null,
        permissions['chores.view'] ? safe(getDocsOfflineAware(base('rooms'))) : null,
        // Pantry (QA-10): read under the same permission as the Pantry tab.
        permissions['shopping.view'] ? safe(getDocsOfflineAware(base('pantry-inventory'))) : null,
        // Chore templates (QA3-1): repeating chores fold into one series when a question is answered.
        permissions['chores.view'] ? safe(getDocsOfflineAware(base('chore-templates'))) : null,
        // Product aliases (SH3-4): only sharpen the "already on the list" match; a failed read leaves none.
        permissions['shopping.view'] ? safe(getDocsOfflineAware(base('product-aliases'))) : null,
      ]);
      // A section that was asked for and failed, or came back empty from the offline
      // cache (which cannot prove there are none), is unknown, never "empty".
      const requested: Record<IndexSection, boolean> = {
        members: true,
        lists: Boolean(permissions['shopping.view']),
        pets: Boolean(permissions['pets.view']),
        rooms: Boolean(permissions['chores.view']),
        vehicles: Boolean(permissions['maintenance.view']),
        assets: Boolean(permissions['maintenance.view']),
      };
      const results: Record<IndexSection, QuerySnapshot<DocumentData> | null> = { members, lists, pets, rooms, vehicles, assets };
      const failed = INDEX_SECTIONS.filter((section) => requested[section] && sectionUnreadable(results[section]));
      const listRows = lists ? rows(lists) : [];
      const itemReads = permissions['shopping.view']
        ? await Promise.all(listRows.map(async (list) => {
            const snapshot = await safe(getDocsOfflineAware(query(base('shopping-lists', list.id, 'items'), where('status', '==', 'needed'))));
            return { list, unreadable: sectionUnreadable(snapshot), items: snapshot ? rows(snapshot).map((item) => ({ item, list })) : [] };
          }))
        : [];
      const items = itemReads.flatMap((read) => read.items);
      const unreadItemLists = itemReads.filter((read) => read.unreadable).map((read) => read.list.id);
      const quickLists = listRows.map((list) => ({ id: list.id, name: str(list.name, 'Shopping list'), type: str(list.type) || undefined }));
      // Medication courses (QA3-4): one read per pet, only for members who may give a dose.
      const petRows = pets && !sectionUnreadable(pets) ? rows(pets).slice(0, MAX_COURSE_PETS) : [];
      const courseReads = permissions['pets.addLogs'] && pets
        ? await Promise.all(petRows.map(async (pet) => {
            const snapshot = await safe(getDocsOfflineAware(collection(db, 'households', householdId, 'pets', pet.id, 'medication-courses')));
            if (!snapshot) return null;
            return snapshot.docs.flatMap((entry) => {
              const view = readCourse(entry.id, entry.data());
              return view && view.status === 'active' && view.schedule ? [{ id: view.id, petId: pet.id, name: view.name, dosage: view.dosage, view }] : [];
            });
          }))
        : null;
      const destination = quickLists.length > 1
        ? await readListDestination(householdId, quickLists).catch(() => null)
        : null;
      if (cancelled) return;

      const roomRows = rooms ? rows(rooms) : [];
      const roomName = new Map(roomRows.map((room) => [room.id, str(room.name, 'Room')]));
      const entries: IndexEntry[] = [
        ...(chores ? rows(chores).map((chore) => {
          const roomIds = Array.isArray(chore.roomIds) ? chore.roomIds.filter((id): id is string => typeof id === 'string') : [];
          const roomNames = roomIds.map((id) => roomName.get(id)).filter((name): name is string => Boolean(name));
          const who = publicDisplayName(str(chore.assignedToDisplayName));
          return {
            id: `chore-${chore.id}`,
            label: str(chore.task, 'Chore'),
            // "Sam" finds Sam's chores and "kitchen" the kitchen's (QA-11).
            detail: [str(chore.assignedToDisplayName) ? who : '', ...roomNames].filter(Boolean).join(' · ') || undefined,
            // Opens Chores on its room when it has one (QA-12).
            href: roomIds.length === 1 ? choresRoomHref(roomIds[0]) : '/chores',
            group: 'Chores' as const,
          };
        }) : []),
        // Rooms open Chores filtered to that room (QA-10).
        ...roomRows.map((room) => ({ id: `room-${room.id}`, label: str(room.name, 'Room'), detail: 'Room · chores', href: choresRoomHref(room.id), group: 'Rooms' as const })),
        ...(pantry ? rows(pantry).filter((item) => str(item.name)).map((item) => ({ id: `pantry-${item.id}`, label: str(item.name), detail: 'Pantry', href: PANTRY_HREF, group: 'Pantry' as const })) : []),
        // Shopping's own URL scheme (`?list=<id>`), so a result opens the list that holds it.
        ...listRows.map((list) => ({ id: `list-${list.id}`, label: str(list.name, 'Shopping list'), detail: 'List', href: shoppingListHref(list.id), group: 'Shopping' as const })),
        ...items.map(({ item, list }) => ({ id: `item-${list.id}-${item.id}`, label: str(item.name, 'Item'), detail: str(list.name), href: shoppingListHref(list.id), hitId: item.id, group: 'Shopping' as const })),
        ...(pets ? rows(pets).map((pet) => ({ id: `pet-${pet.id}`, label: str(pet.name, 'Pet'), detail: str(pet.type) || undefined, href: `/pets/${encodeURIComponent(pet.id)}`, group: 'Pets' as const })) : []),
        ...(assets ? rows(assets).map((asset) => ({ id: `asset-${asset.id}`, label: str(asset.name, 'Home asset'), detail: str(asset.location) || 'Home asset', href: `/maintenance?asset=${encodeURIComponent(asset.id)}`, group: 'Maintenance' as const })) : []),
        ...(vehicles ? rows(vehicles).map((vehicle) => ({ id: `vehicle-${vehicle.id}`, label: str(vehicle.nickname, 'Vehicle'), detail: [str(vehicle.year === undefined ? '' : String(vehicle.year)), str(vehicle.make), str(vehicle.model)].filter(Boolean).join(' ') || 'Vehicle', keywords: 'vehicle car', href: `/maintenance?vehicle=${encodeURIComponent(vehicle.id)}`, group: 'Maintenance' as const })) : []),
      ];

      const value: Omit<CommandIndex, 'retry'> = {
        entries,
        members: members
          ? rows(members)
              // Public member data (src/lib/member-directory.ts): the name is never an email.
              // The record's email, while it has one, only matches "for sam" locally.
              // Quick add assigns chores to these people: kid profiles are not assignees yet (HO-15d).
              .filter((member) => member.role !== 'newuser' && (member.status ?? 'active') === 'active' && member.kind !== 'identity')
              .map((member) => ({
                uid: str(member.uid, member.id),
                ...(typeof member.email === 'string' && member.email ? { email: member.email } : {}),
                name: publicDisplayName(member.displayName),
              }))
          : [],
        pets: pets ? rows(pets).map((pet) => {
          const plan = feedingPlan(pet as unknown as PetProfile);
          const profile = pet as unknown as PetProfile;
          return {
            id: pet.id,
            name: str(pet.name, 'Pet'),
            species: str(pet.type) || undefined,
            portion: { amount: plan.amount, unit: plan.unit },
            profile: {
              foodSchedule: profile.foodSchedule,
              feedingsPerDay: profile.feedingsPerDay,
              portionAmount: profile.portionAmount,
              portionUnit: profile.portionUnit,
              mealPlan: profile.mealPlan,
              mealPlanHistory: profile.mealPlanHistory,
            },
          };
        }) : [],
        lists: quickLists,
        shoppingDestinationId: destination?.list?.id ?? null,
        rooms: roomRows.map((room) => ({ id: room.id, name: str(room.name, 'Room') })),
        vehicles: vehicles
          ? rows(vehicles)
              .filter((vehicle) => vehicle.status !== 'retired' && vehicle.status !== 'sold')
              .map((vehicle) => ({
                id: vehicle.id,
                name: str(vehicle.nickname, 'Vehicle'),
                make: str(vehicle.make) || undefined,
                model: str(vehicle.model) || undefined,
                currentMileage: num(vehicle.currentMileage),
              }))
          : [],
        assets: assets
          ? rows(assets).filter((asset) => asset.status !== 'retired').map((asset) => ({ id: asset.id, name: str(asset.name, 'Home asset') }))
          : [],
        // Only when all four are known: an empty offline cache cannot prove "nothing due".
        choreSource: chores && rooms && templates && members && allReadable([chores, rooms, templates, members])
          ? { chores: rows(chores), rooms: roomRows, templates: rows(templates), members: rows(members) }
          : null,
        unreadItemLists,
        failed,
        products: [
          ...items.flatMap(({ item, list }) => shoppingCandidates([{
            id: item.id,
            name: str(item.name),
            status: 'needed',
            quantity: num(item.quantity),
            barcode: str(item.barcode) || undefined,
            size: num(item.size),
            sizeUnit: str(item.sizeUnit) || undefined,
          }], list.id)),
          // Read as Pantry v2 batches: a legacy measured amount is never counted as packages.
          ...(pantry ? pantryCandidates(rows(pantry).map((item) => readPantryBatch(item.id, item))) : []),
        ],
        // As read: the forgotten ones are hidden at return, so a Forget that fails brings them back.
        aliases: aliasDocs ? aliasesFromDocs(aliasDocs.docs) : [],
        courses: courseReads && courseReads.every((read) => read !== null) ? courseReads.flat() as Array<EverydayCourse & { view: CourseView }> : null,
        schedules: permissions['maintenance.edit'] && permissions['maintenance.createLogs'] ? everydaySchedules(assets ? rows(assets) : [], vehicles ? rows(vehicles) : []) : [],
        pantry: pantry && !sectionUnreadable(pantry) ? rows(pantry).map((item) => readPantryBatch(item.id, item)) : null,
        loading: false,
      };
      // Pantry is search only and templates and list items only answer questions, but a
      // failed read of any of them still keeps the index out of the cache.
      if (failed.length === 0 && unreadItemLists.length === 0 && (!permissions['shopping.view'] || pantry) && (!permissions['chores.view'] || allReadable([chores, templates])) && (!courseReads || courseReads.every((read) => read !== null)) && cacheKey) cache = { key: cacheKey, at: Date.now(), value };
      setIndex(value);
      setLoaded(true);
    })().catch(() => {
      if (cancelled) return;
      // Nothing could be read: every section counts as failed, never as empty.
      setIndex({ ...EMPTY, failed: [...INDEX_SECTIONS] });
      setLoaded(true);
    });

    return () => {
      cancelled = true;
    };
  }, [open, householdId, approved, permissions, attempt, cacheKey]);

  const retry = useCallback(() => {
    cache = null;
    fromCache.current = false;
    setLoaded(false);
    setIndex(EMPTY);
    setAttempt((value) => value + 1);
  }, []);

  // SH3-4: an alias forgotten on this device is never offered, even before this read sees the delete;
  // the state keeps the aliases as read, so a Forget the server refuses (`restore`) shows it again.
  const forgottenVersion = useForgottenAliasesVersion();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `forgottenVersion` is the store's change signal.
  const aliases = useMemo(() => forgottenAliases.hide(householdId, index.aliases), [householdId, index.aliases, forgottenVersion]);

  return { ...index, aliases, loading: open && !loaded, retry };
}
