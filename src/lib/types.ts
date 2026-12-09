import type { ProfileAppearance } from './theme/appearance';









export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue };

export type RecurrenceFrequency = 'daily' | 'weekly' | 'biweekly' | 'monthly';

export type MonthlyRecurrenceMode = 'dayOfMonth' | 'nthWeekday';

export type MonthlyNthWeekday = {
  week: 1 | 2 | 3 | 4;
  dayOfWeek: number; // 0 for Sunday, 1 for Monday, etc.
};

export type Recurrence = {
  frequency: RecurrenceFrequency;
  interval: number; // e.g., every 1 week, every 2 weeks
  /** Legacy copy of the assignee's email on older templates; never written since member privacy release C. */
  assignedToEmail?: string;
  startDate?: string; // yyyy-MM-dd anchor date for interval-based schedules
  /** yyyy-MM-dd last day it repeats (inclusive); none repeats for good (CH-10). */
  endDate?: string;
  dailyOptions?: {
    excludeWeekends: boolean;
  };
  weeklyOptions?: {
    daysOfWeek: number[]; // 0 for Sunday, 1 for Monday, etc.
  };
  monthlyOptions?: {
    mode?: MonthlyRecurrenceMode;
    dayOfMonth?: number; // 1-28
    nthWeekday?: MonthlyNthWeekday;
  };
};


export type Pet = {
  id: string; // Document ID
  name: string;
  type: 'Dog' | 'Cat' | 'Other';
  photoUrl: string;
  dataAiHint: string;
  foodSchedule: string;
};

export type FeedingLog = {
  id: string;
  date: Date;
  cups: number;
  foodType: 'Dry' | 'Wet' | 'Mix';
  foodAmountType: 'Cups' | 'Cans' | 'Scoops' | 'Other';
  comments: string;
  ampm: 'AM' | 'PM';
}

export type MedicationLog = {
  id: string;
  date: string; // ISO string
  medication: string;
  dosage: string;
  notes: string;
}

export type CareLog = {
  id:string;
  date: string; // ISO string
  activity: string;
  notes: string;
}

export type ShoppingListType = 'Grocery' | 'Auto' | 'Hardware' | 'Pets' | 'Custom';

export type ShoppingList = {
    id: string; // a slug of the name
    name: string;
    description: string;
    icon: string; // Lucide icon name
    type: ShoppingListType;
    color?: string; // Hex color code
    /** The store whose aisle order the open list follows (`stores/{storeId}`); null or absent: the list's own order. */
    storeId?: string | null;
    /** Who created the list (the signed-in uid at creation). Absent on lists made by older clients. */
    createdByUid?: string;
};

/**
 * A store the household shops at (`households/{householdId}/stores/{storeId}`),
 * with the order its aisles are walked in (category names, at most 200). Lists
 * that name it in `storeId` group their needed items in this order.
 */
export type ShoppingStore = {
    id: string;
    name: string;
    aisleOrder: string[];
    createdByUid?: string;
    updatedAt?: unknown;
};

