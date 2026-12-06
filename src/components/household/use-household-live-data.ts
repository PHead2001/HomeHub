'use client';

import { useEffect, useMemo, useState } from 'react';
import { Timestamp, collection, doc, limit, onSnapshot, orderBy, query, where, type Query, type Unsubscribe } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useHouseholdToday } from '@/lib/household-day';
import { inviteDateToIso } from '@/lib/invite-codes';
import { listedMembersQuery } from '@/lib/household/listed-members';
import type { AuditLog, HouseholdMember, InviteCode } from '@/lib/types';
import { withContactEmails } from '@functions/shared/member-contact';
import { AUDIT_PAGE_SIZE, INVITE_LIST_LIMIT, choreStatsByMember, mergeInviteLists, unexpiredInviteCutoffMs, mergeChoresById, sortMembers, startOfNextWeek, startOfWeek, type ChoreLike, type MemberChoreStats } from './household-model';

type ChoreParts = { key: string; open?: ChoreLike[]; server?: ChoreLike[]; legacy?: ChoreLike[]; failed?: boolean };

export type HouseholdLiveData = {
  members: HouseholdMember[];
  invites: InviteCode[];
  auditLogs: AuditLog[];
  /** True when the activity log may hold older entries than those read (a full page came back). */
  auditHasMore: boolean;
  /** Chore counts by lower-cased member email; empty without `chores.view` or until ready. */
  choreStats: Map<string, MemberChoreStats>;
  /** True once every chore listener answered without error; until then show no counts. */
  choreStatsReady: boolean;
  /** True until the first members snapshot (or its error) arrives. */
  loading: boolean;
  /** True when the members listener failed (offline, permission). */
  membersFailed: boolean;
};

type Options = {
  householdId: string | undefined;
  /**
   * False when the viewer lacks `household.view`: the page is not shown, so no
   * listener at all is opened (see `householdManagerReads`). Defaults to true.
   */
  enabled?: boolean;
  currentMember: HouseholdMember | null;
  canListInvites: boolean;
  canReadAudit: boolean;
  canViewChores: boolean;
  /**
   * Holders of `household.manageMembers` read each member's protected contact
   * document (`members/{uid}/private/contact`) for the email shown on member
   * cards and the approval banner. Nobody else ever requests it.
   */
  canManageMembers?: boolean;
  /** The caller's own email (from their sign-in), shown on their own card. */
  ownEmail?: string | null;
  /** The household's first weekday (CA-16, `readWeekStartsOn`): "this week" for the member counts. */
  weekStartsOn?: 0 | 1;
  /** How many activity entries to read, newest first (HO-22: pages of AUDIT_PAGE_SIZE). */
  auditLimit?: number;
  /** The household's time zone (D-6): "open this week" counts from the household's today. */
  timeZone?: string | null;
};

const byNewest = <T extends { createdAt: string }>(a: T, b: T) =>
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

/**
 * Live Household Manager data. Each listener is opened only when the caller's
 * role can read that path under the rules, and each fails independently, so a
 * denied invite or audit read never blanks the member list.
 */
