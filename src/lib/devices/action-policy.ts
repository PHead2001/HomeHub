// The device action policy (docs/modules/devices/README.md, "The device action gate").
// Pure: shared by the tablet UI (to decide what to offer) and the server gate
// (`src/lib/server/device-gate.ts`, which alone decides). Every action a tablet can
// reach is one capability in DEVICE_ACTION_POLICY; an action name not in the table is
// refused (`unclassified`, WT-6c).

import type { HouseholdPermission, HouseholdRole } from '@/lib/types';
import { PET_PERMISSIONS } from '@/lib/permissions';
import { PET_ACTION_PERMISSIONS } from '@/lib/pets/pet-actions';
import { MEDICATION_ACTION_PERMISSIONS } from '@/lib/pets/medication-permissions';

export type DeviceSection = 'home' | 'chores' | 'shopping' | 'pets' | 'calendar' | 'maintenance' | 'automation' | 'controls';

/**
 * `device`: the tablet itself, no person (heartbeat, comfort settings).
 * `face`: the selected member, no PIN (only with `faceNeedsUndoProof` once proven).
 * `pin`: the selected member with a valid PIN session.
 * `admin-pin`: an owner or admin (role) with a fresh PIN session.
 * `not_on_tablets`: not offered on tablets yet (GT-2; refused as `not_on_tablets`, a permanent
 * answer). `never`: personal, never on a tablet (WT-10; refused the same way).
 */
export type DeviceLevelClass = 'device' | 'face' | 'pin' | 'admin-pin' | 'not_on_tablets' | 'never';

/** The household points-PIN setting (WT-9d, WT-22, D-T10). */
export type PointsPinPolicy = 'off' | 'kids' | 'everyone';
export const POINTS_PIN_POLICIES: readonly PointsPinPolicy[] = ['off', 'kids', 'everyone'];

export const readPointsPinPolicy = (household: { devicePolicy?: { pointsPin?: unknown } } | null | undefined): PointsPinPolicy => {
  const value = household?.devicePolicy?.pointsPin;
  return value === 'kids' || value === 'everyone' ? value : 'off';
};

export type DeviceCapabilityPolicy = {
  section: DeviceSection;
  levelClass: DeviceLevelClass;
  /**
   * Permissions of which the actor needs at least one. `null` = no permission check
   * (only for 'device' and 'admin-pin', whose authority is the device itself or the
   * owner/admin role). An empty array is a configuration error: it grants nothing.
   */
  permissions: readonly HouseholdPermission[] | null;
  /**
   * Permissions the actor needs ALL of, checked in addition to `permissions` (one-of)
   * (M8a: completing a maintenance item needs both maintenance.edit and
   * maintenance.createLogs, as the personal action does). Absent on every other capability,
   * whose behaviour is unchanged. Never an empty list. `policyPermits` applies both.
   */
  permissionsAll?: readonly HouseholdPermission[];
  /**
   * Extra actor rule, applied by the feature operation against the target record
   * inside its transaction (`assertActorRule` in the gate):
   * - `original-actor`: only the member who did the original action;
   * - `original-actor-or-delete-permission`: that member, or a holder of
   *   `actorRulePermission` at PIN level;
   * - `author-or-permission`: the record's author, or a holder of `actorRulePermission`.
   */
  actorRule?: 'original-actor' | 'original-actor-or-delete-permission' | 'author-or-permission';
  /** The permission named by `actorRule`. */
  actorRulePermission?: HouseholdPermission;
  /** WT-22: subject to the household points-PIN setting. */
  points?: true;
  /** May wait in the offline queue (face actions only). */
  queueable?: true;
  /** Face level only once the Undo proof is recorded (WT-20a); until then treated as 'pin'. */
  faceNeedsUndoProof?: true;
  /** Admin-PIN capabilities: the PIN session must be at most this old (S9). */
  freshPinSec?: number;
  /**
   * A read: it changes no household record, writes no op ledger entry and needs no opId,
   * Undo or Undo proof (SH3-22: `barcode.lookup`). Plain face level (not face*): there is
   * nothing to undo. Never queueable.
   */
  readOnly?: true;
  /**
   * SH3-23: a staged upload (`library.photo`, a product photo from the kitchen tablet's scan card)
   * and its discard. It changes no household record anyone sees: the server writes the photo
   * and an upload ticket, and only a `face*` card action that takes the ticket in its own
   * transaction (with its own Undo) makes a product point at the photo; Skip, an action that does
   * not take it, or upkeep after 15 minutes removes both. So, like `readOnly`: plain face level,
   * no opId (an upload id the tablet makes is its retry key), no op ledger entry, no Undo or Undo
   * proof, never queueable. Spends its own durable upload budgets.
   */
  staged?: true;
  /**
   * OD-9 (b): a face-level write that cannot be undone (`house.message`: a message the house may
   * already have been pushed). It takes an opId and an op ledger entry (a resend replays the
   * stored answer, never a second message), is plain face level without an Undo or Undo proof,
   * and is never queueable (a message sent hours late is a wrong message). Its operation prevents
   * duplicates and spends durable rate budgets instead.
   */
  sendOnly?: true;
  /**
   * The roles the actor must hold, in addition to the permissions (OD-9 (b): messaging the
   * house is for owners and admins by role, as on a phone). A role here never lowers a level:
   * it only narrows who may act. The gate re-reads it inside the transaction.
   */
  roles?: readonly HouseholdRole[];
  /**
   * AU3-6 (OD-9e): an immediate command to a device in the house through the Home Assistant
   * control path (`controlEntityAs`): a light or fan on or off (with brightness, colour temperature
   * or speed) or a scene made only of lights and fans. Plain face level with no Undo: it changes no
   * household record (nothing to take back; the person switches it again), so it needs no Undo
   * proof. It takes an opId (a retry with the same opId is answered from the op ledger and never
   * sent twice) and is never queueable: an offline tablet sends nothing, and a command is never
   * replayed later. Only `controls.switch` and `controls.scene`.
   */
  command?: true;
  /**
   * OD-5 (SH3-24): an AI capability, with its trust level. 0 ambient information (a registered
   * device is enough), 1 read and suggest, 2 prepare and confirm, 3 privileged configuration.
   * Level 4 (direct execution: unvalidated writes, arbitrary commands, Home Assistant
   * credentials) is never granted to AI, so it is not a value here. An AI capability takes no
   * opId and no op ledger entry, has no Undo and is never queueable (its answer is for now);
   * whatever it prepares is written by an ordinary capability with that capability's own level.
   * `underlying`: the button this AI completes or prepares. The AI never needs less than it:
   * `requiredLevel` takes the stricter of the two, so asking AI is never a way around a PIN.
   */
  ai?: { trust: AiTrustLevel; underlying?: string };
};