export type ShoppingListItem = {
  id:string;
  name: string;
  quantity: number;
  category: ShoppingListCategory;
  createdAt: Date;
  status: 'needed' | 'purchased';
  imageUrl?: string;
  barcode?: string;
  /** Link saved with an item shared into HomeHub (recipe or product page). http(s) only. */
  sourceUrl?: string;
  /** Normalized name (`itemNameKey`), written on new items (SH-28a). */
  nameKey?: string;
  /** Who added the item (the signed-in uid at creation; immutable). Shown on rows from S3. */
  addedByUid?: string;
  /** Who restored the item with Undo after a delete (the writer of that re-create); `addedByUid` stays the original adder. */
  restoredByUid?: string;
  /** Where `category` came from (QA-6): manual, remembered, local, ai, fallback or pending. */
  categorySource?: 'manual' | 'remembered' | 'local' | 'ai' | 'fallback' | 'pending';
  /** Package size of a scanned product ("450" of 450 g); never the quantity (BL-1). */
  size?: number;
  /** Unit of `size` ("g", "fl oz"). */
  sizeUnit?: string;
  /** Containers in one package ("3 x 150 g" is 3 of 150 g), with `size` one container's; never the quantity (SH3-22). */
  packCount?: number;
  /**
   * The package as written when no structured size can hold it ("100 cups", "Pack of 5000"),
   * at most 80 characters, with `packageUnresolved: true`; never the quantity (SH3-22).
   */
  packageText?: string;
  /** Marks `packageText` as a package size the structured fields could not represent. */
  packageUnresolved?: true;
  /** Who ticked it (the writer's uid) and when (server time); cleared by an un-tick or Undo (S3). */
  purchasedByUid?: string | null;
  purchasedAt?: unknown;
  /** Fresh id of the latest tick; its Undo must name it (`undoOpId`), so a newer tick by anyone wins. */
  purchaseOpId?: string;
  /** The `purchaseOpId` an Undo reversed (rules: only while it is still the current purchase). */
  undoOpId?: string;
  /** Id of the Undo-after-delete that re-created this item (rules: create only). */
  /** When that restore was written (server time; rules: create only, so a replayed restore is refused). */
  restoredAt?: unknown;
  /** When an addition was last merged into it (a raised quantity, SH3-15). */
  mergedAt?: unknown;
  restoreOpId?: string;
  /** Who last edited it in the item sheet (the writer's uid) and when (server time) (SH-8a/b). */
  editedByUid?: string;
  editedAt?: unknown;
  /** Server-only (S5): when a "Put away" trip credited this purchase to the pantry, and that trip's id. */
  pantryCreditedAt?: unknown;
  creditTripId?: string;
  /**
   * Client only, never stored: the Shopping page shows a change of this person's that is not on
   * the server yet (a tick, edit or add waiting in the personal queue; src/lib/shopping/pending-ops.ts).
   */
  pendingSync?: true;
  /** Client only (EH-23): a row this page shows for an add not on the server yet (`isPendingRow`). */
  pendingRow?: true;
};

export type ShoppingListCategory = string;

export type PantryItemUnit = 
  | 'g' | 'kg' | 'oz' | 'lbs' // Weight
  | 'ml' | 'L' | 'fl oz' // Volume
  | 'items' | 'cans' | 'bottles' | 'pieces' | 'slices'; // Count


export const pantryItemUnitCategories = {
  'Weight': ['g', 'kg', 'oz', 'lbs'],
  'Volume': ['ml', 'L', 'fl oz'],
  'Count': ['items', 'cans', 'bottles', 'pieces', 'slices'],
} as const;

export type PantryItemLocation = 'Pantry' | 'Fridge' | 'Freezer';

/**
 * A stored pantry document (`households/{h}/pantry-inventory/{id}`), one per
 * batch in Pantry v2. Documents written before v2 carry only `name`, `quantity`,
 * `unit`, `location` and an ISO `expiryDate`; read any document through
 * `readPantryBatch` (src/lib/shopping/pantry-batches.ts), never these fields directly.
 */
export type PantryItem = {
  id: string;
  name: string;
  /** Legacy amount, still dual-written: packages for counted units, the package size for measured ones. */
  quantity?: number;
  unit: PantryItemUnit;
  location: PantryItemLocation;
  /** v2: `yyyy-MM-dd` in the household zone; legacy documents hold an ISO instant of local midnight. */
  expiryDate?: string | null;
  nameKey?: string;
  /** v2: number of packages (0..10000); 0 means used up. */
  packages?: number;
  /** v2: size of one package in `unit`, or null. */
  packageSize?: number | null;
  /** The scanned package as written when it was not understood ("100 cups"), with `packageUnresolved: true` (SH3-22). */
  packageText?: string;
  packageUnresolved?: true;
  barcode?: string | null;
  addedByUid?: string;
  updatedByUid?: string;
  updatedAt?: unknown;
  schemaVersion?: number;
};

