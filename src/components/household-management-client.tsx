'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { AnimatePresence } from 'motion/react';
import { AlertTriangle, Copy, Home, Loader2, LogOut, QrCode as QrCodeIcon, Shield, UserPlus, Users } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { auth } from '@/lib/firebase';
import { pendingReminderDue } from '@/lib/household-records';
import {
  canAssignRole,
  canEditPermissions,
  canLeaveHousehold,
  canManageInvites as mayManageInvites,
  canManageMember,
  canRemindPendingMembers,
  canRenameHousehold,
  canTransferOwnership,
  rank,
} from '@/lib/household-policy';
import { assignableRoles } from '@/lib/permissions';
import { memberColorMap } from '@/lib/member-colors';
import type { HouseholdMember, HouseholdRole, InviteCode, PermissionOverrides } from '@/lib/types';
import { EmptyState } from '@/components/empty-state';
import { FieldError, fieldErrorProps } from '@/components/field-error';
import { MemberAvatarStack } from '@/components/member-avatar';
import { NumberTicker } from '@/components/motion/number-ticker';
import { Stagger } from '@/components/motion/stagger';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { copyText } from '@/lib/utils';
import {
  changeMemberRoleAction,
  createInviteAction,
  remindPendingMembersAction,
  expireGuestPassesAction,
  removeMemberAction,
  renameHouseholdAction,
  revokeAllInvitesAction,
  revokeInviteAction,
  transferOwnershipAction,
  updateMemberPermissionsAction,
  type HouseholdActionResult,
} from '@/app/household/actions';
import { ConfirmActionDialog, type ConfirmRequest } from '@/components/household/confirm-action-dialog';
import { WeekStartSetting } from '@/components/household/week-start-setting';
import { readWeekStartsOn } from '@/lib/chores/week-start';
import {
  AUDIT_FILTERS,
  AUDIT_PAGE_SIZE,
  HOUSEHOLD_NAME_MAX,
  absoluteTime,
  canSeeMemberOverrides,
  filterAuditLogs,
  inviteHistory,
  type AuditFilter,
  changedPermissions,
  INVITE_STATE_LABELS,
  describeAuditAction,
  describeAuditActor,
  householdManagerReads,
  householdPageGate,
  inviteLiveKey,
  showSoloMembersState,
  transferOwnershipDescription,
  memberStat,
  householdNameError,
  inviteState,
  isActiveInvite,
  memberName,
  relativeTime,
  roleLabel,
} from '@/components/household/household-model';
import { MemberCard, type MemberActions } from '@/components/household/member-card';
import { PendingMemberBanner } from '@/components/household/pending-member-banner';
import { ALL_ROLES, RolesPanel } from '@/components/household/roles-panel';
import { InviteRoleSelect, type InviteRoleChoice } from '@/components/household/invite-role-select';
import { TimeZoneSetting } from '@/components/household/time-zone-setting';
import { InvitePassSelect, type InvitePassChoice } from '@/components/household/invite-pass-select';
import { TabletGuestPassDialog } from '@/components/household/tablet-guest-pass-dialog';
import { accessUntilMs, guestPassLabel, readGuestPassHours } from '@/lib/guest-pass';
import { useHouseholdLiveData } from '@/components/household/use-household-live-data';
import { SignInPrompt } from '@/components/profile/sign-in-prompt';
import { canSeeMemberEmails } from '@/lib/member-directory';
import { DevicesTab } from '@/components/household/devices-tab';
import { HouseMessageCard } from '@/components/household/house-message-card';
import { useMemberTabletControls } from '@/components/household/member-tablet-controls';
import { useServerNow } from '@/components/household/use-server-now';

// Loaded on first use: the QR encoder is only needed when an invite is shared.
const InviteShareDialog = dynamic(() => import('@/components/household/invite-share-dialog'), { ssr: false });

// Wall tablets ship dark behind the public devices flag (docs/modules/devices/README.md).
const devicesEnabled = process.env.NEXT_PUBLIC_HOMEHUB_DEVICES === 'true';

const INVITE_TTL_MINUTES = 30;

const householdTabs = ['overview', 'invites', 'members', 'roles', 'devices', 'activity', 'danger'];