export function useHouseholdLiveData({ householdId: requestedHouseholdId, enabled = true, currentMember, canListInvites, canReadAudit, canViewChores, canManageMembers = false, ownEmail = null, weekStartsOn = 1, auditLimit = AUDIT_PAGE_SIZE, timeZone = null }: Options): HouseholdLiveData {
  const householdId = enabled ? requestedHouseholdId : undefined;
  const today = useHouseholdToday(timeZone);
  const [rawMembers, setRawMembers] = useState<HouseholdMember[] | null>(null);
  const [membersFailed, setMembersFailed] = useState(false);
  // Invite codes from two listeners, tagged with the household they were read for.
  const [inviteParts, setInviteParts] = useState<{ householdId: string; recent: InviteCode[]; unexpired: InviteCode[] }>({ householdId: '', recent: [], unexpired: [] });
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [auditHasMore, setAuditHasMore] = useState(false);
  const [weekStart, setWeekStart] = useState(() => startOfWeek(new Date(), weekStartsOn));
  // Chore listener results, keyed by household and week so a rollover or a new
  // household never shows the previous week's numbers.
  const choresKey = `${householdId ?? ''}|${weekStart.getTime()}`;
  const [choreParts, setChoreParts] = useState<ChoreParts>({ key: '' });
  // Contact documents by uid, tagged with the household they were read for.
  const [contacts, setContacts] = useState<{ householdId: string; byUid: Map<string, unknown> }>({ householdId: '', byUid: new Map() });

  // Move the "this week" boundary at local midnight on the household's first weekday
  // (CA-16), and re-check when a suspended or hidden tab comes back (timers may not fire
  // while suspended) or the household changes its week start.
  useEffect(() => {
    const sync = () => {
      const current = startOfWeek(new Date(), weekStartsOn);
      setWeekStart((prev) => (prev.getTime() === current.getTime() ? prev : current));
    };
    sync();
    const delay = Math.max(1000, startOfNextWeek(new Date(), weekStartsOn).getTime() - Date.now() + 1000);
    const timer = window.setTimeout(sync, Math.min(delay, 2 ** 31 - 1));
    const onVisible = () => { if (document.visibilityState === 'visible') sync(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', sync);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', sync);
    };
  }, [weekStart, weekStartsOn]);

  useEffect(() => {
    if (!householdId) return;
    const stops: Unsubscribe[] = [];
    // The household document (live name) comes from the auth context's own listener.
    // HH-07: pending applicants (role newuser) only for holders of household.manageMembers;
    // everyone else lists approved members only (the rules refuse them anything wider).
    stops.push(onSnapshot(
      canManageMembers ? collection(db, 'households', householdId, 'members') : listedMembersQuery(db, householdId),
      (snapshot) => {
        setRawMembers(snapshot.docs.map((d) => ({ ...d.data(), uid: d.id }) as HouseholdMember));
        setMembersFailed(false);
      },
      (error) => {
        console.error('Failed to load household members', error);
        setMembersFailed(true);
        setRawMembers((prev) => prev ?? []);
      },
    ));
    return () => stops.forEach((stop) => stop());
  }, [householdId, canManageMembers]);

  useEffect(() => {
    if (!householdId || !canListInvites) return;
    const read = (part: 'recent' | 'unexpired', q: Query) => onSnapshot(
      q,
      (snapshot) => {
        const codes = snapshot.docs.map((d) => ({ ...d.data(), id: d.id, expiresAt: inviteDateToIso(d.data().expiresAt) }) as InviteCode);
        setInviteParts((prev) => ({
          ...(prev.householdId === householdId ? prev : { householdId, recent: [], unexpired: [] }),
          [part]: codes,
        }));
      },
      (error) => console.error('Failed to load invite codes', error),
    );
    const codes = collection(db, 'inviteCodes');
    const stops = [
      // History: the newest codes only (HO-22; composite index householdId + createdAt desc
      // in firestore.indexes.json).
      read('recent', query(codes, where('householdId', '==', householdId), orderBy('createdAt', 'desc'), limit(INVITE_LIST_LIMIT))),
      // Every code that has not expired yet, however many were made since (composite index
      // householdId + expiresAt), so an active code is never cut off by the history limit.
      // The cutoff is a day before the device's time, so a device clock that runs ahead (by
      // up to a day) still reads every code the server would accept; the codes that ended in
      // that day are shown as history, and Firestore TTL removes them. Codes with a legacy
      // ISO-string expiry are not matched; they expired long ago.
      read('unexpired', query(codes, where('householdId', '==', householdId), where('expiresAt', '>', Timestamp.fromMillis(unexpiredInviteCutoffMs(Date.now()))))),
    ];
    return () => stops.forEach((stop) => stop());
  }, [canListInvites, householdId]);
  const invites = useMemo(
    () => (inviteParts.householdId === householdId ? mergeInviteLists(inviteParts.recent, inviteParts.unexpired) : []),
    [householdId, inviteParts],
  );

  useEffect(() => {
    if (!householdId || !canReadAudit) return;
    // Newest first, one page at a time (HO-22); every entry's createdAt is an ISO string.
    return onSnapshot(
      query(collection(db, 'households', householdId, 'auditLogs'), orderBy('createdAt', 'desc'), limit(auditLimit)),
      (snapshot) => {
        setAuditLogs(snapshot.docs.map((d) => ({ ...d.data(), id: d.id }) as AuditLog).sort(byNewest));
        setAuditHasMore(snapshot.size >= auditLimit);
      },
      (error) => console.error('Failed to load audit logs', error),
    );
  }, [auditLimit, canReadAudit, householdId]);

  useEffect(() => {
    if (!householdId || !canViewChores) return;
    // Single-field filters (no composite index): every open chore, plus this week's
    // completions by both timestamps the Chores module reads (`completionInstant`):
    // the server stamp `completedAtServer` (a Timestamp) and the legacy client
    // `completedAt` string. Documents missing a field are not returned by that
    // field's query; the other query covers them. A new `weekStart` re-subscribes all.
    const key = choresKey;
    const choresRef = collection(db, 'households', householdId, 'chores');
    const pick = (id: string, data: Record<string, unknown>): ChoreLike => ({
      id,
      assignedToUid: typeof data.assignedToUid === 'string' ? data.assignedToUid : '',
      assignedToEmail: typeof data.assignedToEmail === 'string' ? data.assignedToEmail : '',
      isCompleted: data.isCompleted === true,
      completedAt: typeof data.completedAt === 'string' ? data.completedAt : null,
      completedAtServer: data.completedAtServer ?? null,
      // HO3-9: what "open this week" needs (due day, and the series a generated day belongs to).
      dueDate: typeof data.dueDate === 'string' ? data.dueDate : '',
      originalDueDate: typeof data.originalDueDate === 'string' ? data.originalDueDate : '',
      ...(typeof data.templateId === 'string' ? { templateId: data.templateId } : {}),
      ...(typeof data.sourceType === 'string' ? { sourceType: data.sourceType as ChoreLike['sourceType'] } : {}),
      ...(typeof data.occurrenceKey === 'string' ? { occurrenceKey: data.occurrenceKey } : {}),
      ...(Array.isArray(data.roomIds) ? { roomIds: data.roomIds.filter((id): id is string => typeof id === 'string') } : {}),
    });
    const listen = (part: 'open' | 'server' | 'legacy', q: Query) => onSnapshot(
      q,
      (snapshot) => setChoreParts((prev) => ({
        ...(prev.key === key ? prev : { key, failed: false }),
        [part]: snapshot.docs.map((d) => pick(d.id, d.data())),
      })),
      (error) => {
        console.warn('Member chore stats unavailable', error);
        setChoreParts((prev) => ({ ...(prev.key === key ? prev : { key }), failed: true }));
      },
    );
    const stops = [
      listen('open', query(choresRef, where('isCompleted', '==', false))),
      listen('server', query(choresRef, where('completedAtServer', '>=', Timestamp.fromDate(weekStart)))),
      listen('legacy', query(choresRef, where('completedAt', '>=', weekStart.toISOString()))),
    ];
    return () => stops.forEach((stop) => stop());
  }, [canViewChores, choresKey, householdId, weekStart]);

  // One listener per member, only for member managers. A missing or unreadable
  // contact document is simply absent: the card then shows no email. Membership
  // records carry no email.
  const contactUids = useMemo(
    // Kid profiles (kind 'identity') have no contact document.
    () => (canManageMembers && rawMembers ? rawMembers.filter((m) => m.kind !== 'identity').map((m) => m.uid).sort().join('|') : ''),
    [canManageMembers, rawMembers],
  );
  useEffect(() => {
    if (!householdId || !contactUids) return;
    const stops = contactUids.split('|').map((uid) => onSnapshot(
      doc(db, 'households', householdId, 'members', uid, 'private', 'contact'),
      (snapshot) => setContacts((prev) => {
        const byUid = new Map(prev.householdId === householdId ? prev.byUid : []);
        if (snapshot.exists()) byUid.set(uid, snapshot.data());
        else byUid.delete(uid);
        return { householdId, byUid };
      }),
      () => setContacts((prev) => {
        if (prev.householdId !== householdId || !prev.byUid.has(uid)) return prev;
        const byUid = new Map(prev.byUid);
        byUid.delete(uid);
        return { householdId, byUid };
      }),
    ));
    return () => stops.forEach((stop) => stop());
  }, [contactUids, householdId]);

  const members = useMemo(() => {
    if (!rawMembers) return [];
    const readable = canManageMembers && contacts.householdId === householdId ? contacts.byUid : null;
    const list = readable ? withContactEmails(rawMembers, readable) : [...rawMembers];
    // Without list access (or before it loads) the caller still sees themselves.
    if (currentMember && !list.some((m) => m.uid === currentMember.uid)) list.push(currentMember);
    // Everyone sees their own email on their own card, from their sign-in.
    const own = ownEmail && currentMember ? list.findIndex((m) => m.uid === currentMember.uid && !m.email) : -1;
    if (own >= 0) list[own] = { ...list[own], email: ownEmail! };
    return sortMembers(list);
  }, [canManageMembers, contacts, currentMember, householdId, ownEmail, rawMembers]);

  // Stats exist only when all three chore listeners answered for this household and
  // week, and none failed: a failed or pending read is never shown as 0 done / 0 open.
  const parts = choreParts.key === choresKey ? choreParts : { key: choresKey };
  const choreStatsReady = canViewChores && !parts.failed && Boolean(parts.open && parts.server && parts.legacy);
  const choreStats = useMemo(
    () => (choreStatsReady
      ? choreStatsByMember(mergeChoresById(parts.open!, parts.server!, parts.legacy!), members, weekStart, today)
      : new Map<string, MemberChoreStats>()),
    [choreStatsReady, parts.open, parts.server, parts.legacy, members, weekStart, today],
  );

  return {
    members,
    invites: canListInvites ? invites : [],
    auditLogs: canReadAudit ? auditLogs : [],
    auditHasMore: canReadAudit && auditHasMore,
    choreStats,
    choreStatsReady,
    loading: rawMembers === null,
    membersFailed,
  };
}