export type HomeAssetCategory =
  | 'HVAC'
  | 'Appliance'
  | 'Plumbing'
  | 'Electrical'
  | 'Network'
  | 'Smart Home'
  | 'Lawn / Outdoor'
  | 'Tool'
  | 'Other';

export type HomeAssetStatus = 'active' | 'needs_attention' | 'retired';

export type MaintenanceScheduleMode = 'scheduled' | 'checklist';

/** 'completion' (default): next due = completion + interval. 'calendar': next due keeps the schedule's calendar day. */
export type MaintenanceScheduleAnchor = 'completion' | 'calendar';

export type HomeAssetSchedule = {
  /** Set by Snooze to the due date it moved to; quiets the push until then (see functions/src/shared/maintenance-reminders.ts). */
  snoozedUntil?: string;
  /** The due day the snooze moved away from (exact cycle for calendar anchoring; see functions/src/shared/maintenance-schedule.ts). */
  snoozedFrom?: string;
  id?: string;
  mode?: MaintenanceScheduleMode;
  scheduleName?: string;
  frequencyType?: 'days' | 'weeks' | 'months' | 'years';
  intervalValue?: number;
  lastCompletedDate?: string;
  nextDueDate?: string;
  /** How completion advances the due date; absent = 'completion' (see functions/src/shared/maintenance-schedule.ts). */
  anchor?: MaintenanceScheduleAnchor;
  /** Calendar anchor month (1-12), e.g. 10 for gutters every October. */
  anchorMonth?: number;
  /** Calendar anchor day of month (1-31, clamped to short months). */
  anchorDay?: number;
  /** Written only by the server's completion (src/lib/server/maintenance-operations.ts). */
  lastCompletion?: MaintenanceLastCompletion;
};

/** Who completed which cycle of a schedule, and when (M1; server-written). */
export type MaintenanceLastCompletion = {
  opId: string;
  byUid: string;
  byName: string;
  completedDate: string;
  at: string;
  cycle: { nextDueDate: string | null; nextDueMileage: number | null 
  /** Set when an edit explicitly replaced the due cycle (the marker no longer covers it). */
  replaced?: true;
};
};

export type HomeAsset = {
  id: string;
  householdId: string;
  name: string;
  category: HomeAssetCategory;
  location?: string;
  brand?: string;
  model?: string;
  serialNumber?: string;
  purchaseDate?: string;
  purchasePrice?: number;
  warrantyExpiration?: string;
  warrantyProvider?: string;
  /** A lifetime warranty: no expiry reminders; the warranty ring reads "Lifetime". */
  warrantyLifetime?: boolean;
  status: HomeAssetStatus;
  notes?: string;
  schedules?: HomeAssetSchedule[];
  createdAt: string;
  updatedAt: string;
};

export type VehicleStatus = 'active' | 'needs_attention' | 'retired' | 'sold';

export type VehicleServiceSchedule = {
  /** Set by Snooze to the due date it moved to; quiets the push until then (see functions/src/shared/maintenance-reminders.ts). */
  snoozedUntil?: string;
  /** The due day the snooze moved away from (exact cycle for calendar anchoring; see functions/src/shared/maintenance-schedule.ts). */
  snoozedFrom?: string;
  id?: string;
  mode?: MaintenanceScheduleMode;
  serviceName?: string;
  intervalMiles?: number;
  intervalMonths?: number;
  lastCompletedMileage?: number;
  lastCompletedDate?: string;
  nextDueMileage?: number;
  nextDueDate?: string;
  /** How completion advances the due date; absent = 'completion'. */
  anchor?: MaintenanceScheduleAnchor;
  anchorMonth?: number;
  anchorDay?: number;
  /** Written only by the server's completion. */
  lastCompletion?: MaintenanceLastCompletion;
};