export function HouseholdManagementClient() {
  const { currentUser, household, currentMember, permissions, householdLoading, leaveHousehold, deleteHousehold } = useAuth();
  const { toast, toastError } = useToast();
  const searchParams = useSearchParams();
  const requestedTab = searchParams.get('tab');

  // What the viewer may do comes from the shared policy (`src/lib/household-policy.ts`),
  // the same functions the server actions enforce, never from the role alone.
  const canManageMembers = permissions['household.manageMembers'];
  const canManageInvites = mayManageInvites(currentMember).ok;
  const canRename = canRenameHousehold(currentMember).ok;
  // Without `household.view` the page is not shown and reads nothing; invite codes,
  // the activity log and contact documents also need it under firestore.rules.
  const reads = householdManagerReads(permissions);
  const canRemind = reads.page && canRemindPendingMembers(currentMember).ok;
  const isOwner = currentMember?.role === 'owner';
  // firestore.rules: audit entries are readable with `household.manageMembers`, the
  // invite list with `household.manageInvites` (role defaults and overrides both count).
  const canReadAudit = Boolean(canManageMembers);
  // Wall tablets: owners and admins by role (never a permission override), as the server and rules enforce.
  const canManageDevices = devicesEnabled && Boolean(currentMember && (currentMember.role === 'owner' || currentMember.role === 'admin') &&
    (currentMember.status ?? 'active') === 'active');

  const visibleTabs = useMemo(
    () => householdTabs.filter((tab) => (tab === 'invites' ? canManageInvites : tab === 'activity' ? canReadAudit : tab === 'devices' ? canManageDevices : true)),
    [canManageDevices, canManageInvites, canReadAudit],
  );
  const [activeTab, setActiveTab] = useState(() =>
    requestedTab && householdTabs.includes(requestedTab) ? requestedTab : 'overview');
  // A notification link to ?tab=… while this page is already open changes the URL without
  // remounting; follow it. Manual tab clicks are not overridden until the URL changes again.
  useEffect(() => {
    if (requestedTab && householdTabs.includes(requestedTab)) setActiveTab(requestedTab);
  }, [requestedTab]);
  // Choosing a tab replaces the URL with ?tab=… (Overview has none), so refresh and Back
  // keep it. Shallow update: Next.js syncs useSearchParams with history.replaceState.
  const selectTab = useCallback((tab: string) => {
    setActiveTab(tab);
    const url = new URL(window.location.href);
    if (tab === 'overview') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);
  const shownTab = visibleTabs.includes(activeTab) ? activeTab : 'overview';

  // HO-22, HO-28: the activity log is read a page at a time and filtered on the page;
  // the invite list shows active codes and the newest used ones (HO-20).
  const [auditLimit, setAuditLimit] = useState(AUDIT_PAGE_SIZE);
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');
  const [showOlderInvites, setShowOlderInvites] = useState(false);
  const live = useHouseholdLiveData({
    householdId: household?.id,
    enabled: reads.page,
    currentMember,
    canListInvites: reads.invites && canManageInvites,
    canReadAudit: reads.audit && canReadAudit,
    canViewChores: reads.choreStats,
    canManageMembers: reads.contacts && canSeeMemberEmails(permissions),
    ownEmail: currentUser?.email ?? null,
    weekStartsOn: readWeekStartsOn(household?.weekStartsOn),
    auditLimit,
  });
  const { members, auditLogs, auditHasMore, choreStats, choreStatsReady, invites } = live;
  // Invite expiry by the server's clock, moving on while a code is still active (HO-8);
  // once the last one has expired the clock stops.
  const inviteNow = useServerNow(reads.invites && canManageInvites, (now) => inviteLiveKey(invites, now));
  // Wall tablets: kid profiles and tablet PINs (owners and admins, devices flag on).
  const tablet = useMemberTabletControls({ householdId: household?.id, currentMember, members });
  // Kid profiles are managed by role (owner or admin), as the server enforces.
  const isOwnerOrAdminRole = Boolean(currentMember && (currentMember.status ?? 'active') === 'active' &&
    (currentMember.role === 'owner' || currentMember.role === 'admin'));
  const canRemoveMember = (member: HouseholdMember) =>
    member.kind === 'identity' ? isOwnerOrAdminRole : canManageMember(currentMember, member).ok;
  // Live: the auth context listens to the household document.
  const householdDisplayName = household?.name ?? '';

  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);
  // The rename field follows the live name until someone edits it.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const nameTouched = nameDraft !== null;
  const householdName = nameDraft ?? householdDisplayName;
  const [nameSubmitted, setNameSubmitted] = useState(false);
  const [isSavingName, setIsSavingName] = useState(false);
  const [isGeneratingInvite, setIsGeneratingInvite] = useState(false);
  // HO-16, HO-23: an optional suggested role for the next code, and the invite whose
  // QR code and link are shown.
  const [inviteRole, setInviteRole] = useState<InviteRoleChoice>('none');
  const [invitePass, setInvitePass] = useState<InvitePassChoice>('none');
  const [guestPassOpen, setGuestPassOpen] = useState(false);
  const membersHeadingRef = useRef<HTMLHeadingElement>(null);
  const [shareInvite, setShareInvite] = useState<InviteCode | null>(null);
  const inviteRoles = assignableRoles.filter((role) => rank(role) < rank(currentMember?.role));
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [matrixSelection, setMatrixSelection] = useState<string>(ALL_ROLES);

  const activeInvites = useMemo(() => invites.filter((invite) => isActiveInvite(invite, inviteNow)), [invites, inviteNow]);
  const pendingMembers = useMemo(() => members.filter(member => member.role === 'newuser'), [members]);
  const approvedMembers = useMemo(() => members.filter(member => member.role !== 'newuser'), [members]);
  // Join order, pending people last: the same colors Chores and the calendar give the
  // approved members, and nobody's color moves when someone joins (HO-8).
  const colors = useMemo(() => memberColorMap(members.map((m) => ({
    uid: m.uid,
    joinedAt: m.joinedAt,
    pending: m.role === 'newuser' || (m.status ?? 'active') !== 'active',
    color: m.color,
  }))), [members]);

  // Daily "still pending" reminder: when someone who can approve opens this page
  // and a pending person asked 24 hours ago or more and has not been reminded about
  // for 24 hours, the server
  // stamps the reminder and writes the notification (see remindPendingMembers).
  const remindingRef = useRef(false);
  useEffect(() => {
    const firebaseUser = auth.currentUser;
    if (!household?.id || !canRemind || !firebaseUser || remindingRef.current) return;
    const now = new Date();
    if (!pendingMembers.some((member) => pendingReminderDue(member.lastNewUserReminderAt, now, member.joinedAt))) return;
    remindingRef.current = true;
    const householdId = household.id;
    void (async () => {
      try {
        const result = await remindPendingMembersAction({ idToken: await firebaseUser.getIdToken(), householdId });
        if (!result.ok) console.warn('Pending member reminder was not sent', result.code);
      } catch (error) {
        console.error('Failed to create pending member reminders', error);
      } finally {
        remindingRef.current = false;
      }
    })();
  }, [canRemind, household?.id, pendingMembers]);

  // Guest passes (HO-14): when one has ended, ask the server to remove it (logged as
  // "Guest pass ended"). The rules refused it at its end time already; this is cleanup.
  // A timer wakes the page at the next end time.
  const passEnds = members.map((member) => accessUntilMs(member.accessUntil)).filter((ms): ms is number => ms !== null);
  const nextPassEnd = passEnds.length > 0 ? Math.min(...passEnds) : null;
  const [passClock, setPassClock] = useState(() => Date.now());
  const sweepingRef = useRef(false);
  useEffect(() => {
    if (nextPassEnd === null) return;
    const timer = window.setTimeout(() => setPassClock(Date.now()), Math.min(Math.max(0, nextPassEnd - Date.now() + 500), 2 ** 31 - 1));
    return () => window.clearTimeout(timer);
  }, [nextPassEnd]);
  useEffect(() => {
    const firebaseUser = auth.currentUser;
    if (!household?.id || !firebaseUser || nextPassEnd === null || nextPassEnd > passClock || sweepingRef.current) return;
    sweepingRef.current = true;
    const householdId = household.id;
    void (async () => {
      try {
        const result = await expireGuestPassesAction({ idToken: await firebaseUser.getIdToken(), householdId });
        if (!result.ok) console.warn('Ended guest passes were not removed', result.code);
      } catch (error) {
        console.error('Failed to remove ended guest passes', error);
      } finally {
        sweepingRef.current = false;
      }
    })();
  }, [household?.id, nextPassEnd, passClock]);

  /**
   * Calls a household server action with a fresh ID token. The server decides
   * (policy + transaction + activity log); a refusal or failure becomes a toast
   * and `null`.
   */
  const runAction = async <T,>(
    failTitle: string,
    call: (idToken: string) => Promise<HouseholdActionResult<T>>,
  ): Promise<T | null> => {
    try {
      const firebaseUser = auth.currentUser;
      if (!firebaseUser) {
        toast({ variant: 'destructive', title: failTitle, description: 'Your session has ended. Please sign in again.' });
        return null;
      }
      const result = await call(await firebaseUser.getIdToken());
      if (result.ok) return result.data;
      toast({ variant: 'destructive', title: failTitle, description: result.message });
      return null;
    } catch (error) {
      console.error(failTitle, error);
      toastError(error, failTitle);
      return null;
    }
  };

  const nameError = householdNameError(householdName);
  const showNameError = nameSubmitted && nameError;

  const saveHouseholdName = async () => {
    setNameSubmitted(true);
    if (!household?.id || nameError || !canRename) return;
    setIsSavingName(true);
    try {
      const householdId = household.id;
      const renamed = await runAction('Could not rename the household', (idToken) =>
        renameHouseholdAction({ idToken, householdId, name: householdName.trim() }));
      if (!renamed) return;
      setNameDraft(null);
      setNameSubmitted(false);
      toast({ title: 'Household renamed', description: `It's now called ${renamed.name}.` });
    } finally {
      setIsSavingName(false);
    }
  };

  // The buttons stay disabled until this is true, so a tap is never silently ignored
  // while the household or the member's permissions are still loading.
  const inviteReady = Boolean(household?.id && currentUser?.email && canManageInvites);

  const generateInvite = async () => {
    if (!inviteReady || !household?.id) return;
    setIsGeneratingInvite(true);
    try {
      const householdId = household.id;
      const invite = await runAction('Could not create an invite code', (idToken) =>
        createInviteAction({
          idToken,
          householdId,
          suggestedRole: invitePass !== 'none' ? 'guest' : inviteRole === 'none' ? null : inviteRole,
          guestPassHours: invitePass === 'none' ? null : invitePass,
        }));
      if (!invite) return;
      // The code exists now; copying is a convenience that must not turn a successful
      // invite into a reported failure (iOS often blocks clipboard writes after an await).
      const copied = await copyText(invite.code);
      toast({
        title: 'Invite code ready',
        description: copied
          ? `${invite.code} is copied. Share it within ${INVITE_TTL_MINUTES} minutes.`
          : `Share ${invite.code} within ${INVITE_TTL_MINUTES} minutes. It is also listed below.`,
      });
    } finally {
      setIsGeneratingInvite(false);
    }
  };

  const revokeInvite = async (invite: InviteCode) => {
    if (!household?.id || !canManageInvites) return;
    const householdId = household.id;
    const revoked = await runAction('Could not revoke the invite', (idToken) =>
      revokeInviteAction({ idToken, householdId, code: invite.code }));
    if (!revoked) return;
    toast({ title: 'Invite revoked', description: `${invite.code} can no longer be used.` });
  };

  const revokeAllInvites = async () => {
    if (!household?.id || !canManageInvites || activeInvites.length === 0) return;
    const householdId = household.id;
    const revoked = await runAction('Could not revoke the invites', (idToken) =>
      revokeAllInvitesAction({ idToken, householdId }));
    if (!revoked) return;
    toast({ title: 'Invites revoked', description: 'Every active invite code was revoked.' });
  };

  /** Approves a pending person or changes a member's role. */
  const changeMemberRole = async (member: HouseholdMember, nextRole: HouseholdRole) => {
    if (!household?.id || !canAssignRole(currentMember, member, nextRole).ok) return;
    const approving = member.role === 'newuser';
    const householdId = household.id;
    const changed = await runAction(approving ? 'Could not approve' : 'Could not change the role', (idToken) =>
      changeMemberRoleAction({ idToken, householdId, memberUid: member.uid, role: nextRole }));
    if (!changed) return;
    toast(approving
      ? { title: `${memberName(member)} is in`, description: `They joined as ${roleLabel(nextRole)}.` }
      : { title: 'Role updated', description: `${memberName(member)} is now ${roleLabel(nextRole)}.` });
  };

  const saveMemberPermissions = async (member: HouseholdMember, overrides: PermissionOverrides) => {
    if (!household?.id || !canEditPermissions(currentMember, member).ok) return false;
    const householdId = household.id;
    const saved = await runAction('Could not save permissions', (idToken) =>
      updateMemberPermissionsAction({ idToken, householdId, memberUid: member.uid, overrides, expectedRole: member.role }));
    if (!saved) return false;
    toast({ title: 'Permissions saved', description: `${memberName(member)}'s permissions were updated.` });
    return true;
  };

  const removeMember = async (member: HouseholdMember, denied = false) => {
    if (!household?.id || !canRemoveMember(member)) return;
    const householdId = household.id;
    const removed = await runAction(denied ? 'Could not deny the request' : 'Could not remove the member', (idToken) =>
      removeMemberAction({ idToken, householdId, memberUid: member.uid }));
    if (!removed) return;
    // The removed card (and its menu) is gone: keep keyboard focus in the list (HO-21).
    requestAnimationFrame(() => membersHeadingRef.current?.focus());
    toast(denied
      ? { title: 'Request denied', description: `${memberName(member)} was not added to the household.` }
      : { title: 'Member removed', description: `${memberName(member)} was removed from the household.` });
  };

  const transferOwnership = async (member: HouseholdMember) => {
    if (!household?.id || !canTransferOwnership(currentMember, member).ok) return;
    const householdId = household.id;
    const transferred = await runAction('Could not transfer ownership', (idToken) =>
      transferOwnershipAction({ idToken, householdId, memberUid: member.uid }));
    if (!transferred) return;
    toast({ title: 'Ownership transferred', description: `${memberName(member)} is now the household owner.` });
  };

  /** What the viewer may do to a member (shared policy); the card shows nothing else. */
  const actionsFor = (member: HouseholdMember): MemberActions => ({
    roles: assignableRoles.filter((role) => canAssignRole(currentMember, member, role).ok),
    canCustomize: canEditPermissions(currentMember, member).ok,
    canTransfer: canTransferOwnership(currentMember, member).ok,
    canRemove: canRemoveMember(member),
  });

  const askRoleChange = (member: HouseholdMember, nextRole: HouseholdRole) => setConfirm({
    title: `Change ${memberName(member)} to ${roleLabel(nextRole)}?`,
    description: `They get what a ${roleLabel(nextRole).toLowerCase()} can do right away. Any custom permissions they have are reset to the ${roleLabel(nextRole).toLowerCase()} defaults.`,
    confirmLabel: 'Change role',
    onConfirm: () => changeMemberRole(member, nextRole),
  });

  /** Confirms a permission save; resolves false when cancelled or refused. */
  const askSavePermissions = (member: HouseholdMember, overrides: PermissionOverrides) => new Promise<boolean>((resolve) => {
    const count = changedPermissions(member.role, member.permissions, overrides).length;
    setConfirm({
      title: `Save permissions for ${memberName(member)}?`,
      description: `${count} ${count === 1 ? 'permission changes' : 'permissions change'} for them right away.`,
      confirmLabel: 'Save permissions',
      onConfirm: async () => resolve(await saveMemberPermissions(member, overrides)),
      onCancel: () => resolve(false),
    });
  });

  const askRemove = (member: HouseholdMember) => setConfirm({
    title: `Remove ${memberName(member)}?`,
    description: member.kind === 'identity'
      ? member.role === 'guest'
        ? 'The guest pass ends now and its face disappears from wall tablets. What was done under it stays in the history.'
        : 'The kid profile disappears from wall tablets. Open chores assigned to it become unassigned; completed chores stay in the history.'
      : `They lose access to ${householdDisplayName} right away. Open chores assigned to them become unassigned.`,
    confirmLabel: 'Remove',
    destructive: true,
    onConfirm: () => removeMember(member),
  });

  const askDeny = (member: HouseholdMember) => setConfirm({
    title: `Deny ${memberName(member)}?`,
    description: `Their request to join ${householdDisplayName} is removed. They can ask again with a new invite code.`,
    confirmLabel: 'Deny request',
    destructive: true,
    onConfirm: () => removeMember(member, true),
  });

  const askTransfer = (member: HouseholdMember) => setConfirm({
    title: `Make ${memberName(member)} the owner?`,
    description: transferOwnershipDescription(member),
    confirmLabel: 'Transfer ownership',
    onConfirm: () => transferOwnership(member),
  });

  const askLeave = () => setConfirm({
    title: `Leave ${householdDisplayName}?`,
    description: 'You lose access right away. Chores assigned to you become unassigned. You can rejoin with a new invite code.',
    confirmLabel: 'Leave household',
    destructive: true,
    onConfirm: () => leaveHousehold(),
  });

  const openCustomize = (member: HouseholdMember) => {
    setMatrixSelection(member.uid);
    selectTab('roles');
  };

  // HO-8: access from the resolved permissions; a skeleton while the household loads.
  const gate = householdPageGate({
    signedIn: Boolean(currentUser),
    householdLoading,
    hasHousehold: Boolean(household),
    member: currentMember,
    permissions,
  });

  if (gate === 'sign-in' || !currentUser) {
    return <SignInPrompt what="manage your household" />;
  }

  if (gate === 'loading') {
    return (
      <div className="mx-auto max-w-6xl space-y-6">
        <ManagerSkeleton />
      </div>
    );
  }

  if (gate === 'no-household' || !household) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>No household yet</CardTitle>
          <CardDescription>Create or join a household before managing household settings.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (gate !== 'page') {
    const pending = gate === 'waiting';
    return (
      <Card>
        <CardHeader>
          <CardTitle>{pending ? 'Waiting for approval' : 'Household settings are not available to you'}</CardTitle>
          <CardDescription>
            {pending
              ? 'An owner or admin needs to choose your role before you can see household settings.'
              : 'An owner or admin can turn on View household for you.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild variant="outline">
            <Link href="/profile">Open Profile</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  // Pending requests are shown to member managers only (HO-10b): the count, the banners
  // and the cards. Everyone else sees the approved members.
  const stat = memberStat(approvedMembers.length, pendingMembers.length, Boolean(canManageMembers));
  const memberStatText = stat.text;
  // Counts tick in (H12); the text form is the card's title.
  const memberStatValue = stat.pending !== null
    ? <><NumberTicker value={stat.approved} /> · <NumberTicker value={stat.pending} /> pending</>
    : <NumberTicker value={stat.approved} />;
  const shownPending = canManageMembers ? pendingMembers : [];

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-headline text-3xl font-bold">Manage Household</h1>
        <p className="text-muted-foreground">Members, roles, invite codes, and household controls.</p>
      </div>

      {live.loading ? (
        <ManagerSkeleton />
      ) : (
        <Tabs value={shownTab} onValueChange={selectTab}>
          <TabsList className="flex h-auto w-full justify-start overflow-x-auto md:w-auto">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            {canManageInvites && <TabsTrigger value="invites">Invite Codes</TabsTrigger>}
            <TabsTrigger value="members" className="gap-1.5">
              Members
              {pendingMembers.length > 0 && canManageMembers && (
                <>
                  {/* The number is drawn; screen readers hear "2 pending" (HO-21). */}
                  <span aria-hidden className="rounded-full bg-warning px-1.5 text-xs font-semibold text-warning-foreground">
                    {pendingMembers.length}
                  </span>
                  <span className="sr-only">, {pendingMembers.length} pending</span>
                </>
              )}
            </TabsTrigger>
            <TabsTrigger value="roles">Roles</TabsTrigger>
            {canManageDevices && <TabsTrigger value="devices">Devices</TabsTrigger>}
            {canReadAudit && <TabsTrigger value="activity">Activity</TabsTrigger>}
            <TabsTrigger value="danger">Danger Zone</TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="space-y-4 pt-4">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
              <SummaryCard icon={Home} label="Household" value={householdDisplayName} />
              <SummaryCard
                icon={Users}
                label="Members"
                value={memberStatValue}
                title={memberStatText}
                extra={approvedMembers.length > 1 ? (
                  <MemberAvatarStack
                    members={approvedMembers.map((m) => ({ uid: m.uid, name: memberName(m), photoUrl: m.avatarUrl }))}
                    size="sm"
                    max={4}
                    colors={colors}
                    className="mt-1"
                  />
                ) : null}
              />
              <SummaryCard icon={Shield} label="Your role" value={currentMember ? roleLabel(currentMember.role) : 'Member'} />
              <SummaryCard icon={UserPlus} label="Active invites" value={<NumberTicker value={activeInvites.length} />} title={String(activeInvites.length)} />
            </div>
            <Card>
              <CardHeader>
                <CardTitle>Household name</CardTitle>
                <CardDescription>Everyone in the household sees this name. Changing it never changes your invite codes or data.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {canRename ? (
                  <form
                    noValidate
                    className="grid gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveHouseholdName();
                    }}
                  >
                    <Label htmlFor="household-name">Display name</Label>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                      <div className="grid flex-1 gap-1.5">
                        <Input
                          {...fieldErrorProps('household-name', showNameError)}
                          value={householdName}
                          maxLength={HOUSEHOLD_NAME_MAX}
                          autoComplete="off"
                          onChange={(event) => setNameDraft(event.target.value)}
                        />
                        <FieldError id="household-name">{showNameError}</FieldError>
                      </div>
                      <Button type="submit" disabled={isSavingName || (!nameTouched && !nameSubmitted)}>
                        {isSavingName && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        Save
                      </Button>
                    </div>
                  </form>
                ) : (
                  <p className="break-words font-semibold">{householdDisplayName}</p>
                )}
                <details className="text-xs text-muted-foreground">
                  <summary className="inline-flex min-h-[var(--target-min)] cursor-pointer items-center">Support details</summary>
                  <div className="grid gap-1 pb-1">
                    <span>Household ID (used by support; you never need to type it)</span>
                    <span className="break-all font-code">{household.id}</span>
                  </div>
                </details>
              </CardContent>
            </Card>
            <TimeZoneSetting householdId={household.id} timeZone={household.timeZone} canEdit={isOwnerOrAdminRole} />
            <WeekStartSetting householdId={household.id} canEdit={isOwnerOrAdminRole} />
            {/* NO-25: owners and admins (by role, as the server checks) can message the house. */}
            {isOwnerOrAdminRole && household?.id && <HouseMessageCard householdId={household.id} />}
          </TabsContent>

          {canManageInvites && (
            <TabsContent value="invites" className="space-y-4 pt-4">
              <Card>
                <CardHeader>
                  <CardTitle>Invite codes</CardTitle>
                  <CardDescription>Codes last {INVITE_TTL_MINUTES} minutes and work once. New people wait for you to choose their role before they see anything.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="flex flex-col gap-3 sm:flex-row">
                    {inviteRoles.includes('guest') && (
                      <InvitePassSelect value={invitePass} onChange={setInvitePass} disabled={isGeneratingInvite} />
                    )}
                    {invitePass === 'none' && (
                      <InviteRoleSelect value={inviteRole} roles={inviteRoles} onChange={setInviteRole} disabled={isGeneratingInvite} />
                    )}
                  </div>
                  {invites.length > 0 && (
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <Button onClick={generateInvite} disabled={isGeneratingInvite || !inviteReady}>
                        {isGeneratingInvite ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <UserPlus className="mr-2 h-4 w-4" />}
                        Create invite code
                      </Button>
                      {activeInvites.length > 0 && (
                        <Button variant="outline" onClick={revokeAllInvites}>
                          Revoke active codes
                        </Button>
                      )}
                    </div>
                  )}
                  {invites.length === 0 ? (
                    <EmptyState
                      kind="generic"
                      headingLevel={3}
                      title="No invite codes yet"
                      description="Create a code and share it with someone you live with. It works once and lasts 30 minutes."
                      action={{ label: isGeneratingInvite ? 'Creating…' : 'Create invite code', icon: <UserPlus className="mr-2 h-4 w-4" />, onClick: () => { if (!isGeneratingInvite) void generateInvite(); }, disabled: isGeneratingInvite || !inviteReady }}
                    />
                  ) : (
                    <ul className="grid gap-3">
                      {inviteHistory(invites, inviteNow, showOlderInvites).shown.map(invite => {
                        const state = inviteState(invite, inviteNow);
                        const active = state === 'active';
                        return (
                          <li key={invite.id} className="flex flex-col gap-3 rounded-md border p-4 sm:flex-row sm:items-center sm:justify-between">
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-code text-lg font-semibold tracking-wider">{invite.code}</span>
                                <Badge variant={active ? 'default' : 'secondary'}>{INVITE_STATE_LABELS[state]}</Badge>
                              </div>
                              <p className="break-words text-sm text-muted-foreground">
                                Created by {invite.createdByEmail}
                                {invite.guestPassHours && readGuestPassHours(invite.guestPassHours)
                                  ? ` · guest pass, ${guestPassLabel(readGuestPassHours(invite.guestPassHours)!)}`
                                  : invite.suggestedRole ? ` · suggests ${roleLabel(invite.suggestedRole)}` : ''}
                                {active ? ` · expires ${relativeTime(invite.expiresAt, inviteNow)}` : ` · ${relativeTime(invite.createdAt, inviteNow)}`}
                              </p>
                            </div>
                            {active && (
                              <div className="flex gap-2">
                                <Button variant="outline" size="icon" aria-label={`Copy invite code ${invite.code}`} onClick={async () => {
                                  const copied = await copyText(invite.code);
                                  toast(copied ? { title: 'Copied', description: invite.code } : { title: 'Copy not available', description: `Share ${invite.code} manually.` });
                                }}>
                                  <Copy className="h-4 w-4" />
                                </Button>
                                <Button variant="outline" size="icon" aria-label={`Show QR code and link for ${invite.code}`} onClick={() => setShareInvite(invite)}>
                                  <QrCodeIcon className="h-4 w-4" />
                                </Button>
                                <Button variant="outline" onClick={() => revokeInvite(invite)} aria-label={`Revoke invite code ${invite.code}`}>
                                  Revoke
                                </Button>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {invites.length > 0 && inviteHistory(invites, inviteNow, showOlderInvites).hidden > 0 && (
                    <Button variant="ghost" onClick={() => setShowOlderInvites(true)}>
                      Show {inviteHistory(invites, inviteNow, showOlderInvites).hidden} older codes
                    </Button>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          )}

          <TabsContent value="members" className="space-y-4 pt-4">
            <h2 ref={membersHeadingRef} tabIndex={-1} className="sr-only">Members</h2>
            {tablet.enabled && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-muted-foreground">Kids without their own account can still use wall tablets.</p>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={tablet.openCreateKid}>
                    <UserPlus className="mr-2 h-4 w-4" aria-hidden />
                    Add a kid profile
                  </Button>
                  <Button variant="outline" onClick={() => setGuestPassOpen(true)}>
                    <UserPlus className="mr-2 h-4 w-4" aria-hidden />
                    Add a tablet guest pass
                  </Button>
                </div>
              </div>
            )}
            {tablet.dialogs}
            {tablet.enabled && household?.id && (
              <TabletGuestPassDialog open={guestPassOpen} householdId={household.id} onOpenChange={setGuestPassOpen} />
            )}
            {live.membersFailed && (
              <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
                We couldn&apos;t load everyone right now. Check your connection; this list updates on its own.
              </p>
            )}
            {canManageMembers && (
              <AnimatePresence initial={false}>
                {pendingMembers.map((member) => {
                  const actions = actionsFor(member);
                  if (actions.roles.length === 0 && !actions.canRemove) return null;
                  return (
                    <PendingMemberBanner
                      key={member.uid}
                      member={member}
                      color={colors.get(member.uid)!}
                      roles={actions.roles}
                      canDeny={actions.canRemove}
                      onApprove={changeMemberRole}
                      onDeny={askDeny}
                    />
                  );
                })}
              </AnimatePresence>
            )}
            {approvedMembers.length <= 1 && shownPending.length === 0 ? (
              <>
                {approvedMembers.map((member) => (
                  <MemberCard
                    key={member.uid}
                    member={member}
                    color={colors.get(member.uid)!}
                    isSelf={member.uid === currentMember?.uid}
                    showEmail={canSeeMemberEmails(permissions) || member.uid === currentMember?.uid}
                    showCustom={canSeeMemberOverrides({ uid: currentMember?.uid, permissions }, member.uid)}
                    nowMs={passClock}
                    timeZone={household?.timeZone}
                    stats={choreStats.get(member.uid) ?? (choreStatsReady ? { doneThisWeek: 0, open: 0 } : undefined)}
                    actions={actionsFor(member)}
                    onRoleChange={askRoleChange}
                    onCustomize={openCustomize}
                    onTransfer={askTransfer}
                    onRemove={askRemove}
                    tablet={tablet.actionsFor(member)}
                    onTablet={tablet.run}
                  />
                ))}
                {/* Never under a failed load: the list may hold more people (HO-8). */}
                {showSoloMembersState(approvedMembers.length, shownPending.length, live.membersFailed) && <Card>
                  <EmptyState
                    kind="generic"
                    headingLevel={3}
                    title="It's just you so far"
                    description="Invite the people you live with so chores, lists and pets can be shared."
                    action={canManageInvites ? { label: 'Create an invite code', icon: <UserPlus className="mr-2 h-4 w-4" />, onClick: () => selectTab('invites') } : undefined}
                  />
                </Card>}
              </>
            ) : (
              <Stagger className="grid gap-3 md:grid-cols-2" data-testid="household-member-list">
                {approvedMembers.map((member) => (
                  <MemberCard
                    key={member.uid}
                    member={member}
                    color={colors.get(member.uid)!}
                    isSelf={member.uid === currentMember?.uid}
                    showEmail={canSeeMemberEmails(permissions) || member.uid === currentMember?.uid}
                    showCustom={canSeeMemberOverrides({ uid: currentMember?.uid, permissions }, member.uid)}
                    nowMs={passClock}
                    timeZone={household?.timeZone}
                    stats={member.role === 'newuser' ? undefined : choreStats.get(member.uid) ?? (choreStatsReady ? { doneThisWeek: 0, open: 0 } : undefined)}
                    actions={actionsFor(member)}
                    onRoleChange={askRoleChange}
                    onCustomize={openCustomize}
                    onTransfer={askTransfer}
                    onRemove={askRemove}
                    tablet={tablet.actionsFor(member)}
                    onTablet={tablet.run}
                  />
                ))}
              </Stagger>
            )}
          </TabsContent>

          <TabsContent value="roles" className="space-y-4 pt-4">
            <RolesPanel
              members={members}
              colors={colors}
              viewerRole={currentMember?.role}
              selected={matrixSelection}
              onSelect={setMatrixSelection}
              actor={currentMember}
              onSave={askSavePermissions}
              canSeeOverrides={(member) => canSeeMemberOverrides({ uid: currentMember?.uid, permissions }, member.uid)}
            />
          </TabsContent>

          {canManageDevices && household?.id && (
            <TabsContent value="devices" className="space-y-4 pt-4">
              <DevicesTab householdId={household.id} />
            </TabsContent>
          )}

          {canReadAudit && (
            <TabsContent value="activity" className="space-y-4 pt-4">
              <Card>
                <CardHeader>
                  <CardTitle>Activity</CardTitle>
                  <CardDescription>Who changed what in the household, newest first.</CardDescription>
                </CardHeader>
                <CardContent>
                  {auditLogs.length > 0 && (
                    <div role="group" aria-label="Show activity about" className="mb-3 flex gap-2 overflow-x-auto pb-1">
                      {AUDIT_FILTERS.map((filter) => (
                        <Button
                          key={filter.value}
                          type="button"
                          size="sm"
                          variant={auditFilter === filter.value ? 'default' : 'outline'}
                          aria-pressed={auditFilter === filter.value}
                          className="min-h-[var(--target-min)] shrink-0 rounded-full"
                          onClick={() => setAuditFilter(filter.value)}
                        >
                          {filter.label}
                        </Button>
                      ))}
                    </div>
                  )}
                  {auditLogs.length === 0 ? (
                    <EmptyState
                      compact
                      headingLevel={3}
                      title="Nothing yet"
                      description="Invites, approvals and role changes will show up here."
                    />
                  ) : filterAuditLogs(auditLogs, auditFilter).length === 0 ? (
                    <p className="text-sm text-muted-foreground">Nothing of this kind in the entries loaded.</p>
                  ) : (
                    <ol className="space-y-2">
                      {filterAuditLogs(auditLogs, auditFilter).map(log => {
                        const actor = describeAuditActor(log);
                        const target = log.targetName || log.targetEmail;
                        return (
                          <li key={log.id} className="rounded-md border border-border-subtle p-3">
                            <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
                              <p className="font-medium">{describeAuditAction(log)}</p>
                              <time dateTime={log.createdAt} className="text-xs text-muted-foreground">
                                {relativeTime(log.createdAt)} · {absoluteTime(log.createdAt, household?.timeZone)}
                              </time>
                            </div>
                            <p className="break-words text-sm text-muted-foreground">
                              {actor}{target && target !== actor ? ` → ${target}` : ''}
                            </p>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                  {auditHasMore && (
                    <Button variant="outline" className="mt-3" onClick={() => setAuditLimit((value) => value + AUDIT_PAGE_SIZE)}>
                      Load more
                    </Button>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          )}

          <TabsContent value="danger" className="space-y-4 pt-4">
            <Card className="border-destructive/50">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-destructive"><AlertTriangle aria-hidden /> Danger Zone</CardTitle>
                <CardDescription>Leaving or deleting can&apos;t be undone from here.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="rounded-md border p-4">
                  <h3 className="font-semibold">Leave household</h3>
                  {isOwner ? (
                    <p className="mt-1 text-sm text-muted-foreground">
                      You&apos;re the owner. Make someone else the owner from Members, or delete the household, before leaving.
                    </p>
                  ) : !canLeaveHousehold(currentMember).ok ? (
                    <p className="mt-1 text-sm text-muted-foreground">
                      Ask an owner or admin if you need to leave; they can remove you from Members.
                    </p>
                  ) : (
                    <>
                      <p className="mt-1 text-sm text-muted-foreground">
                        You lose access right away. Chores assigned to you become unassigned.
                      </p>
                      <Button variant="outline" className="mt-3" onClick={askLeave}>
                        <LogOut className="mr-2 h-4 w-4" />
                        Leave household
                      </Button>
                    </>
                  )}
                </div>
                {isOwner && (
                  <div className="rounded-md border border-destructive/40 p-4">
                    <h3 className="font-semibold">Delete household</h3>
                    <p className="mt-1 break-words text-sm text-muted-foreground">
                      Permanently deletes {householdDisplayName}: every chore, list, pet, maintenance record, photo and invite. Members keep their accounts. This cannot be undone.
                    </p>
                    <Button variant="destructive" className="mt-3" onClick={() => setIsDeleteOpen(true)}>
                      Delete household
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      )}

      <ConfirmActionDialog request={confirm} onClose={() => setConfirm(null)} />
      {shareInvite && <InviteShareDialog invite={shareInvite} onClose={() => setShareInvite(null)} />}

      <Dialog open={isDeleteOpen} onOpenChange={(open) => { setIsDeleteOpen(open); if (!open) setDeleteConfirm(''); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="break-words">Delete {householdDisplayName}?</DialogTitle>
            <DialogDescription>
              This permanently deletes the household and everything in it for every member. Type the household name to confirm.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={async (event) => {
              event.preventDefault();
              if (deleteConfirm.trim() !== householdDisplayName || isDeleting) return;
              setIsDeleting(true);
              const deleted = await deleteHousehold(deleteConfirm);
              setIsDeleting(false);
              if (deleted) setIsDeleteOpen(false);
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="delete-household-name">Type the household name: <span className="break-words font-semibold">{householdDisplayName}</span></Label>
              <Input
                id="delete-household-name"
                value={deleteConfirm}
                onChange={(event) => setDeleteConfirm(event.target.value)}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setIsDeleteOpen(false)}>Keep household</Button>
              <Button type="submit" variant="destructive" disabled={deleteConfirm.trim() !== householdDisplayName || isDeleting}>
                {isDeleting ? 'Deleting…' : 'Delete forever'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Tabs, stat cards and the first card, while the household or its members load. */
function ManagerSkeleton() {
  return (
    <div role="status" aria-label="Loading household" className="space-y-4">
      <Skeleton className="h-10 w-full rounded-lg" />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
        {[0, 1, 2, 3].map((key) => <Skeleton key={key} className="h-20 rounded-lg" />)}
      </div>
      <Skeleton className="h-40 w-full rounded-lg" />
    </div>
  );
}

function SummaryCard({
  icon: Icon,
  label,
  value,
  title,
  extra,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  /** Text, or a live number (`NumberTicker`) with `title` as its text form. */
  value: React.ReactNode;
  title?: string;
  extra?: React.ReactNode;
}) {
  return (
    <Card className="min-w-0" data-testid={`household-stat-${label.toLowerCase().replace(/\s+/g, '-')}`}>
      <CardContent className="flex h-full min-w-0 items-start gap-3 p-3 sm:p-4">
        <Icon className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted-foreground sm:text-sm">{label}</p>
          {/* Long names wrap (at most three lines) instead of running under the next card. */}
          <p className="line-clamp-3 break-words font-semibold [overflow-wrap:anywhere]" title={title ?? (typeof value === 'string' ? value : undefined)} data-testid="household-stat-value">{value}</p>
          {extra}
        </div>
      </CardContent>
    </Card>
  );
}
