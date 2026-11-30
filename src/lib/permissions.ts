import type {
  HouseholdMember,
  HouseholdPermission,
  HouseholdRole,
  PermissionOverrides,
  UserRole,
} from '@/lib/types';
import { memberIsCurrent } from '@/lib/guest-pass';

/**
 * The Pets permissions, named once (R5): the rules' pet-log clauses, the personal UI's
 * gates and the wall tablet's device actions (`src/lib/devices/action-policy.ts`, checked by
 * the server gate) all use these, so a tablet is never looser than a phone.
 * `tests/unit/devices-pets.test.ts` checks the rules use the same names.
 */
export const PET_PERMISSIONS = {
  addLogs: 'pets.addLogs',
  deleteLogs: 'pets.deleteLogs',
  editProfiles: 'pets.editProfiles',
} as const satisfies Record<string, HouseholdPermission>;

export const householdPermissions: HouseholdPermission[] = [
  'household.view',
  'household.manageMembers',
  'household.manageInvites',
  'household.manageRoles',
  'household.delete',
  'household.transferOwnership',
  'chores.view',
  'chores.complete',
  'chores.create',
  'chores.edit',
  'chores.delete',
  'chores.assign',
  'shopping.view',
  'shopping.edit',
  'shopping.delete',
  'pets.view',
  'pets.addLogs',
  'pets.editProfiles',
  'pets.deleteLogs',
  'maintenance.view',
  'maintenance.createLogs',
  'maintenance.edit',
  'maintenance.delete',
  'automation.view',
  'automation.control',
  'automation.manage',
  'notifications.view',
  'notifications.dismiss',
];

export const permissionLabels: Record<HouseholdPermission, string> = {
  'household.view': 'View household',
  'household.manageMembers': 'Manage members',
  'household.manageInvites': 'Manage invites',
  'household.manageRoles': 'Manage roles',
  'household.delete': 'Delete household',
  'household.transferOwnership': 'Transfer ownership',
  'chores.view': 'View chores',
  'chores.complete': 'Complete chores',
  'chores.create': 'Create chores',
  'chores.edit': 'Edit chores',
  'chores.delete': 'Delete chores',
  'chores.assign': 'Assign chores',
  'shopping.view': 'View shopping',
  'shopping.edit': 'Edit shopping',
  'shopping.delete': 'Delete shopping',
  'pets.view': 'View pets',
  'pets.addLogs': 'Add pet logs',
  'pets.editProfiles': 'Edit pet profiles',
  'pets.deleteLogs': 'Delete pet logs',
  'maintenance.view': 'View maintenance',
  'maintenance.createLogs': 'Create maintenance logs',
  'maintenance.edit': 'Edit maintenance',
  'maintenance.delete': 'Delete maintenance',
  'automation.view': 'View automation',
  'automation.control': 'Control automation',
  'automation.manage': 'Manage automation',
  'notifications.view': 'View notifications',
  'notifications.dismiss': 'Dismiss notifications',
};

/** One line under each row of the Roles matrix (HO-18): what the permission lets someone do. */
export const permissionDescriptions: Record<HouseholdPermission, string> = {
  'household.view': 'Open the Household page: members, roles and settings.',
  'household.manageMembers': 'Approve, remove and change the role of people below them; rename the household.',
  'household.manageInvites': 'Create, share and revoke invite codes.',
  'household.manageRoles': 'Customize what people below them may do.',
  'household.delete': 'Delete the household and everything in it. Owner only.',
  'household.transferOwnership': 'Hand the household to someone else. Owner only.',
  'chores.view': 'See the chore chart and the calendar.',
  'chores.complete': 'Mark chores done and undo it.',
  'chores.create': 'Add chores.',
  'chores.edit': 'Change chores and their repeats.',
  'chores.delete': 'Delete chores.',
  'chores.assign': 'Give chores to someone else.',
  'shopping.view': 'See shopping lists and the pantry.',
  'shopping.edit': 'Add, tick and change items and lists.',
  'shopping.delete': 'Delete lists and items for good.',
  'pets.view': 'See pets and their care history.',
  'pets.addLogs': 'Log feedings, doses, care and weights.',
  'pets.editProfiles': 'Add pets and change their details and schedules.',
  'pets.deleteLogs': 'Delete pet logs.',
  'maintenance.view': 'See home assets, vehicles and their history.',
  'maintenance.createLogs': 'Log services and repairs.',
  'maintenance.edit': 'Change assets, vehicles and schedules.',
  'maintenance.delete': 'Delete maintenance records.',
  'automation.view': 'See smart-home devices.',
  'automation.control': 'Switch smart-home devices.',
  'automation.manage': 'Connect and set up the smart home.',
  'notifications.view': 'See household notifications.',
  'notifications.dismiss': 'Dismiss household notifications.',
};