export type Vehicle = {
  id: string;
  householdId: string;
  nickname: string;
  year?: number;
  make?: string;
  model?: string;
  trim?: string;
  vin?: string;
  licensePlate?: string;
  currentMileage?: number;
  /** Household day of the reading that set currentMileage (server-written). */
  mileageUpdatedAt?: string;
  purchaseDate?: string;
  purchasePrice?: number;
  insuranceProvider?: string;
  registrationExpiration?: string;
  inspectionExpiration?: string;
  status: VehicleStatus;
  notes?: string;
  serviceSchedules?: VehicleServiceSchedule[];
  createdAt: string;
  updatedAt: string;
};

export type MaintenanceTargetType = 'home_asset' | 'vehicle' | 'general';

export type MaintenanceLogType =
  | 'repair'
  | 'routine'
  | 'inspection'
  | 'cleaning'
  | 'replacement'
  | 'issue'
  | 'other';

export type MaintenanceLog = {
  id: string;
  householdId?: string;
  targetType?: MaintenanceTargetType;
  assetId?: string;
  vehicleId?: string;
  formerTargetType?: Exclude<MaintenanceTargetType, 'general'>;
  formerTargetName?: string;
  title?: string;
  item?: string; // Legacy maintenance logs used item instead of title.
  date: string;
  type?: MaintenanceLogType;
  notes?: string;
  cost?: number;
  partsUsed?: string;
  serviceProvider?: string;
  mileage?: number;
  createdAt?: string;
  updatedAt?: string;
  summary?: string;
  /**
   * Server-written with `summary` by the AI summary action (MA-11d): a hash of the notes the
   * summary was made from (`notesHash` in src/lib/maintenance/summary.ts), the model, and when.
   * The stored summary is shown only while the notes still hash to `summaryNotesHash`.
   */
  summaryNotesHash?: string;
  summaryModel?: string;
  summaryAt?: string;
  receiptUrl?: string;
  /** Server-written (M1): who saved or completed it, never an email. */
  doneByUid?: string;
  doneByName?: string;
  /** Server time the log was written (a Firestore Timestamp). */
  createdAtServer?: unknown;
  /** The op id of the request that wrote it. */
  opId?: string;
  /** On a completion's log: what the completion changed (see maintenance-operations.ts). */
  completion?: {
    scheduleId: string;
    ownerType: 'home_asset' | 'vehicle';
    ownerId: string;
    cycle: { nextDueDate: string | null; nextDueMileage: number | null };
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  };
};

export type MaintenanceAttachmentTargetType = 'home_asset' | 'vehicle' | 'maintenance_log';

export type MaintenanceAttachmentCategory =
  | 'photo'
  | 'receipt'
  | 'manual'
  | 'warranty_document'
  | 'invoice'
  | 'other';

export type MaintenanceAttachment = {
  id: string;
  householdId: string;
  targetType: MaintenanceAttachmentTargetType;
  targetId: string;
  category: MaintenanceAttachmentCategory;
  fileName: string;
  filePath: string;
  downloadUrl?: string;
  contentType?: string;
  size?: number;
  uploadedByUid?: string;
  uploadedByName?: string;
  createdAt: string;
  /** Resized display copy (longer edge 1024 px, JPEG) of an image, in the same folder (MA-25d). */
  displayPath?: string;
  displayUrl?: string;
  /** Thumbnail (longer edge 256 px, JPEG) of an image, in the same folder. */
  thumbnailPath?: string;
  thumbnailUrl?: string;
};

export type Room = {
    id: string;
    name: string;
    icon: string;
}