/** OD-5's trust levels an AI capability may have (4, prohibited direct execution, is never one). */
export type AiTrustLevel = 0 | 1 | 2 | 3;

// R5: the same permission names as the personal paths (rules and UI), from one place.
const ADD = [PET_PERMISSIONS.addLogs] as const satisfies readonly HouseholdPermission[];
const ADD_OR_DELETE = [PET_PERMISSIONS.addLogs, PET_PERMISSIONS.deleteLogs] as const satisfies readonly HouseholdPermission[];
const EDIT_PROFILES = [PET_PERMISSIONS.editProfiles] as const satisfies readonly HouseholdPermission[];
// The Pets module's own action tables (P3, P5), so a tablet is never looser, nor stricter, than a phone.
const MED = MEDICATION_ACTION_PERMISSIONS;
const PET = PET_ACTION_PERMISSIONS;
/** Editing, pinning or unpinning a note: its author (pets.addLogs) or pets.editProfiles (D-P11); the operation applies the author rule. */
const NOTE_EDIT = [...PET['pets.note.add'], ...PET['pets.note.edit']] as const satisfies readonly HouseholdPermission[];
/** Deleting a note: pets.deleteLogs, a pinned one also pets.editProfiles, its author within 10 minutes (`mayDeleteNote`, in the operation). */
const NOTE_DELETE = [...PET['pets.note.add'], ...PET['pets.note.delete'], ...PET['pets.note.edit']] as const satisfies readonly HouseholdPermission[];

// Maintenance (M8a): the permission names of the personal server actions (src/app/maintenance/actions.ts).
const M_EDIT = ['maintenance.edit'] as const satisfies readonly HouseholdPermission[];
const M_LOGS = ['maintenance.createLogs'] as const satisfies readonly HouseholdPermission[];
const M_DELETE = ['maintenance.delete'] as const satisfies readonly HouseholdPermission[];
/** Completing a cycle writes a log and advances the schedule: both permissions (all of them). */
const M_COMPLETE = ['maintenance.edit', 'maintenance.createLogs'] as const satisfies readonly HouseholdPermission[];

// Shopping: the permission the personal writes need (firestore.rules, shopping items).
const SHOP_EDIT = ['shopping.edit'] as const satisfies readonly HouseholdPermission[];
const SHOP_VIEW = ['shopping.view'] as const satisfies readonly HouseholdPermission[];
const HOUSEHOLD_VIEW = ['household.view'] as const satisfies readonly HouseholdPermission[];

/** Face-level once proven (`face*`); queueable. */
const faceStar = (section: DeviceSection, permissions: readonly HouseholdPermission[], extra: Partial<DeviceCapabilityPolicy> = {}): DeviceCapabilityPolicy => ({
  section, levelClass: 'face', permissions, faceNeedsUndoProof: true, queueable: true, ...extra,
});
/** Face-level once proven, never queued (an action planned on what is shown, applied live). */
const faceStarLive = (section: DeviceSection, permissions: readonly HouseholdPermission[], extra: Partial<DeviceCapabilityPolicy> = {}): DeviceCapabilityPolicy => ({
  section, levelClass: 'face', permissions, faceNeedsUndoProof: true, ...extra,
});
const pin = (section: DeviceSection, permissions: readonly HouseholdPermission[], extra: Partial<DeviceCapabilityPolicy> = {}): DeviceCapabilityPolicy => ({
  section, levelClass: 'pin', permissions, ...extra,
});
const notOnTablets = (section: DeviceSection): DeviceCapabilityPolicy => ({ section, levelClass: 'not_on_tablets', permissions: null });
const never = (): DeviceCapabilityPolicy => ({ section: 'home', levelClass: 'never', permissions: null });
const adminPin = (): DeviceCapabilityPolicy => ({ section: 'home', levelClass: 'admin-pin', permissions: null, freshPinSec: 30 });

/**
 * Every device-reachable action (section 8.2, as revised: JC-14 lead decision for pet
 * profile edits, chores face*). Backdated feeds and doses older than 12 hours are
 * their own `.old` capabilities (PIN, JC-27): the server picks the capability from the
 * intent's time (`backdatedCapability`), never from the client's choice.
 */