export const permissionGroups: { title: string; permissions: HouseholdPermission[] }[] = [
  {
    title: 'Household',
    permissions: [
      'household.view',
      'household.manageMembers',
      'household.manageInvites',
      'household.manageRoles',
      'household.delete',
      'household.transferOwnership',
    ],
  },
  {
    title: 'Chores',
    permissions: ['chores.view', 'chores.complete', 'chores.create', 'chores.edit', 'chores.delete', 'chores.assign'],
  },
  {
    title: 'Shopping',
    permissions: ['shopping.view', 'shopping.edit', 'shopping.delete'],
  },
  {
    title: 'Pets',
    permissions: ['pets.view', 'pets.addLogs', 'pets.editProfiles', 'pets.deleteLogs'],
  },
  {
    title: 'Maintenance',
    permissions: ['maintenance.view', 'maintenance.createLogs', 'maintenance.edit', 'maintenance.delete'],
  },
  {
    title: 'Automation',
    permissions: ['automation.view', 'automation.control', 'automation.manage'],
  },
  {
    title: 'Notifications',
    permissions: ['notifications.view', 'notifications.dismiss'],
  },
];

const allPermissions = (): Record<HouseholdPermission, boolean> => {
  return householdPermissions.reduce((acc, permission) => {
    acc[permission] = true;
    return acc;
  }, {} as Record<HouseholdPermission, boolean>);
};

const noPermissions = (): Record<HouseholdPermission, boolean> => {
  return householdPermissions.reduce((acc, permission) => {
    acc[permission] = false;
    return acc;
  }, {} as Record<HouseholdPermission, boolean>);
};

export const normalizeRole = (role?: UserRole | HouseholdRole | null): HouseholdRole => {
  if (role === 'owner' || role === 'admin' || role === 'member' || role === 'child' || role === 'guest' || role === 'newuser') {
    return role;
  }
  if (role === 'super-admin') return 'owner';
  if (role === 'user') return 'member';
  return 'member';
};

export const assignableRoles: HouseholdRole[] = ['admin', 'member', 'child', 'guest'];

export const getRolePresetPermissions = (roleInput?: UserRole | HouseholdRole | null): Record<HouseholdPermission, boolean> => {
  const role = normalizeRole(roleInput);
  if (role === 'owner') return allPermissions();
  if (role === 'admin') {
    return {
      ...allPermissions(),
      'household.delete': false,
      'household.transferOwnership': false,
    };
  }
  if (role === 'member') {
    return {
      ...noPermissions(),
      'household.view': true,
      'chores.view': true,
      'chores.complete': true,
      'chores.create': true,
      'chores.edit': true,
      'chores.assign': true,
      'shopping.view': true,
      'shopping.edit': true,
      'pets.view': true,
      'pets.addLogs': true,
      'maintenance.view': true,
      'maintenance.createLogs': true,
      'maintenance.edit': true,
      'automation.view': true,
      'notifications.view': true,
      'notifications.dismiss': true,
    };
  }
  if (role === 'child') {
    return {
      ...noPermissions(),
      'household.view': true,
      'chores.view': true,
      'chores.complete': true,
      'pets.view': true,
      'pets.addLogs': true,
      'notifications.view': true,
      'notifications.dismiss': true,
    };
  }
  if (role === 'guest') {
    return {
      ...noPermissions(),
      'household.view': true,
      'chores.view': true,
      'shopping.view': true,
      'pets.view': true,
      'maintenance.view': true,
      'notifications.view': true,
    };
  }
  return noPermissions();
};

export const getEffectivePermissions = (
  roleInput?: UserRole | HouseholdRole | null,
  overrides?: PermissionOverrides
) => {
  const role = normalizeRole(roleInput);
  if (role === 'owner') return getRolePresetPermissions(role);
  return {
    ...getRolePresetPermissions(role),
    ...(overrides || {}),
  };
};

export const hasPermission = (
  roleInput: UserRole | HouseholdRole | null | undefined,
  permission: HouseholdPermission,
  overrides?: PermissionOverrides
) => {
  return Boolean(getEffectivePermissions(roleInput, overrides)[permission]);
};

const approvedMemberRoles: HouseholdRole[] = ['owner', 'admin', 'member', 'child', 'guest'];

// Client permissions come only from the caller's approved membership record,
// matching firestore.rules. The users/{email} profile cache never grants anything,
// so nothing (e.g. a live listener) starts before the record has loaded.
// `nowMs` decides whether a guest pass has ended (HO-14): the server's own clock on the
// server; in the browser, AuthProvider passes the server's clock as it learned it
// (`useServerClock`), so a device clock that runs ahead never takes a running pass away.
export const getMemberPermissions = (member?: Pick<HouseholdMember, 'role' | 'status' | 'permissions'> | null, nowMs: number = Date.now()) => {
  const approved = Boolean(member)
    && approvedMemberRoles.includes(member!.role as HouseholdRole)
    // Active, and no guest pass that has ended (HO-14).
    && memberIsCurrent(member as { status?: unknown; accessUntil?: unknown }, nowMs);
  return approved
    ? getEffectivePermissions(member!.role, member!.permissions)
    : getRolePresetPermissions('newuser');
};