export type ChoreTemplate = {
    id: string;
    task: string;
    roomIds?: string[];
    notes?: string;
    subTasks?: string[];
    recurrence?: Recurrence | null;
    /** Assignee's Auth uid, the only assignee field written since member privacy release C (functions/src/shared/assignee.ts). */
    assignedToUid?: string | null;
    /** Legacy assignee email on older templates; read as a fallback, never written. */
    assignedToEmail?: string | null;
    /** Occurrence keys of days deleted on purpose; upkeep and the calendar skip them (CH-3, functions/src/shared/skips.ts). */
    skippedOccurrences?: string[];
    /** Rotation (CH-28): member uids taking turns, in order (functions/src/shared/rotation.ts). */
    rotation?: string[];
    /** Day the rotation counts its turns from (the first person does that day's occurrence). */
    rotationStart?: string;
    /** Who created it (CH-24): set by the client on create (rules: the writer), never changed. Older templates have none. */
    createdByUid?: string;
    /** CH-30: kids send a photo for this chore and a parent approves it (src/lib/chores/proof.ts). */
    requiresPhoto?: boolean;
}

export type Chore = {
  id: string;
  task: string;
  /** Assignee's Auth uid ("" when unassigned); very old chores have only the email. Read through functions/src/shared/assignee.ts. */
  assignedToUid?: string;
  /** Legacy assignee key on older chores; read as a fallback, never written since member privacy release C. */
  assignedToEmail?: string;
  assignedToDisplayName?: string;
  dueDate: string;
  isCompleted: boolean;
  completedAt?: string | null; // ISO String for when the chore was marked as complete
  notes?: string;
  subTasks?: string[];
  completedSubTasks?: string[];
  templateId?: string; // Present for chores created from reusable templates.
  sourceType?: 'template' | 'temporary';
  originalDueDate: string; // To identify which instance of a recurring chore this is
  roomIds?: string[];
  /** Generated chores: "templateId|roomId|day", fixed at generation (CH-3). Server-written. */
  occurrenceKey?: string;
  /** Who completed it (D-7), written only by the completion server action. */
  completedByUid?: string | null;
  completedByEmail?: string | null;
  completedByName?: string | null;
  /** Random id of the current completion; Undo succeeds only while it still matches. */
  completionId?: string | null;
  /** Who added a one-time chore (rules: the writer, immutable). CH-20: your own earn no points; CH-24: its creator may remove it while it is open. Generated days have none. */
  createdByUid?: string;
  /** CH3-7: added at face level on a wall tablet; nobody earns points for it until an adult gives it points on a phone. Server-written only. */
  noReward?: boolean;
  /** CH-30: a kid's photo waiting for approval (or sent back); server-written. Read with `readProof`. */
  proof?: unknown;
};

export type UserRole = 'owner' | 'admin' | 'member' | 'child' | 'guest' | 'newuser' | 'super-admin' | 'user';

export type HouseholdRole = 'owner' | 'admin' | 'member' | 'child' | 'guest' | 'newuser';

export type HouseholdPermission =
  | 'household.view'
  | 'household.manageMembers'
  | 'household.manageInvites'
  | 'household.manageRoles'
  | 'household.delete'
  | 'household.transferOwnership'
  | 'chores.view'
  | 'chores.complete'
  | 'chores.create'
  | 'chores.edit'
  | 'chores.delete'
  | 'chores.assign'
  | 'shopping.view'
  | 'shopping.edit'
  | 'shopping.delete'
  | 'pets.view'
  | 'pets.addLogs'
  | 'pets.editProfiles'
  | 'pets.deleteLogs'
  | 'maintenance.view'
  | 'maintenance.createLogs'
  | 'maintenance.edit'
  | 'maintenance.delete'
  | 'automation.view'
  | 'automation.control'
  | 'automation.manage'
  | 'notifications.view'
  | 'notifications.dismiss';

export type PermissionOverrides = Partial<Record<HouseholdPermission, boolean>>;

// 'deleting': the household is being deleted; rules grant nothing to non-active members.
/**
 * `expired` is never stored: the server and the client derive it for a record whose guest
 * pass (`accessUntil`) has ended (HO-14), which then counts as inactive everywhere.
 */
export type HouseholdMemberStatus = 'active' | 'pending' | 'deleting' | 'expired';