export const DEVICE_ACTION_POLICY = {
  // --- Pets -----------------------------------------------------------------
  'pets.feed': faceStar('pets', ADD),
  'pets.feed.backdated': faceStar('pets', ADD),
  'pets.feed.backdated.old': pin('pets', ADD),
  'pets.feed.undo': faceStar('pets', ADD_OR_DELETE, { actorRule: 'original-actor-or-delete-permission', actorRulePermission: PET_PERMISSIONS.deleteLogs }),
  'pets.dose.give': faceStar('pets', MED['pets.dose.give']),
  'pets.dose.give.old': pin('pets', MED['pets.dose.give']),
  'pets.dose.undo': faceStar('pets', MED['pets.dose.undo'], { actorRule: 'original-actor-or-delete-permission', actorRulePermission: PET_PERMISSIONS.deleteLogs }),
  'pets.care.add': faceStar('pets', ADD),
  'pets.care.undo': faceStar('pets', ADD_OR_DELETE, { actorRule: 'original-actor-or-delete-permission', actorRulePermission: PET_PERMISSIONS.deleteLogs }),
  'pets.note.add': faceStar('pets', PET['pets.note.add']),
  'pets.note.undo': faceStar('pets', ADD_OR_DELETE, { actorRule: 'original-actor-or-delete-permission', actorRulePermission: PET_PERMISSIONS.deleteLogs }),
  'pets.weight.add': faceStar('pets', PET['pets.weight.add']),
  'pets.weight.undo': faceStar('pets', ADD_OR_DELETE, { actorRule: 'original-actor-or-delete-permission', actorRulePermission: PET_PERMISSIONS.deleteLogs }),
  'pets.note.pin': pin('pets', NOTE_EDIT, { actorRule: 'author-or-permission', actorRulePermission: PET_PERMISSIONS.editProfiles }),
  'pets.note.unpin': pin('pets', NOTE_EDIT, { actorRule: 'author-or-permission', actorRulePermission: PET_PERMISSIONS.editProfiles }),
  /** Editing a note's text or tag (a pinned fact or a behaviour entry). */
  'pets.note.editPinned': pin('pets', NOTE_EDIT, { actorRule: 'author-or-permission', actorRulePermission: PET_PERMISSIONS.editProfiles }),
  'pets.note.delete': pin('pets', NOTE_DELETE, { actorRule: 'author-or-permission', actorRulePermission: PET_PERMISSIONS.deleteLogs }),
  'pets.log.delete': pin('pets', ADD_OR_DELETE, { actorRule: 'author-or-permission', actorRulePermission: PET_PERMISSIONS.deleteLogs }),
  'pets.log.correctTime': pin('pets', ADD_OR_DELETE, { actorRule: 'author-or-permission', actorRulePermission: PET_PERMISSIONS.deleteLogs }),
  'pets.medication.confirmLegacy': pin('pets', MED['pets.medication.confirmLegacy']),
  'pets.course.edit': pin('pets', MED['pets.course.edit']),
  'pets.course.finish': pin('pets', MED['pets.course.finish']),
  /** Making a finished course active again (the personal Finish toast's Undo; on a tablet a PIN action of its own). */
  'pets.course.resume': pin('pets', MED['pets.course.finish']),
  'pets.slots.confirm': pin('pets', PET['pets.profile.edit']),
  'pets.slots.edit': pin('pets', PET['pets.profile.edit']),
  'pets.profile.edit': pin('pets', PET['pets.profile.edit']),
  /** PE3-8 (OD-9d): a new pet from the tablet's Add pet (the photo is `pets.photo.upload` after it). */
  'pets.pet.create': pin('pets', EDIT_PROFILES),
  'pets.pet.delete': pin('pets', PET['pets.profile.delete']),
  /** PE3-8 (OD-9d): a pet's photo set, replaced or removed from the tablet (camera or a chosen image). */
  'pets.photo.upload': pin('pets', EDIT_PROFILES),

  // --- Chores and household notices -----------------------------------------
  // Household-notice dismissal (and its Undo) is not on tablets (lead decision, WT-10d): the
  // tablet's notices view is read-only; members dismiss notices in the personal app.
  'chores.complete': faceStar('chores', ['chores.complete'], { points: true }),
  'chores.complete.undo': faceStar('chores', ['chores.complete'], { points: true, actorRule: 'original-actor' }),
  'chores.take': faceStar('chores', ['chores.assign'], { points: true }),
  'chores.take.undo': faceStar('chores', ['chores.assign'], { points: true, actorRule: 'original-actor' }),
  // CH3-1: one step ticked or unticked, with chores.complete as a phone's step write needs. No
  // points (a step earns nothing; completing the chore does, through chores.complete), so the
  // points PIN never applies; its Undo only by the person who ticked it.
  'chores.steps.tick': faceStar('chores', ['chores.complete']),
  'chores.steps.tick.undo': faceStar('chores', ['chores.complete'], { actorRule: 'original-actor' }),
  // CH3-7 (OD-9 c): one one-time chore with chores.create, as a phone's Add Chore (one time)
  // needs; for someone else the operation also asks for chores.assign. A points action, like
  // Take: a chore added here can be completed for points, so the points PIN raises it too. Its
  // Undo only by the person who added it. Repeating chores, bulk adds and reward settings are
  // not tablet actions (chores.edit.repeats, chores.manager).
  'chores.create': faceStar('chores', ['chores.create'], { points: true }),
  'chores.create.undo': faceStar('chores', ['chores.create'], { points: true, actorRule: 'original-actor' }),
  'chores.move': notOnTablets('chores'),
  'chores.reopen.own': notOnTablets('chores'),
  'chores.reopen.others': notOnTablets('chores'),
  'chores.reassign.others': notOnTablets('chores'),
  'chores.edit.repeats': notOnTablets('chores'),
  'chores.manager': notOnTablets('chores'),
  'chores.leaderboard.hide': notOnTablets('chores'),
  'chores.delete': notOnTablets('chores'),
  'chores.upkeep': notOnTablets('chores'),
  'notifications.dismiss': notOnTablets('home'),
  'notifications.dismiss.undo': notOnTablets('home'),
  // OD-9 (b), HO3-5: Message the house from a tablet, at face level for an owner or admin (by
  // role, as on a phone), with presets or custom text; no Undo (it may already be pushed), never
  // queued; duplicate prevention and durable per-person, per-tablet and per-household budgets.
  'house.message': { section: 'home', levelClass: 'face', permissions: ['notifications.view'], roles: ['owner', 'admin'], sendOnly: true },

  // --- Shopping (supersedes JC-24, which kept the section read-only) ------------
  // Adding and ticking items are face* for the selected member with the personal path's
  // permission (shopping.edit, as the rules ask of a phone) and a verified Undo (only the
  // original person, as on a phone). Never subject to the points PIN (WT-22d). Scan to tick
  // stays off tablets (no device operation); the pantry has its own capabilities below.
  'shopping.add': faceStar('shopping', SHOP_EDIT),
  'shopping.add.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  'shopping.tick': faceStar('shopping', SHOP_EDIT),
  'shopping.tick.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  // The cart and the item sheet (SH3-7, SH3-8; WT-6, OD-9): Not bought, an item's quantity,
  // name and aisle, and Remove are face* with Undo, with the permission a phone needs for the
  // same write (a delete needs shopping.delete). Put away (& clear) is face* with Undo too
  // (WT-6 lists put-away-and-clear as face level); clearing also needs shopping.delete,
  // checked on the actor inside the operation. A put-away is never queued: it is planned on
  // the cart as shown and applied live (an offline tablet keeps the dialog open).
  'shopping.untick': faceStar('shopping', SHOP_EDIT),
  'shopping.untick.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  'shopping.editItem': faceStar('shopping', SHOP_EDIT),
  'shopping.editItem.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  'shopping.remove': faceStar('shopping', ['shopping.delete']),
  'shopping.remove.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  'shopping.putAway': faceStarLive('shopping', SHOP_EDIT),
  'shopping.putAway.undo': faceStarLive('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  'shopping.usedUp': notOnTablets('shopping'),
  // The personal Shopping page's Clear purchased (EH-23): a person's server operation only.
  'shopping.clear': notOnTablets('shopping'),
  // The pantry from the kitchen tablet's scan (BL-20, BL-21): Used up and Restock with their
  // Undo, face once proven, with the permission the pantry rules ask of a phone.
  'pantry.useUp': faceStar('shopping', SHOP_EDIT),
  'pantry.useUp.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  'pantry.restock': faceStar('shopping', SHOP_EDIT),
  'pantry.restock.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  // The tablet's Pantry view and Use soon chips (SH3-1, SH3-9; owner decisions OD-1, OD-9):
  // consumption at face level with Undo (Used one and +1 are pantry.useUp / pantry.restock on the
  // chosen batch; Out of this and Log as discarded empty batches, a discard recorded as such);
  // correcting, moving and permanently deleting a record are PIN level with no Undo (WT-6), a
  // delete with the permission the pantry rules ask of a phone's delete (shopping.delete).
  'pantry.outOf': faceStar('shopping', SHOP_EDIT),
  'pantry.outOf.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  'pantry.discard': faceStar('shopping', SHOP_EDIT),
  'pantry.discard.undo': faceStar('shopping', SHOP_EDIT, { actorRule: 'original-actor' }),
  'pantry.edit': pin('shopping', SHOP_EDIT),
  'pantry.move': pin('shopping', SHOP_EDIT),
  'pantry.delete': pin('shopping', ['shopping.delete']),
  // The personal Pantry page's Add Item form (EH-23): a person's server operation only.
  'pantry.add': notOnTablets('shopping'),
  'shopping.scan': notOnTablets('shopping'),
  // Saving a scanned product to the household library (audit 3 EH-23): the shared operation
  // a phone's "Save to library" runs. It has no Undo (create-only), so it is PIN level; no
  // tablet screen offers it yet.
  'library.save': pin('shopping', SHOP_EDIT),
  // The kitchen tablet's product lookup (SH3-22): the household library, then Open Food Facts.
  // A read with the permission the personal lookup asks for (shopping.view), so plain face
  // level: it writes nothing a person could need to undo. The server spends the tablet's
  // durable lookup budgets before each outbound request (src/lib/server/device-barcode.ts).
  'barcode.lookup': { section: 'shopping', levelClass: 'face', permissions: ['shopping.view'], readOnly: true },
  // Correcting a product saved in the library (SH3-22): editing an existing product stays PIN
  // level on a tablet (the scan card's own actions, and the product their "Remember" saves, are
  // face level through pantry.restock and shopping.add). No Undo; the scan card sends it after its action.
  'library.update': pin('shopping', SHOP_EDIT),
  // The scan card's optional product photo on the kitchen tablet (SH3-23): uploaded through the
  // server (devices have no Storage access), staged until the card's Put in pantry or Add to list
  // takes it; discarded on Skip. The permission the library's Storage rules ask of a phone's upload.
  'library.photo': { section: 'shopping', levelClass: 'face', permissions: SHOP_EDIT, staged: true },
  'library.photo.discard': { section: 'shopping', levelClass: 'face', permissions: SHOP_EDIT, staged: true },

  // --- Maintenance (M8a; supersedes D-T8, which kept maintenance off tablets) -----
  // Done, Log service and Snooze are face* for the selected member with their own
  // permissions and a verified Undo (only the original person, as on a phone); editing
  // schedules and permanent deletions are PIN. Never subject to the points PIN (no points).
  // Renewing a registration or inspection and Update mileage have operations but no recorded
  // 10.4 Undo proof: not classified (refused `unclassified`), so they stay on phones.
  'maintenance.complete': faceStar('maintenance', M_COMPLETE, { permissionsAll: M_COMPLETE }),
  'maintenance.complete.undo': faceStar('maintenance', M_COMPLETE, { permissionsAll: M_COMPLETE, actorRule: 'original-actor' }),
  'maintenance.log': faceStar('maintenance', M_LOGS),
  'maintenance.log.undo': faceStar('maintenance', M_LOGS, { actorRule: 'original-actor' }),
  'maintenance.snooze': faceStar('maintenance', M_EDIT),
  'maintenance.snooze.undo': faceStar('maintenance', M_EDIT, { actorRule: 'original-actor' }),
  'maintenance.editSchedules': pin('maintenance', M_EDIT),
  /** Deleting a home asset or vehicle (the shared delete cascade, as the page's deleteMaintenanceRecord). */
  'maintenance.record.delete': pin('maintenance', M_DELETE),
  'maintenance.log.delete': pin('maintenance', M_DELETE),
  /** Deleting an attachment (no tablet server action: attachments are not shown on tablets). */
  'maintenance.attachment.delete': pin('maintenance', M_DELETE),

  // --- AI flows (OD-5, SH3-24; supersedes JC-28's "no AI on tablets") ---------
  // Each AI capability has a trust level instead of a blanket not_on_tablets. On a tablet an AI
  // request runs as the person chosen in "Who's here?" and is charged to that person's daily AI
  // quota and rate limit and to the household's tablet AI cap (src/lib/server/device-ai.ts).
  // Aisle sorting for a tablet add (level 1): asked by the add itself (`sortWithAi`), with the
  // permission a phone's categorisation needs and never below the add's own level.
  'ai.categorize': { section: 'shopping', levelClass: 'face', permissions: SHOP_EDIT, ai: { trust: 1, underlying: 'shopping.add' } },
  // A recipe from the pantry ("Cook something" by the Use soon chips, the Pantry view's "What
  // can I cook?"; level 1, read and suggest): the permission a phone's recipe needs. Missing
  // ingredients go onto the list by the ordinary `shopping.add`.
  'ai.recipe': { section: 'shopping', levelClass: 'face', permissions: SHOP_VIEW, ai: { trust: 1 } },
  // The household brief's AI rewrite (level 0, ambient: household facts only, never a person's
  // own). Still asked by a face, because the request is charged to that person's quota.
  'ai.overview': { section: 'home', levelClass: 'face', permissions: HOUSEHOLD_VIEW, ai: { trust: 0 } },
  // Not on tablets yet (each keeps its level for when it comes): the command palette's reader
  // (level 2, prepare and confirm; QA3-7), the personal lookup route (1; a tablet has
  // barcode.lookup) and the maintenance summary (1).
  'ai.parse': { ...notOnTablets('home'), ai: { trust: 2 } },
  'ai.barcode': { ...notOnTablets('shopping'), ai: { trust: 1 } },
  'ai.maintenanceSummary': { ...notOnTablets('maintenance'), ai: { trust: 1 } },

  // --- The tablet itself ----------------------------------------------------
  'device.heartbeat': { section: 'home', levelClass: 'device', permissions: null },
  'device.comfort': { section: 'home', levelClass: 'device', permissions: null },
  'device.settings': adminPin(),
  'device.exit.remove': adminPin(),
  'device.exit.personal': adminPin(),
  'device.exit.newCode': adminPin(),

  // --- Household administration and automation (D-T4, GT-2) -----------------
  'household.members': notOnTablets('home'),
  'household.roles': notOnTablets('home'),
  'household.invites': notOnTablets('home'),
  'household.deviceCodes': notOnTablets('home'),
  'household.settings': notOnTablets('home'),
  'household.dangerZone': notOnTablets('home'),
  'automation.connection': notOnTablets('automation'),
  'automation.control': notOnTablets('automation'),

  // --- Room controls (AU3-6; owner decision OD-9e) ------------------------------
  // The Room controls section: the tablet's room's and the household's favourite lights, fans and
  // scenes made only of lights and fans, through the same control operation, safe list, budgets
  // and scene check as the Automation page (never locks, alarms, garage doors, covers or cameras).
  // Reading what to show is the tablet's own (no person); switching is the selected person's, at
  // face level (a face is attribution, not identity: their own automation.control decides),
  // never queued and with no Undo (`command`). Connecting, settings and alerts stay on phones
  // (automation.connection above).
  'controls.read': { section: 'controls', levelClass: 'device', permissions: null },
  'controls.switch': { section: 'controls', levelClass: 'face', permissions: ['automation.control'], command: true },
  'controls.scene': { section: 'controls', levelClass: 'face', permissions: ['automation.control'], command: true },

  // --- Personal things stay on phones (WT-10) -------------------------------
  'profile.edit': never(),
  'push.register': never(),
  'notifications.targeted': never(),
  'reminders.personal': never(),
} as const satisfies Record<string, DeviceCapabilityPolicy>;

export type DeviceCapability = keyof typeof DEVICE_ACTION_POLICY;

export const DEVICE_CAPABILITIES = Object.keys(DEVICE_ACTION_POLICY) as DeviceCapability[];

/**
 * Capabilities whose Undo is proven (tracker WT-20f evidence, section 10.4). Edited only
 * in the PR that records that evidence; until then every `face*` capability needs a PIN.
 */
export const UNDO_PROVEN: ReadonlySet<DeviceCapability> = new Set<DeviceCapability>([
  // Chores (F4a): tests/server/device-chores-undo.test.ts, the seven cases of 10.4.
  'chores.complete',
  'chores.complete.undo',
  'chores.take',
  'chores.take.undo',
  // Chore steps (CH3-1): tests/server/device-chore-steps-undo.test.ts, the seven cases of 10.4
  // for chores.steps.tick (ticking and unticking).
  'chores.steps.tick',
  'chores.steps.tick.undo',
  // Adding a one-time chore (CH3-7): tests/server/device-chore-create-undo.test.ts, the seven
  // cases of 10.4 for chores.create.
  'chores.create',
  'chores.create.undo',
  // Pets feeding and care (F4b-1): tests/server/device-pets-undo.test.ts, the seven cases of
  // 10.4 for pets.feed (live and backdated within 12 hours) and pets.care.add.
  'pets.feed',
  'pets.feed.backdated',
  'pets.feed.undo',
  'pets.care.add',
  'pets.care.undo',
  // Doses, behaviour notes and weights (F4b-2): tests/server/device-pets-records.test.ts, the
  // seven cases of 10.4 for pets.dose.give (live and backdated within 12 hours),
  // pets.note.add and pets.weight.add. Doses older than 12 hours stay PIN-level (JC-27).
  'pets.dose.give',
  'pets.dose.undo',
  'pets.note.add',
  'pets.note.undo',
  'pets.weight.add',
  'pets.weight.undo',
  // Maintenance (M8a): tests/server/device-maintenance-undo.test.ts, the seven cases of 10.4
  // for maintenance.complete, maintenance.log and maintenance.snooze.
  'maintenance.complete',
  'maintenance.complete.undo',
  'maintenance.log',
  'maintenance.log.undo',
  'maintenance.snooze',
  'maintenance.snooze.undo',
  // Shopping on tablets: tests/server/device-shopping-undo.test.ts, the seven cases of 10.4
  // for shopping.add (created and merged items) and shopping.tick.
  'shopping.add',
  'shopping.add.undo',
  'shopping.tick',
  'shopping.tick.undo',
  // The cart and the item sheet (SH3-7, SH3-8): tests/server/device-cart-undo.test.ts, the seven
  // cases of 10.4 for Not bought, an edit, Remove and Put away (& clear).
  'shopping.untick',
  'shopping.untick.undo',
  'shopping.editItem',
  'shopping.editItem.undo',
  'shopping.remove',
  'shopping.remove.undo',
  'shopping.putAway',
  'shopping.putAway.undo',
  // The pantry on tablets (BL-20): tests/server/device-pantry-undo.test.ts, the seven cases of
  // 10.4 for pantry.useUp and pantry.restock (an added package and a created batch). The scan
  // card's Put in pantry and Add to list (SH3-22), recorded as pantry.restock and shopping.add
  // with "Remember this barcode" in the same transaction: tests/server/scanner-card-ops.test.ts
  // (Undo takes back the stock and the product it created, keeps a product used or corrected
  // since, is refused after a later change, by another person and after the window).
  'pantry.useUp',
  'pantry.useUp.undo',
  'pantry.restock',
  'pantry.restock.undo',
  // The tablet's Pantry view (SH3-1, SH3-9): tests/server/device-pantry-view-undo.test.ts, the
  // seven cases of 10.4 for pantry.outOf and pantry.discard (every emptied batch back, all or
  // nothing), and for Used one and +1 on a chosen batch (recorded as pantry.useUp and
  // pantry.restock, the Undo above unchanged).
  'pantry.outOf',
  'pantry.outOf.undo',
  'pantry.discard',
  'pantry.discard.undo',
]);

export const isDeviceCapability = (value: unknown): value is DeviceCapability =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(DEVICE_ACTION_POLICY, value);

export const policyOf = (capability: DeviceCapability): DeviceCapabilityPolicy => DEVICE_ACTION_POLICY[capability];

/**
 * Whether someone with these permissions may use a capability (8.4 step 8): one of
 * `permissions` (none listed: no permission check) and every one of `permissionsAll`.
 * The gate decides with it; the tablet offers a face only what it allows.
 */
export const policyPermits = (
  policy: Pick<DeviceCapabilityPolicy, 'permissions' | 'permissionsAll' | 'roles'>,
  has: (permission: HouseholdPermission) => boolean,
  role?: HouseholdRole | null,
): boolean =>
  (!policy.permissions || policy.permissions.some(has)) && (!policy.permissionsAll || policy.permissionsAll.every(has))
  && (!policy.roles || (Boolean(role) && policy.roles.includes(role as HouseholdRole)));

/** An Undo capability (`….undo`): it takes the original action's opId. */
export const isUndoCapability = (capability: DeviceCapability): boolean => capability.endsWith('.undo');

/**
 * What each Undo capability reverses: an explicit list (never a name prefix), backdated
 * variants included. An Undo against a ledger entry of any other capability is a
 * `conflict` (so `pets.note.undo` can never reverse a note pin, unpin, edit or delete).
 */
export const UNDO_OF = {
  'pets.feed.undo': ['pets.feed', 'pets.feed.backdated', 'pets.feed.backdated.old'],
  'pets.dose.undo': ['pets.dose.give', 'pets.dose.give.old'],
  'pets.care.undo': ['pets.care.add'],
  'pets.note.undo': ['pets.note.add'],
  'pets.weight.undo': ['pets.weight.add'],
  'chores.complete.undo': ['chores.complete'],
  'chores.take.undo': ['chores.take'],
  'chores.steps.tick.undo': ['chores.steps.tick'],
  'chores.create.undo': ['chores.create'],
  'maintenance.complete.undo': ['maintenance.complete'],
  'maintenance.log.undo': ['maintenance.log'],
  'maintenance.snooze.undo': ['maintenance.snooze'],
  'shopping.add.undo': ['shopping.add'],
  'shopping.tick.undo': ['shopping.tick'],
  'shopping.untick.undo': ['shopping.untick'],
  'shopping.editItem.undo': ['shopping.editItem'],
  'shopping.remove.undo': ['shopping.remove'],
  'shopping.putAway.undo': ['shopping.putAway'],
  'pantry.useUp.undo': ['pantry.useUp'],
  'pantry.restock.undo': ['pantry.restock'],
  'pantry.outOf.undo': ['pantry.outOf'],
  'pantry.discard.undo': ['pantry.discard'],
  'notifications.dismiss.undo': ['notifications.dismiss'],
} as const satisfies Partial<Record<DeviceCapability, readonly DeviceCapability[]>>;

/** Does this Undo capability reverse an action recorded with `forward`? */
export const undoAccepts = (undo: string, forward: string): boolean => {
  const targets = (UNDO_OF as Record<string, readonly string[]>)[undo];
  return Object.prototype.hasOwnProperty.call(UNDO_OF, undo) && Boolean(targets?.includes(forward));
};

/** Mutating face/PIN capabilities carry a client opId (section 10); read-only ones do not. */
export const requiresOpId = (capability: DeviceCapability): boolean => {
  const policy = policyOf(capability);
  // A read-only capability writes no ledger entry, so it takes no opId; nor does a staged upload
  // (SH3-23: its upload id is its retry key, and the card action that takes it has the opId), nor
  // an AI request (OD-5: what it prepares is written by an ordinary capability with its own opId).
  if (policy.readOnly || policy.staged || policy.ai) return false;
  return policy.levelClass === 'face' || policy.levelClass === 'pin';
};

/** Backdated feeds and doses: face* within the last 12 hours, PIN when older (JC-27). */
export const BACKDATED_FACE_WINDOW_MS = 12 * 60 * 60 * 1000;

export const backdatedCapability = (
  kind: 'feed' | 'dose',
  at: Date,
  now: Date,
): 'pets.feed.backdated' | 'pets.feed.backdated.old' | 'pets.dose.give' | 'pets.dose.give.old' => {
  const old = now.getTime() - at.getTime() > BACKDATED_FACE_WINDOW_MS;
  if (kind === 'feed') return old ? 'pets.feed.backdated.old' : 'pets.feed.backdated';
  return old ? 'pets.dose.give.old' : 'pets.dose.give';
};

/**
 * The capability of one tablet feed press, decided by the server from the feeding's
 * effective time (JC-27, review S1): the chosen time of a backdated feed; else, for a
 * replay from the offline queue, the queue entry's time (`queuedAt`, already bounded by the
 * caller to the gate's 24-hour limit and to the server clock); else it is live
 * (`pets.feed`). More than 12 hours before the server clock is `pets.feed.backdated.old`
 * (PIN, not queueable), so a queued entry older than 12 hours is refused at face level.
 * A retry whose opId is already applied keeps its recorded capability (FEED_CAPABILITIES,
 * the gate's `replayFamily`), so crossing the line between attempts never changes the answer.
 */
export const feedCapability = (
  input: { backdatedAt: Date | null; queuedAt: Date | null },
  now: Date,
): 'pets.feed' | 'pets.feed.backdated' | 'pets.feed.backdated.old' => {
  if (input.backdatedAt) return backdatedCapability('feed', input.backdatedAt, now) as 'pets.feed.backdated' | 'pets.feed.backdated.old';
  if (input.queuedAt && now.getTime() - input.queuedAt.getTime() > BACKDATED_FACE_WINDOW_MS) return 'pets.feed.backdated.old';
  return 'pets.feed';
};

/** One feed press under any of its capabilities (a replay of an applied opId keeps the recorded one). */
export const FEED_CAPABILITIES: readonly DeviceCapability[] = UNDO_OF['pets.feed.undo'];

/**
 * The capability of one tablet Give dose press, as `feedCapability` (F4b-2 review S1): the
 * dose's effective time decides, the chosen given-at time, else a queued replay's queue time
 * (bounded by the caller to the gate's 24 hours and the server clock); more than 12 hours
 * before the server clock is `pets.dose.give.old` (PIN, not queueable).
 */
export const doseCapability = (
  input: { givenAt: Date | null; queuedAt: Date | null },
  now: Date,
): 'pets.dose.give' | 'pets.dose.give.old' => {
  const at = input.givenAt ?? input.queuedAt;
  return at ? (backdatedCapability('dose', at, now) as 'pets.dose.give' | 'pets.dose.give.old') : 'pets.dose.give';
};

/** One dose press under either capability (review S2: a retry across the 12-hour line keeps the recorded one). */
export const DOSE_CAPABILITIES: readonly DeviceCapability[] = UNDO_OF['pets.dose.undo'];

export type RequiredLevel = 'device' | 'face' | 'pin' | 'admin-pin' | 'not_on_tablets' | 'never';

/**
 * The level an action needs right now (8.4 step 9): the class, with `face*` raised to
 * `pin` until its Undo is proven, and points actions raised to `pin` when the household
 * setting asks for it (Everyone; Kids only = every member with the Child role, D-T10).
 */
export const requiredLevel = (
  capability: DeviceCapability,
  context: { pointsPin: PointsPinPolicy; actorRole: HouseholdRole | null },
  undoProven: ReadonlySet<DeviceCapability> = UNDO_PROVEN,
): RequiredLevel => {
  const policy = policyOf(capability);
  const own = ownLevel(capability, policy, context, undoProven);
  // OD-5: an AI capability never needs less than the button it completes or prepares.
  const underlying = policy.ai?.underlying;
  return underlying && isDeviceCapability(underlying) && underlying !== capability
    ? stricterLevel(own, requiredLevel(underlying, context, undoProven))
    : own;
};

const ownLevel = (
  capability: DeviceCapability,
  policy: DeviceCapabilityPolicy,
  context: { pointsPin: PointsPinPolicy; actorRole: HouseholdRole | null },
  undoProven: ReadonlySet<DeviceCapability>,
): RequiredLevel => {
  if (policy.levelClass !== 'face') return policy.levelClass;
  if (policy.faceNeedsUndoProof && !undoProven.has(capability)) return 'pin';
  if (policy.points && (context.pointsPin === 'everyone' || (context.pointsPin === 'kids' && context.actorRole === 'child'))) return 'pin';
  return 'face';
};

/** From least to most: what a tablet must establish before the action runs (refusals last). */
const LEVEL_ORDER: readonly RequiredLevel[] = ['device', 'face', 'pin', 'admin-pin', 'not_on_tablets', 'never'];

/** The stricter of two levels (OD-5: AI is never a shortcut around authorization). */
export const stricterLevel = (a: RequiredLevel, b: RequiredLevel): RequiredLevel =>
  (LEVEL_ORDER.indexOf(a) >= LEVEL_ORDER.indexOf(b) ? a : b);

/** Why a device action was refused (section 8.5). */
export type DeviceRefusal =
  | 'unauthenticated'
  | 'device_revoked'
  | 'not_a_device'
  | 'wrong_household'
  | 'household_deleting'
  | 'section_off'
  /** Retryable: the server flag is off or a verifier/backend outage (F1). Never ends the session. */
  | 'unavailable'
  /** Permanent: the capability is not offered on tablets (class not_on_tablets or never). */
  | 'not_on_tablets'
  | 'unclassified'
  | 'actor_required'
  | 'actor_not_member'
  | 'actor_inactive'
  | 'actor_guest'
  | 'forbidden'
  | 'admin_pin_required'
  | 'no_pin_set'
  | 'pin_required'
  | 'pin_fresh_required'
  | 'pin_session_invalid'
  | 'pin_wrong'
  | 'pin_locked'
  | 'pin_locked_member'
  | 'pin_unavailable'
  | 'changed_since'
  | 'undo_expired'
  | 'already_undone'
  | 'not_undoable'
  | 'stale_intent'
  | 'rate_limited'
  | 'busy'
  | 'invalid_input'
  | 'conflict'
  | 'failed';

/** What the tablet does with a refusal: a message, the revocation flow, "Who's here?", the PIN pad, nothing, or the queue notice. */
export type DeviceRefusalResponse =
  | { kind: 'revoked'; message: string }
  | { kind: 'message'; message: string; leaveSection?: true; clearFace?: true; /** Worth trying again later (never ends the session). */ retry?: true }
  | { kind: 'who' }
  | { kind: 'pin-pad'; message?: string }
  | { kind: 'silent' }
  | { kind: 'queue' };

/**
 * Tablet copy for a refusal (section 8.5). `name` is the selected member's name;
 * `kid` marks a child (their "no PIN" message asks a parent).
 */
export const deviceRefusalResponse = (
  code: DeviceRefusal,
  context: { name?: string; kid?: boolean; retryAfterSec?: number } = {},
): DeviceRefusalResponse => {
  const name = context.name?.trim() || 'This person';
  switch (code) {
    case 'unauthenticated':
    case 'device_revoked':
    case 'not_a_device':
    case 'wrong_household':
      return { kind: 'revoked', message: 'This tablet was removed.' };
    case 'household_deleting':
      return { kind: 'revoked', message: 'This household is being deleted.' };
    case 'section_off':
      return { kind: 'message', message: "That isn't available on this tablet.", leaveSection: true };
    case 'not_on_tablets':
    case 'unclassified':
      return { kind: 'message', message: "That isn't available on wall tablets yet. Use your phone." };
    case 'unavailable':
      return { kind: 'message', message: "Can't reach HomeHub right now. Try again in a moment.", retry: true };
    case 'actor_required':
      return { kind: 'who' };
    case 'actor_not_member':
    case 'actor_inactive':
    case 'actor_guest':
      return { kind: 'message', message: `${name} can't do that from this tablet any more.`, clearFace: true };
    case 'forbidden':
      return { kind: 'message', message: `${name}'s role doesn't allow that.` };
    case 'admin_pin_required':
      return { kind: 'message', message: 'An owner or admin PIN is needed.' };
    case 'no_pin_set':
      return { kind: 'message', message: context.kid ? `${name} needs a PIN first. Ask a parent to set one.` : `${name} needs a PIN first. Set one from your phone in Profile.` };
    case 'pin_required':
    case 'pin_fresh_required':
      return { kind: 'pin-pad' };
    case 'pin_session_invalid':
      return { kind: 'pin-pad', message: 'Enter your PIN again.' };
    case 'pin_wrong':
      return { kind: 'message', message: "That PIN isn't right." };
    case 'pin_locked': {
      const minutes = Math.max(1, Math.ceil((context.retryAfterSec ?? 60) / 60));
      return { kind: 'message', message: `Too many tries. Try again in ${minutes} min.` };
    }
    case 'pin_locked_member':
      return { kind: 'message', message: 'PIN locked. An owner or admin can unlock it from their phone.' };
    case 'pin_unavailable':
      return { kind: 'message', message: "PINs aren't working right now. Try again later." };
    case 'changed_since':
    case 'not_undoable':
      return { kind: 'message', message: "That changed since, so it can't be undone here." };
    case 'undo_expired':
      return { kind: 'message', message: 'Too late to undo.' };
    case 'already_undone':
      return { kind: 'silent' };
    case 'stale_intent':
      return { kind: 'queue' };
    case 'rate_limited':
    case 'busy':
      return { kind: 'message', message: 'One moment, try again.', retry: true };
    case 'invalid_input':
    case 'conflict':
    case 'failed':
    default:
      return { kind: 'message', message: "Couldn't save. Try again." };
  }
};

/**
 * Said at once when the person chosen for a PIN-level action has no tablet PIN (emulator
 * evidence D6), instead of a PIN pad that can only refuse; the tablet then offers choosing
 * someone else.
 */
export const noTabletPinMessage = (name: string): string => `${name.trim() || 'This person'} has no tablet PIN. An adult can set one in Household > Members.`;