export type HouseholdMember = {
  uid: string;
  /**
   * Not stored on membership records: the email lives in the protected contact
   * document (`members/{uid}/private/contact`). Filled in for member managers from
   * that document and for the viewer's own record; older records may still carry it
   * until scripts/ops/scrub-member-emails.mjs removes it.
   */
  email?: string;
  displayName?: string;
  avatarUrl?: string | null;
  role: HouseholdRole;
  status: HouseholdMemberStatus;
  inviteCode?: string;
  permissions?: PermissionOverrides;
  joinedAt: string;
  /** Household name at the time of joining, so a pending person never needs the household document. */
  householdName?: string;
  lastActiveAt?: string;
  lastNewUserReminderAt?: string;
  /** Pending people only: the role their invite suggested (HO-16), a default for the approval banner. */
  suggestedRole?: HouseholdRole;
  approvedAt?: string;
  approvedByUid?: string;
  /**
   * `'identity'`: a kid profile with no sign-in (`members/kid_<id>`, role `child`, no
   * contact document, no Auth user; docs/modules/devices/README.md). Absent: an account.
   */
  kind?: 'account' | 'identity';
  createdByUid?: string;
  /**
   * Guest passes (HO-14, HO-24; `src/lib/guest-pass.ts`): when the pass ends (a Firestore
   * Timestamp; the client may hold it as one). Server-written; the rules treat the record
   * as inactive from then on.
   */
  accessUntil?: unknown;
  /** Pending people invited with a guest pass: its length in hours (4, 24 or 168), started at approval. */
  guestPassHours?: number;
  /** The colour slot (1-8) the member chose (PR-24); absent: automatic. Server-written. */
  color?: number;
  /** Opt-in birthday, month and day only (PR-25), typed by the member. Server-written. */
  birthday?: { month: number; day: number };
};

export type HomeAssistantCredentials = {
    url: string;
    accessToken: string;
};

export type BarcodeLibraryItem = {
  id: string; // barcode number
  name: string;
  imageUrl: string;
  imagePath?: string;
  createdAt: string; // ISO String
  /** Who saved the product (the writer of the create; immutable). Absent on older products. */
  createdByUid?: string;
  /** BL-22: allergens from Open Food Facts (plain English words) and Nutri-Score, when known. */
  allergens?: string[];
  nutriScore?: 'a' | 'b' | 'c' | 'd' | 'e';
  /** BL-23: how often a scan found this product (absent: never counted). */
  scanCount?: number;
  /** BL-23: the latest counted scan, as an ISO string (the page converts the stored timestamp). */
  lastScannedAt?: string;
  /** SH3-22: the scan card's product fields, when a card saved or corrected them. */
  brand?: string;
  variant?: string;
  packageText?: string;
  category?: string;
  location?: 'Pantry' | 'Fridge' | 'Freezer';
};


export type LegacyProfileTheme = {
  background?: string;
  accent?: string;
  backgroundHex?: string;
  accentHex?: string;
};

export type User = {
  uid: string; // From Firebase Auth
  email: string;
  /** What the dashboard greeting calls the person (PR-25): one word, up to 20 characters. */
  nickname?: string | null;
  /** Legacy: the browser's IANA zone, no longer written or read (reminders use the household's zone, D-6 / PR-5). */
  timeZone?: string;
  firstName: string;
  lastName: string;
  displayName: string;
  avatarUrl: string | null;
  role: UserRole;
  permissions?: PermissionOverrides;
  householdId: string | null;
  /**
   * Appearance (Profile → Appearance). Version 2 stores curated preset choices;
   * the legacy free-color shape `{ background, accent, backgroundHex, accentHex }`
   * may still exist on old profiles and is ignored.
   */
  theme?: ProfileAppearance | Partial<ProfileAppearance> | LegacyProfileTheme | null;
  choreSettings?: {
    reminderTime: string; // e.g. "17:00"
    reminderEnabled: boolean;
    /** Pushes about newly overdue chores (NO-4); absent means on. */
    overdueAlerts?: boolean;
  }
  /**
   * Legacy push tokens. New tokens live in `users/{email}/private/push`, which
   * only the owner can read; this field only shrinks until the migration empties it.
   */
  fcmTokens?: string[];
};

export type Household = {
    id: string;
    name: string;
    /** Legacy display data (never grants access); no longer written (member privacy release C), scrubbed by ops. */
    ownerEmail?: string;
    ownerUid?: string;
    /** Legacy display data (never grants access); no longer written (member privacy release C), scrubbed by ops. */
    memberEmails?: string[];
    /** ISO string; absent while pending (the person only knows the name). */
    createdAt?: string;
    inviteCode?: string;
    updatedAt?: string;
    /** Set when the owner starts deleting the household; data is frozen until removal finishes. */
    deletingAt?: unknown;
    deletingByUid?: string;
    /** IANA timezone used for reminders and recurring chores (default America/Chicago). */
    timeZone?: string;
    /** Wall-tablet policy (server-written; docs/modules/devices/README.md). Absent: points PIN off. */
    devicePolicy?: { pointsPin?: 'off' | 'kids' | 'everyone' };
    /** Household quiet hours ('HH:mm', household zone); wall tablets dim during them (server-written; docs/modules/devices/README.md). */
    quietHours?: { start: string; end: string } | null;
    /** Home Assistant is connected (server-written on connect, removed on disconnect; never the token). AU-6, AU-15. */
    homeAssistant?: { connected?: boolean } | null;
    /** First day of the week (CA-16): 0 Sunday, 1 Monday; absent = Monday. Owners and admins set it (`src/lib/chores/week-start.ts`). */
    weekStartsOn?: 0 | 1;
}

export type InviteCode = {
  id: string;
  code: string;
  householdId: string;
  householdName: string;
  createdByUid: string;
  createdByEmail: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  usedByUid?: string;
  usedAt?: string;
  maxUses?: number;
  useCount?: number;
  /** A role suggested to whoever approves (HO-16); server-written, never granted by itself. */
  suggestedRole?: HouseholdRole;
  /** A guest-pass invite (HO-14): hours of access from approval as Guest (4, 24 or 168). */
  guestPassHours?: number;
};

export type AuditLog = {
  id: string;
  actorUid?: string;
  actorEmail?: string;
  actorName?: string;
  action: string;
  targetUid?: string;
  targetEmail?: string;
  targetName?: string;
  createdAt: string;
  details?: Record<string, string | number | boolean | null>;
  /** Entries written for wall tablets (docs/modules/devices/README.md). */
  via?: string;
  deviceName?: string;
  level?: 'face' | 'pin' | 'device';
};

export type NotificationCategory =
  | 'chores'
  | 'pets'
  | 'shopping'
  | 'maintenance'
  | 'automation'
  | 'system'
  | 'general';

export type NotificationUserAction = {
  at: Date;
  uid?: string;
  email?: string;
  displayName?: string;
};

export type NotificationUserActionMap = Record<string, NotificationUserAction>;

export type Notification = {
  id: string;
  householdId: string;
  category: NotificationCategory;
  title?: string;
  message: string;
  createdAt: Date;
  /** First written (upkeep refreshes move createdAt, not this); absent when equal to createdAt. */
  firstCreatedAt?: Date;
  expiresAt: Date;
  deepLink?: string;
  href?: string;
  sourceType?: string;
  sourceId?: string;
  stateKey?: string;
  targetUserUid?: string;
  targetUserEmail?: string;
  /** Who it is for: `[uid]` or `['*']`; absent on documents written before the field existed. */
  audience?: string[];
  readBy: NotificationUserActionMap;
  dismissedBy: NotificationUserActionMap;
  resolvedAt?: Date;
  resolvedBy?: NotificationUserAction;
  isRead?: boolean;
};

export type HomeAssistantEntity = {
    entity_id: string;
    state: string;
    attributes: {
        friendly_name?: string;
        [key: string]: JsonValue | undefined;
    }
}
