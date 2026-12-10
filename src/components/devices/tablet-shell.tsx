'use client';

// The registered wall tablet's shell (docs/modules/devices/README.md, "Tablet shell";
// design 13, 14; WT-14, WT-16, WT-19, D-T1-D-T18). Rendered by AuthProvider instead of
// the app for a device principal only (never by viewport size, WT-12b), so the personal
// header, account menu, Profile, push manager and command palette never mount on a
// tablet (WT-10, WT-14k). The service worker is registered (offline and new-build
// detection, `TabletUpdateWatcher`); no push subscription or token is ever requested.
//
// TabletShell → TabletRuntime (the tablet's own record, its household, the roster and the
// household-wide notices from the server; heartbeat; push clearing; revocation observed
// and cleared) → TabletFrame (the state machine, timers, rail, top bar, views, "Who's
// here?", PIN pad, ambient, night dimming, keep-awake, idle reload). Every write on a
// tablet is refused until the device actions exist (F4): the action pipeline and the
// offline queue are in place for them.

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import dynamic from 'next/dynamic';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { signOut } from 'firebase/auth';
import { MonitorSmartphone, WifiOff } from 'lucide-react';
import { auth } from '@/lib/firebase-app';
import type { Principal } from '@/lib/devices/principal';
import { deviceHeartbeatAction, devicePinStatusAction, endPinSessionAction } from '@/app/devices/actions';
import { browserPushClearDeps, clearPushState } from '@/lib/devices/push-clear';
import { readDeviceSettings } from '@/lib/devices/settings';
import { forgetHouseholdOnDevice } from '@/lib/auth/household-scope';
import {
  DEVICE_ENDED_KEY,
  DEVICE_NOTICES_LIMIT,
  EXIT_TIMEOUT_MS,
  clearTabletSession,
  decideSessionEnd,
  withTimeout,
  exitGateSettle,
  exitGateSignal,
  type ExitGate,
  destinationAfter,
  deviceNotificationCategories,
  parseDeviceNotice,
  type SessionEnd,
  type SessionSignal,
} from '@/lib/devices/device-session';
import { deleteDeviceDatabase } from '@/lib/devices/device-store';
import { LISTED_MEMBER_ROLES } from '@/lib/household/listed-member-roles';
import { tabletListener, TABLET_DENIED_RECOVERY_MS } from '@/lib/devices/tablet-listener';
import { setPetListenerRecovery } from '@/lib/pets/live-listener';
import type { DocumentSnapshot, QuerySnapshot } from 'firebase/firestore';
import { forgetTabletMarker, markTabletBrowser } from '@/lib/devices/former-tablet';
import { readQuietHours } from '@/lib/devices/quiet-hours';
import { readWeekStartsOn } from '@/lib/chores/week-start';
import { readPointsPinPolicy, policyOf, requiredLevel, deviceRefusalResponse, noTabletPinMessage, type DeviceRefusal } from '@/lib/devices/action-policy';
import { rosterFrom, nextPassEndAt, serverClockOffsetMs, isOwnerOrAdmin, personMayUse, type RosterDoc, type RosterPerson } from '@/lib/devices/roster';
import {
  currentActor,
  initialShellState,
  nextShellDeadline,
  onlyIdleRestarted,
  shellReducer,
  shellTimersFrom,
  type ShellEvent,
  type ShellState,
  type ShellTimers,
  initialNavigationState,
  navigationReducer,
  type NavigationEvent,
} from '@/lib/devices/shell-state';
import { activeFace } from '@/lib/devices/face-memory';
import { pathOfView, resolveTabletPath, sameView, startView, type KnownTargets } from '@/lib/devices/start-page';
import { watchKeepAwake, type WakeLockApi } from '@/lib/devices/wake-lock';
import { isShellBusy, subscribeShellBusy, whileBusy } from '@/lib/shell/busy';
import { browserBackStack } from '@/lib/shell/back-stack';
import { useShellBusy } from '@/hooks/use-shell-busy';
import { DashboardScopeProvider, type DashboardScope } from '@/lib/dashboard/dashboard-scope';
import { useDashboardData } from '@/lib/dashboard/use-dashboard-data';
import { setDeviceWeather } from '@/lib/dashboard/use-weather';
import { AppearanceProvider, useAppearance } from '@/components/appearance-provider';
import { toast } from '@/hooks/use-toast';
import { appearanceFromRecord, devicePermissions, weatherFromRecord } from '@/lib/devices/tablet-settings-apply';
import type { DeviceSettings } from '@/lib/devices/types';
import {
  TabletContext,
  type DeviceNotice,
  type TabletActionAnswer,
  type TabletActionOutcome,
  type TabletActionRequest,
  type TabletActor,
  type TabletContextValue,
  type TabletHousehold,
} from './tablet-context';
import { TabletRail } from './tablet-rail';
import { TabletTopBar } from './tablet-top-bar';
import { TabletView as TabletViewContent } from './tablet-views';
import { WhoIsHereDialog } from './who-is-here';
import { PinPadDialog } from './pin-pad';
import { AmbientScreen, QuietHoursDim } from './tablet-overlays';
import { canSend, useDeviceActions } from './use-device-actions';
import { FeedAgainPrompt } from './feed-again-prompt';
import { createPromptQueue } from '@/lib/devices/prompt-queue';
import type { DoseAgainCheck, FeedAgainCheck } from '@/lib/devices/device-action-answers';
import { doseConfirmOf, doseRepeatReason } from '@/lib/pets/medication-course';
import { feedAgainReason } from '@/lib/pets/feed-decision';
import { feedConfirmOf } from '@/lib/pets/feed-plan';
import { TabletUpdateWatcher } from './tablet-update-watcher';
import { noteIfVersionSkew } from '@/lib/shell/version-skew';

const TabletSettingsDialog = dynamic(() => import('./tablet-settings').then((mod) => mod.TabletSettingsDialog), { ssr: false });
const TabletQuickAdd = dynamic(() => import('./tablet-quick-add').then((mod) => mod.TabletQuickAdd), { ssr: false });
const Toaster = dynamic(() => import('@/components/ui/toaster').then((mod) => mod.Toaster), { ssr: false });
// SL-24: a one-line "HomeHub updated" after the tablet reloaded itself for a new build.
const UpdatedMoment = dynamic(() => import('@/components/shell/updated-moment').then((mod) => mod.UpdatedMoment), { ssr: false });

type TabletPrincipal = Exclude<Principal, { kind: 'personal' }>;

const HEARTBEAT_EVERY_MS = 5 * 60 * 1000;
const BUILD_ID = process.env.NEXT_PUBLIC_HOMEHUB_BUILD_ID || 'unknown';
/** Admin-PIN capabilities need a session at most 30 s old; the tablet re-asks a little earlier. */
const FRESH_PIN_MS = 25_000;

export default function TabletShell({ principal }: { principal: TabletPrincipal }) {
  if (principal.kind !== 'device') {
    // Unresolved claims (offline restore with an expired token): nothing is read or sent
    // until AuthProvider has them.
    return <TabletMessage title="HomeHub can't be reached right now" body="This screen tries again when the connection returns." offline />;
  }
  // Keyed by the session: another household, device record or generation starts from nothing.
  return <TabletRuntime key={`${principal.householdId}/${principal.deviceId}/${principal.generation}`} householdId={principal.householdId} deviceId={principal.deviceId} generation={principal.generation} />;
}

function TabletMessage({ title, body, offline }: { title: string; body: string; offline?: boolean }) {
  return (
    <main className="flex min-h-svh flex-1 items-center justify-center p-6" data-testid="tablet-message">
      <section className="max-w-md space-y-4 text-center" aria-live="polite">
        {offline ? <WifiOff aria-hidden className="mx-auto h-12 w-12 text-muted-foreground" /> : <MonitorSmartphone aria-hidden className="mx-auto h-12 w-12 text-primary" />}
        <h1 className="font-headline text-3xl">{title}</h1>
        <p className="text-lg text-muted-foreground">{body}</p>
      </section>
    </main>
  );
}

/** Where the tablet session is stopped from (listeners) and how it ended. */
let endingSession = false;

function TabletRuntime({ householdId, deviceId, generation }: { householdId: string; deviceId: string; generation: number }) {
  const [settings, setSettings] = useState<DeviceSettings | null>(null);
  const [household, setHousehold] = useState<TabletHousehold | null>(null);
  const [roster, setRoster] = useState<RosterPerson[]>([]);
  // The last members snapshot, so the roster can be rebuilt when a guest pass ends (no
  // snapshot arrives then; WT-21): a timer at the next pass end, re-armed after each.
  // Ends are judged by the server's clock (offset learned from each heartbeat), never the
  // tablet's own, which may run ahead.
  const [memberDocs, setMemberDocs] = useState<RosterDoc[]>([]);
  const memberDocsRef = useRef<RosterDoc[]>([]);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const clockOffsetRef = useRef(0);
  const [passTick, setPassTick] = useState(0);
  useEffect(() => {
    const now = Date.now() + clockOffsetMs;
    const at = nextPassEndAt(memberDocs, now);
    if (at === null) return;
    const timer = window.setTimeout(() => {
      setRoster(rosterFrom(memberDocs, Date.now() + clockOffsetMs));
      setPassTick((tick) => tick + 1);
    }, Math.min(Math.max(0, at - now) + 250, 2 ** 31 - 1));
    return () => window.clearTimeout(timer);
  }, [memberDocs, passTick, clockOffsetMs]);
  const learnServerClock = useCallback((serverNow: unknown, sentAt: number) => {
    const offset = serverClockOffsetMs(serverNow, sentAt, Date.now());
    if (Math.abs(offset - clockOffsetRef.current) < 1000) return;
    clockOffsetRef.current = offset;
    setClockOffsetMs(offset);
    setRoster(rosterFrom(memberDocsRef.current, Date.now() + offset));
  }, []);
  const [noticesByCategory, setNoticesByCategory] = useState<Record<string, DeviceNotice[]>>({});
  // A source that returned its full window (the latest DEVICE_NOTICES_LIMIT) may have older notices.
  const [noticesWindowFull, setNoticesWindowFull] = useState<Record<string, boolean>>({});
  const [ending, setEnding] = useState(false);
  const stops = useRef<Array<() => void>>([]);
  const exitGate = useRef<ExitGate>({ inFlight: null, deferred: null });

  const stopListeners = useCallback(() => {
    stops.current.forEach((stop) => { try { stop(); } catch { /* already stopped */ } });
    stops.current = [];
  }, []);

  /** Section 13: clear everything this browser holds for the tablet, in order, then leave. */
  const clearAndLeave = useCallback((reason: SessionEnd) => {
    if (endingSession) return;
    endingSession = true;
    setEnding(true);
    void clearTabletSession({
      'stop-listeners': stopListeners,
      // The PIN secret and face memory live only in this page's memory: the hard navigation
      // below drops them; the server already refuses the old generation.
      'end-pin-and-face': () => undefined,
      'delete-device-database': () => deleteDeviceDatabase(),
      'forget-household': () => forgetHouseholdOnDevice(null),
      'clear-firestore': async () => {
        const { clearLocalFirestoreCache } = await import('@/lib/firebase');
        await clearLocalFirestoreCache();
      },
      'clear-push': () => clearPushState(browserPushClearDeps()),
      'forget-tablet-marker': () => forgetTabletMarker(),
      'sign-out': () => signOut(auth),
      'set-note': () => {
        try {
          if (reason !== 'personal-sign-in') window.sessionStorage.setItem(DEVICE_ENDED_KEY, reason);
        } catch {
          // Storage blocked: the setup screen shows without the note.
        }
      },
      // A full load: Firestore was terminated above and cannot be reused in this page.
      // Dialogs closing as the shell unmounts must not take their history entries back after
      // this: a traversal would cancel the load (Android, 2026-11-23).
      'navigate': () => {
        browserBackStack()?.leave();
        window.location.replace(new URL(destinationAfter(reason), window.location.origin).href);
      },
    });
  }, [stopListeners]);

  /** Any session end; while this tablet's own exit is in flight it waits for the exit's result. */
  const endSession = useCallback((end: SessionEnd) => {
    const { gate, endNow } = exitGateSignal(exitGate.current, end);
    exitGate.current = gate;
    if (endNow) clearAndLeave(endNow);
  }, [clearAndLeave]);

  /**
   * Runs one of this tablet's exits; the note and destination come from the exit, not the
   * race. The hold-back lasts at most EXIT_TIMEOUT_MS: a call that does not answer by then
   * counts as failed, and any session end that arrived meanwhile applies.
   */
  const runExit = useCallback(async <T extends { ok: boolean }>(end: SessionEnd, call: () => Promise<T>): Promise<T> => {
    exitGate.current = { inFlight: end, deferred: null };
    let ok = false;
    try {
      const result = await withTimeout(call(), EXIT_TIMEOUT_MS, 'tablet exit');
      ok = result.ok;
      return result;
    } finally {
      const { gate, endNow } = exitGateSettle(exitGate.current, ok);
      exitGate.current = gate;
      if (endNow) clearAndLeave(endNow);
    }
  }, [clearAndLeave]);

  const signal = useCallback((value: SessionSignal) => {
    const end = decideSessionEnd(value, generation);
    if (end) endSession(end);
  }, [endSession, generation]);

  /**
   * A denied read means removal (section 13), but App Check or a token refresh can also
   * deny a read for a moment. The server's verdict decides: the heartbeat answers
   * `device_revoked` / `household_deleting` for a removed tablet; anything else keeps the
   * session and the listeners start again later.
   */
  const confirmDenied = useCallback(async () => {
    try {
      const user = auth.currentUser;
      if (!user) return signal({ kind: 'signed-out' });
      const result = await deviceHeartbeatAction({ idToken: await user.getIdToken(), householdId, appVersion: BUILD_ID });
      if (!result.ok) signal({ kind: 'refusal', code: result.code });
    } catch {
      // Unreachable: try again later.
    }
  }, [householdId, signal]);


  // The tablet's own record, its household and the roster, from the server (SL-3b). Every
  // listener retries on its own (tabletListener); a settled denial of the record or the
  // household asks the server whether the tablet was removed.
  useEffect(() => {
    if (endingSession) return;
    let stopped = false;
    void Promise.all([import('@/lib/firebase'), import('firebase/firestore')]).then(([{ db }, fs]) => {
      if (stopped) return;
      const { doc, collection, onSnapshot } = fs;
      const recordRef = doc(db, 'households', householdId, 'devices', deviceId);
      const householdRef = doc(db, 'households', householdId);
      const fromServer = (snapshot: { metadata: { fromCache: boolean } }) => !snapshot.metadata.fromCache;
      const denied = () => { void confirmDenied(); };
      stops.current.push(tabletListener<DocumentSnapshot>(
        (next, error) => onSnapshot(recordRef, { includeMetadataChanges: true }, next, error),
        {
          confirmed: fromServer,
          onDenied: denied,
          next: (snapshot) => {
            signal({ kind: 'record', fromCache: snapshot.metadata.fromCache, exists: snapshot.exists(), status: snapshot.get('status'), generation: snapshot.get('generation'), endedReason: snapshot.get('endedReason') });
            if (snapshot.exists() && snapshot.get('status') === 'active' && snapshot.get('generation') === generation) setSettings(readDeviceSettings(snapshot.data()));
          },
        },
      ).stop);
      stops.current.push(tabletListener<DocumentSnapshot>(
        (next, error) => onSnapshot(householdRef, { includeMetadataChanges: true }, next, error),
        {
          confirmed: fromServer,
          onDenied: denied,
          next: (snapshot) => {
            signal({ kind: 'household', fromCache: snapshot.metadata.fromCache, exists: snapshot.exists(), deleting: Boolean(snapshot.get('deletingAt')) });
            if (!snapshot.exists()) return;
            const data = snapshot.data() ?? {};
            setHousehold({
              name: typeof data.name === 'string' && data.name.trim() ? data.name : 'Home',
              timeZone: typeof data.timeZone === 'string' ? data.timeZone : 'America/Chicago',
              quietHours: readQuietHours(data.quietHours),
              weekStartsOn: readWeekStartsOn(data.weekStartsOn),
              pointsPin: readPointsPinPolicy(data as { devicePolicy?: { pointsPin?: unknown } }),
            });
          },
        },
      ).stop);
      stops.current.push(tabletListener<QuerySnapshot>(
        // HH-07: a tablet never lists pending applicants.
        (next, error) => onSnapshot(fs.query(collection(db, 'households', householdId, 'members'), fs.where('role', 'in', [...LISTED_MEMBER_ROLES])), { includeMetadataChanges: true }, next, error),
        {
          confirmed: fromServer,
          next: (snapshot) => {
            const docs = snapshot.docs.map((d) => ({ id: d.id, data: d.data() }));
            memberDocsRef.current = docs;
            setMemberDocs(docs);
            setRoster(rosterFrom(docs, Date.now() + clockOffsetRef.current));
          },
        },
      ).stop);
    });
    return () => {
      stopped = true;
      stopListeners();
    };
  }, [confirmDenied, deviceId, generation, householdId, signal, stopListeners]);

  // The six household-wide notification listeners (5.6): one per enabled source, each retrying on its own.
  const sectionsKey = settings ? JSON.stringify(settings.sections) : '';
  useEffect(() => {
    if (!settings || endingSession) return;
    let stopped = false;
    const local: Array<() => void> = [];
    void Promise.all([import('@/lib/firebase'), import('firebase/firestore')]).then(([{ db }, fs]) => {
      if (stopped) return;
      const { collection, limit, onSnapshot, orderBy, query, where } = fs;
      const categories = deviceNotificationCategories(settings.sections);
      setNoticesByCategory((previous) => Object.fromEntries(Object.entries(previous).filter(([category]) => categories.includes(category as never))));
      for (const category of categories) {
        const q = query(
          collection(db, 'households', householdId, 'notifications'),
          where('audience', 'array-contains', '*'),
          where('category', '==', category),
          orderBy('createdAt', 'desc'),
          limit(DEVICE_NOTICES_LIMIT),
        );
        local.push(tabletListener<QuerySnapshot>(
          (next, error) => onSnapshot(q, { includeMetadataChanges: true }, next, error),
          {
            confirmed: (snapshot) => !snapshot.metadata.fromCache,
            next: (snapshot) => {
              const notices = snapshot.docs.map((d) => parseDeviceNotice(d.id, d.data(), Date.now())).filter((notice): notice is DeviceNotice => notice !== null);
              setNoticesByCategory((previous) => ({ ...previous, [category]: notices }));
              setNoticesWindowFull((previous) => ({ ...previous, [category]: snapshot.size >= DEVICE_NOTICES_LIMIT }));
            },
          },
        ).stop);
      }
    });
    return () => {
      stopped = true;
      local.forEach((stop) => stop());
    };
    // `sectionsKey` stands for settings.sections.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [householdId, sectionsKey]);

  // Heartbeat: at start, when visible, on reconnect, every 5 minutes while visible.
  useEffect(() => {
    const beat = async () => {
      if (document.visibilityState !== 'visible' || !auth.currentUser || endingSession) return;
      try {
        const idToken = await auth.currentUser.getIdToken();
        const sentAt = Date.now();
        const result = await deviceHeartbeatAction({ idToken, householdId, appVersion: BUILD_ID });
        if (!result.ok) signal({ kind: 'refusal', code: result.code });
        else learnServerClock(result.data.serverNow, sentAt);
      } catch (error) {
        // Version skew (EH-2: a deploy since this page loaded) is reported so the tablet reloads
        // when idle instead of waiting for the next update check; otherwise offline or
        // unreachable, and the next beat tries again.
        noteIfVersionSkew(error);
      }
    };
    void beat();
    const timer = window.setInterval(beat, HEARTBEAT_EVERY_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') void beat(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', beat);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', beat);
    };
  }, [householdId, learnServerClock, signal]);

  // "This browser is a tablet": if the session ends while the shell is not running, the
  // signed-out app finishes the clearing (src/lib/devices/former-tablet.ts).
  useEffect(() => { markTabletBrowser(); }, []);

  // A tablet never holds a push subscription: retried at every start until it succeeds (S5, WT-10a).
  useEffect(() => {
    void clearPushState(browserPushClearDeps()).then((result) => {
      if (!result.ok) console.warn('Leftover push state could not be fully cleared yet.', result.errors.join('; '));
    });
  }, []);

  // The Auth user signing out (refresh refused, user deleted or disabled) ends the session.
  useEffect(() => auth.onAuthStateChanged((user) => {
    if (!user && !endingSession) signal({ kind: 'signed-out' });
  }), [signal]);

  const notices = useMemo(() => {
    const seen = new Map<string, DeviceNotice>();
    Object.values(noticesByCategory).flat().forEach((notice) => seen.set(notice.id, notice));
    return [...seen.values()].sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
  }, [noticesByCategory]);

  if (ending) return <TabletMessage title="Signing this tablet out" body="Clearing this tablet's household data…" />;
  if (!settings || !household) return <TabletMessage title="This tablet is set up" body="Connecting to your household…" />;

  const scope: DashboardScope = {
    kind: 'device',
    householdId,
    householdName: household.name,
    timeZone: household.timeZone,
    weekStartsOn: household.weekStartsOn,
    uid: '',
    email: '',
    greetingName: null,
    permissions: devicePermissions(settings.sections),
    seasonal: settings.display.seasonal,
  };

  return (
    <AppearanceProvider>
      <ComfortSync settings={settings} />
      <DashboardScopeProvider value={scope}>
        <Suspense fallback={null}>
          <TabletFrame
            householdId={householdId}
            deviceId={deviceId}
            generation={generation}
            settings={settings}
            household={household}
            roster={roster}
            notices={notices}
            noticesComplete={!Object.entries(noticesWindowFull).some(([category, full]) => full && deviceNotificationCategories(settings.sections).includes(category as never))}
            endSession={endSession}
            runExit={runExit}
          />
        </Suspense>
      </DashboardScopeProvider>
      <Toaster tablet />
      <UpdatedMoment tablet />
    </AppearanceProvider>
  );
}

/** Comfort settings from the record (D-T2): theme, text size (115 % by default), motion, sound. */
function ComfortSync({ settings }: { settings: DeviceSettings }) {
  const { setPreferences } = useAppearance();
  // Every value from the record (tablet-settings-apply.ts): a previous personal session's
  // colour preset, haptics or text size on this browser never carries over.
  const appearanceKey = JSON.stringify(appearanceFromRecord(settings.comfort));
  useEffect(() => {
    setPreferences(JSON.parse(appearanceKey));
  }, [setPreferences, appearanceKey]);
  // Weather from the record's display settings, never a person's preference (S12, HP-18b).
  const weatherKey = JSON.stringify(weatherFromRecord(settings.display));
  useEffect(() => {
    setDeviceWeather(JSON.parse(weatherKey));
  }, [weatherKey]);
  // Kiosk behaviour on the shell (WT-14h/i): no pull-to-refresh, heavy effects off.
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-kiosk', '');
    return () => root.removeAttribute('data-kiosk');
  }, []);
  return null;
}

type Prompt =
  | { kind: 'who'; purpose: 'admin' | 'action'; title: string; resolve: (person: RosterPerson | null) => void }
  | { kind: 'pin'; person: RosterPerson; resolve: (sessionId: string | null) => void }
  | { kind: 'feed-again'; title: string; body: string; yesLabel?: string; resolve: (yes: boolean) => void };


function TabletFrame(props: {
  householdId: string;
  deviceId: string;
  generation: number;
  settings: DeviceSettings;
  household: TabletHousehold;
  roster: RosterPerson[];
  notices: DeviceNotice[];
  noticesComplete: boolean;
  endSession: (end: SessionEnd) => void;
  runExit: TabletContextValue['runExit'];
}) {
  const { householdId, deviceId, generation, settings, household, roster, notices, noticesComplete, endSession, runExit } = props;
  // Section views need the uncapped facts (never the dashboard's previews).
  const data = useDashboardData(true, { sections: true });
  // The Pets readers the pet sheet shares with the personal app keep recovering a refused
  // listener here, as the tablet's own listeners do (TABLET_DENIED_RECOVERY_MS).
  useEffect(() => {
    setPetListenerRecovery(TABLET_DENIED_RECOVERY_MS);
    return () => setPetListenerRecovery(null);
  }, []);
  const sectionFacts = data.sectionFacts ?? {};
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();

  // --- State machine and timers (14.2, 14.3) --------------------------------
  const [shell, setShell] = useState<ShellState>(() => initialShellState(Date.now()));
  const shellRef = useRef(shell);
  const timers = useMemo<ShellTimers>(() => shellTimersFrom(settings.idle), [settings.idle]);
  const timersRef = useRef(timers);
  useEffect(() => { timersRef.current = timers; }, [timers]);
  // One dialog at a time, every question answered or cancelled (`prompt-queue.ts`): two
  // actions asking at once (two pets fed before the first answer) each wait their turn.
  const [prompts] = useState(() => createPromptQueue<Prompt>());
  const shown = useSyncExternalStore(prompts.subscribe, prompts.current, prompts.current);
  const prompt = shown?.prompt ?? null;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);

  const known: KnownTargets = useMemo(() => ({
    roomIds: sectionFacts.chores ? new Set(sectionFacts.chores.rooms.map((room) => room.id)) : undefined,
    listIds: sectionFacts.shopping ? new Set(sectionFacts.shopping.lists.map((list) => list.id)) : undefined,
  }), [sectionFacts.chores, sectionFacts.shopping]);

  const startPath = useCallback(() => pathOfView(startView(settings.startPage, settings.sections, known).view), [known, settings.sections, settings.startPage]);

  const closePrompts = useCallback(() => {
    prompts.cancelAll();
    setSettingsOpen(false);
    setQuickAddOpen(false);
  }, [prompts]);

  const idToken = useCallback(async () => {
    const user = auth.currentUser;
    if (!user) throw new Error('signed out');
    return user.getIdToken();
  }, []);

  const apply = useCallback((event: ShellEvent) => {
    const previous = shellRef.current;
    const { state, effects } = shellReducer(previous, event, timersRef.current);
    shellRef.current = state;
    // EH-8: a tap that only restarts the idle period re-renders nothing. The deadline timer,
    // armed from the last rendered state, fires early, finds nothing due and renders this
    // state once, which re-arms it from the new idle period.
    if (!onlyIdleRestarted(previous, state)) setShell(state);
    for (const effect of effects) {
      if (effect.kind === 'end-pin-session') {
        void idToken().then((token) => endPinSessionAction({ idToken: token, householdId, pinSessionId: effect.sessionId })).catch(() => undefined);
      } else if (effect.kind === 'go-start-page') {
        // Idle return: dialogs close safely (nothing busy holds them) and the start page shows.
        closePrompts();
        router.replace(startPath());
      }
    }
  }, [closePrompts, householdId, idToken, router, startPath]);

  // Input starts a new idle period. A tap on the ambient screen wakes it there (never acts).
  useEffect(() => {
    const onInput = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('[data-ambient]')) return;
      apply({ type: 'input', now: Date.now() });
    };
    document.addEventListener('pointerdown', onInput, true);
    document.addEventListener('keydown', onInput, true);
    return () => {
      document.removeEventListener('pointerdown', onInput, true);
      document.removeEventListener('keydown', onInput, true);
    };
  }, [apply]);

  // One timer to the next deadline; a busy shell ticks again as soon as it is idle.
  useEffect(() => {
    const deadline = nextShellDeadline(shell, timers);
    const tick = () => apply({ type: 'tick', now: Date.now(), busy: isShellBusy() });
    const stopBusy = subscribeShellBusy((busy) => { if (!busy) tick(); });
    const id = deadline === null ? null : window.setTimeout(tick, Math.max(0, deadline - Date.now()) + 50);
    return () => {
      stopBusy();
      if (id !== null) window.clearTimeout(id);
    };
  }, [apply, shell, timers]);

  // --- Navigation, start page and section rules (14.5, 4.2) ------------------
  const requested = `${pathname}${search.toString() ? `?${search.toString()}` : ''}`;
  const resolved = resolveTabletPath(requested, settings, known);
  const view = resolved.view;
  const target = pathOfView(view);
  // Deferred navigation (pure: navigationReducer). A new start page, or a section switched
  // off under the current page, navigates as soon as nothing is busy; data updates meanwhile
  // never cancel it, and a start-page change counts as applied only when it runs (WT-4i, 4.2).
  const busy = useShellBusy();
  const startKey = JSON.stringify(settings.startPage);
  const navState = useRef(initialNavigationState(startKey));
  const latest = useRef({ startPath, target, startKey });
  useEffect(() => { latest.current = { startPath, target, startKey }; });
  const stepNavigation = useCallback((event: NavigationEvent) => {
    const result = navigationReducer(navState.current, event, latest.current.startKey);
    navState.current = result.state;
    if (result.navigate === 'start-page') router.replace(latest.current.startPath());
    else if (result.navigate === 'leave-page') router.replace(latest.current.target);
  }, [router]);
  useEffect(() => {
    stepNavigation({ type: 'start-page', startKey });
    stepNavigation(resolved.redirected ? { type: 'leave-page' } : { type: 'page-allowed' });
    stepNavigation({ type: 'tick', busy });
  }, [busy, resolved.redirected, startKey, stepNavigation, target]);

  const navigate = useCallback((path: string) => {
    const next = resolveTabletPath(path, settings, known).view;
    if (!sameView(next, view)) router.push(pathOfView(next));
  }, [known, router, settings, view]);

  // --- People, PINs and the action pipeline ---------------------------------
  const person = useCallback((uid: string | null | undefined) => roster.find((p) => p.uid === uid) ?? null, [roster]);

  const askPerson = useCallback((purpose: 'admin' | 'action', title: string) =>
    prompts.ask<RosterPerson | null>((finish) => ({ kind: 'who', purpose, title, resolve: finish }), null), [prompts]);

  const askPin = useCallback((who: RosterPerson) =>
    prompts.ask<string | null>((finish) => ({ kind: 'pin', person: who, resolve: finish }), null), [prompts]);

  // A PIN-level action for someone with no tablet PIN (D6): said at once (no pad that can only
  // refuse); 'no-pin' lets the caller offer someone else. A status that can't be read (offline,
  // an outage) falls back to the pad, whose own refusal still says so.
  const pinFor = useCallback(async (who: RosterPerson): Promise<string | null | 'no-pin'> => {
    try {
      const status = await devicePinStatusAction({ idToken: await idToken(), householdId, actorUid: who.uid });
      if (status.ok && !status.data.hasPin) {
        toast({ variant: 'destructive', description: noTabletPinMessage(who.name) });
        return 'no-pin';
      }
    } catch {
      // The pad decides.
    }
    return askPin(who);
  }, [askPin, householdId, idToken]);

  // "Feed again?" (PE-23g, D-P5): the server's check, bound to the state it was shown for; the
  // answer goes back with the same opId. Asked on the tablet for every feeding entry point.
  const askFeedAgain = useCallback(async (check: FeedAgainCheck, petName: string): Promise<Record<string, unknown> | null> => {
    const since = check.staleConfirm ? 'Someone fed since you were asked. ' : '';
    const yes = await prompts.ask<boolean>((finish) => ({
      kind: 'feed-again',
      title: `Feed ${petName} again?`,
      body: `${since}${feedAgainReason(check, petName, new Date(), null, household.timeZone)}`,
      resolve: finish,
    }), false);
    return yes ? { confirm: feedConfirmOf(check) } : null;
  }, [household.timeZone, prompts]);

  // "Already given?" (PE-24k): the server's check for a dose, bound to the dose it named; the
  // answer goes back with the same opId (a newer dose since: asked again, naming it).
  const askDoseAgain = useCallback(async (check: DoseAgainCheck): Promise<Record<string, unknown> | null> => {
    const since = check.staleConfirm ? 'Someone recorded a dose since you were asked. ' : '';
    const yes = await prompts.ask<boolean>((finish) => ({
      kind: 'feed-again',
      title: 'Already given?',
      body: `${since}${doseRepeatReason(check.check, new Date(), household.timeZone)} Record another dose anyway?`,
      yesLabel: 'Record again',
      resolve: finish,
    }), false);
    return yes ? { confirm: doseConfirmOf(check.check) } : null;
  }, [household.timeZone, prompts]);

  const message = useCallback((code: DeviceRefusal, who?: RosterPerson | null, retryAfterSec?: number) => {
    const response = deviceRefusalResponse(code, { name: who?.name, kid: who?.role === 'child', retryAfterSec });
    if (response.kind === 'revoked') return endSession(code === 'household_deleting' ? 'household-deleted' : 'removed');
    if (response.kind === 'message') {
      if (response.clearFace) apply({ type: 'done' });
      toast({ description: response.message, variant: response.retry ? undefined : 'destructive' });
    }
  }, [apply, endSession]);

  // An admin unlock in progress ("Who's here?" then the PIN pad): other dialogs stay aside
  // for the whole flow, also in the moment between the picker closing and the pad opening.
  const [unlocking, setUnlocking] = useState(0);
  const unlockAdmin = useCallback(async (reason: string, actorUid?: string): Promise<TabletActor | null> => {
    const who = (actorUid ? person(actorUid) : null) ?? await askPerson('admin', reason);
    if (!who) return null;
    if (!isOwnerOrAdmin(who)) {
      message('admin_pin_required');
      return null;
    }
    apply({ type: 'pick', memberUid: who.uid, now: Date.now() });
    // Always a fresh verify for admin-PIN capabilities (S9).
    const current = shellRef.current.pin;
    if (current && current.memberUid === who.uid && Date.now() - current.unlockedAt < FRESH_PIN_MS) return { actorUid: who.uid, pinSessionId: current.sessionId };
    const sessionId = await pinFor(who);
    return sessionId && sessionId !== 'no-pin' ? { actorUid: who.uid, pinSessionId: sessionId } : null;
  }, [apply, askPerson, message, person, pinFor]);

  const requestAdmin = useCallback(async (reason: string, actorUid?: string): Promise<TabletActor | null> => {
    setUnlocking((n) => n + 1);
    try {
      return await unlockAdmin(reason, actorUid);
    } finally {
      setUnlocking((n) => n - 1);
    }
  }, [unlockAdmin]);

  const deviceActions = useDeviceActions({
    householdId,
    deviceId,
    generation,
    pointsPin: household.pointsPin,
    idToken,
    refuse: (code, who, retryAfterSec) => {
      if (code === 'pin_session_invalid' || code === 'pin_required' || code === 'pin_fresh_required') apply({ type: 'pin-invalid' });
      message(code, who, retryAfterSec);
    },
    onRevoked: () => endSession('removed'),
    personOf: (uid) => person(uid),
    // An Undo is the original actor's: their PIN pad when the Undo's level needs a PIN
    // (points PIN), also for an Undo restored from the journal after a reload.
    authorizeUndo: async ({ actorUid, capability, pinSessionId, forcePin }) => {
      const who = person(actorUid);
      if (!who) {
        message('actor_not_member');
        return null;
      }
      if (requiredLevel(capability, { pointsPin: household.pointsPin, actorRole: who.role }) !== 'pin') return { actorUid };
      const unlock = !forcePin ? pinSessionId ?? (shellRef.current.pin?.memberUid === who.uid ? shellRef.current.pin.sessionId : undefined) : undefined;
      const sessionId = unlock ?? await pinFor(who);
      return sessionId && sessionId !== 'no-pin' ? { actorUid, pinSessionId: sessionId } : null;
    },
  });

  const runAction = useCallback(async (request: TabletActionRequest): Promise<TabletActionOutcome> => {
    const policy = policyOf(request.capability);
    const sendable = canSend(request.capability);
    if (policy.levelClass === 'not_on_tablets' || policy.levelClass === 'never' || (!request.execute && !sendable)) {
      // Not offered on tablets (maintenance attachments, renewals and Update mileage, ...), as on the server.
      message('not_on_tablets');
      return { ok: false };
    }
    let actor: TabletActor | null;
    if (policy.levelClass === 'admin-pin') {
      actor = await requestAdmin(request.label);
    } else {
      const remembered = activeFace(shellRef.current.face, Date.now(), isShellBusy(), timers.faceMemoryMs);
      let who = person(remembered?.memberUid) ?? await askPerson('action', request.label);
      actor = null;
      for (let attempt = 0; who && !actor; attempt += 1) {
        apply({ type: 'pick', memberUid: who.uid, now: Date.now() });
        // A face gets only that person's options (a child's face a child's, PE-17e); the server decides again.
        if (!personMayUse(who, policy)) {
          message('forbidden', who);
          return { ok: false };
        }
        const required = requiredLevel(request.capability, { pointsPin: household.pointsPin, actorRole: who.role });
        const unlock = shellRef.current.pin?.memberUid === who.uid ? shellRef.current.pin.sessionId : undefined;
        const sessionId = required === 'pin' && !unlock ? await pinFor(who) : unlock;
        if (sessionId === 'no-pin') {
          // Not remembered for the next action, and someone else may do this one (D6).
          apply({ type: 'done' });
          who = attempt < 2 ? await askPerson('action', `${request.label}: choose someone with a tablet PIN`) : null;
          continue;
        }
        if (required === 'pin' && !sessionId) return { ok: false };
        actor = { actorUid: who.uid, ...(sessionId ? { pinSessionId: sessionId } : {}) };
      }
      if (!actor) return { ok: false };
    }
    if (!actor) return { ok: false };
    const who = person(actor.actorUid);
    const credit = () => {
      apply({ type: 'credit', memberUid: actor!.actorUid, now: Date.now() });
      if (actor!.pinSessionId) apply({ type: 'pin-used', now: Date.now() });
    };
    if (!request.execute && who) {
      // The device action runtime: opId, Undo journal, offline queue, Undo toast.
      const subject = request.subject ?? request.label;
      const result = await whileBusy('save', deviceActions.perform({
        capability: request.capability, label: request.label, intent: request.intent ?? {}, actor, who, onReverted: request.onReverted, toastGroup: request.toastGroup, opId: request.opId,
        confirm: (check) => ('kind' in check ? askDoseAgain(check) : askFeedAgain(check, subject)),
      })).catch((): TabletActionOutcome => ({ ok: false }));
      if (result.ok) credit();
      return result;
    }
    if (!request.execute) return { ok: false };
    const answer: TabletActionAnswer = await whileBusy('save', request.execute(actor)).catch((): TabletActionAnswer => ({ ok: false, code: 'failed' }));
    if (answer.ok) {
      credit();
      return { ok: true };
    }
    if (answer.code === 'pin_session_invalid' || answer.code === 'pin_required' || answer.code === 'pin_fresh_required') apply({ type: 'pin-invalid' });
    // AU3-6: a refusal that carries its own words (Home Assistant's answer to a room control).
    if (answer.message) toast({ description: answer.message, variant: answer.code === 'rate_limited' || answer.code === 'unavailable' ? undefined : 'destructive' });
    else message(answer.code, who, answer.retryAfterSec);
    return { ok: false };
  }, [apply, askDoseAgain, askFeedAgain, askPerson, deviceActions, household.pointsPin, message, person, pinFor, requestAdmin, timers.faceMemoryMs]);

  const done = useCallback(() => apply({ type: 'done' }), [apply]);
  // OD-9a: "Switch" beside the person acting: "Who's here?" again; the chosen person replaces them
  // and any PIN unlock ends (a remembered face never carries PIN level). Cancel keeps who was there.
  const switchPerson = useCallback(async () => {
    const who = await askPerson('action', 'Switch to');
    if (!who) return;
    apply({ type: 'done' });
    apply({ type: 'pick', memberUid: who.uid, now: Date.now() });
  }, [apply, askPerson]);
  const goStart = useCallback(() => router.push(startPath()), [router, startPath]);

  // --- Keep-awake, night dimming --------------------------------------------
  useEffect(() => {
    const api = (navigator as Navigator & { wakeLock?: WakeLockApi }).wakeLock;
    if (!api) return;
    const watch = watchKeepAwake({ api, page: document, wanted: () => true });
    return watch.stop;
  }, []);

  const switchPersonNow = useCallback(() => void switchPerson(), [switchPerson]);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const openQuickAdd = useCallback(() => setQuickAddOpen(true), []);
  const prompting = prompt !== null || unlocking > 0;
  // EH-8: one value object per change, so the tablet's readers re-render only when something
  // in it changed.
  const value = useMemo<TabletContextValue>(() => ({
    householdId,
    deviceId,
    generation,
    settings,
    household,
    roster,
    notices,
    noticesComplete,
    data,
    shell,
    prompting,
    view,
    navigate,
    goStart,
    done,
    switchPerson: switchPersonNow,
    runAction,
    requestAdmin,
    idToken,
    endSession,
    runExit,
    openSettings,
    openQuickAdd,
    person,
  }), [
    householdId, deviceId, generation, settings, household, roster, notices, noticesComplete, data, shell, prompting, view,
    navigate, goStart, done, switchPersonNow, runAction, requestAdmin, idToken, endSession, runExit, openSettings, openQuickAdd, person,
  ]);

  const resting = !currentActor(shell) && !prompt && !settingsOpen && !quickAddOpen;

  return (
    <TabletContext.Provider value={value}>
      <div
        data-testid="tablet-shell"
        data-resting={resting ? 'true' : 'false'}
        className="fixed inset-0 flex select-none overscroll-none bg-background text-foreground touch-manipulation [-webkit-touch-callout:none] [&_input]:select-text [&_textarea]:select-text"
      >
        <TabletRail />
        <div className="flex min-w-0 flex-1 flex-col">
          <TabletTopBar />
          {/* Section views keep a scroll clearance at their end (D2): the last controls can always be scrolled above the bottom-right toasts. Home has no controls there and must not scroll. */}
          <main id="tablet-main" className={view.kind === 'home' ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain' : 'min-h-0 flex-1 overflow-y-auto overscroll-contain pb-40'} data-testid="tablet-main">
            <TabletViewContent />
          </main>
        </div>
      </div>
      {prompt?.kind === 'who' && (
        <WhoIsHereDialog key={shown?.id} purpose={prompt.purpose} title={prompt.title} people={roster} onPick={prompt.resolve} />
      )}
      {prompt?.kind === 'feed-again' && (
        <FeedAgainPrompt key={shown?.id} title={prompt.title} body={prompt.body} yesLabel={prompt.yesLabel} onAnswer={prompt.resolve} />
      )}
      {prompt?.kind === 'pin' && (
        <PinPadDialog
          key={shown?.id}
          person={prompt.person}
          onVerified={(sessionId) => {
            apply({ type: 'pin-verified', memberUid: prompt.person.uid, sessionId, now: Date.now() });
            prompt.resolve(sessionId);
          }}
          onCancel={() => prompt.resolve(null)}
          onRevoked={(code) => message(code)}
        />
      )}
      {settingsOpen && <TabletSettingsDialog onClose={() => setSettingsOpen(false)} />}
      {quickAddOpen && <TabletQuickAdd onClose={() => setQuickAddOpen(false)} />}
      {/* HP3-1: one minute clock (`useMinuteClock`) for the top bar, the ambient screen and quiet
          hours, read where the time shows, so a turnover re-renders only those (EH-8). HP-17: a
          screen that wakes, or a page shown again, re-reads the time at once. */}
      {shell.ambient && <AmbientScreen onWake={() => apply({ type: 'input', now: Date.now() })} />}
      <QuietHoursDim quietHours={household.quietHours} timeZone={household.timeZone} />
      <TabletUpdateWatcher resting={resting} idleAfterMs={settings.idle.homeAfterSec * 1000} />
    </TabletContext.Provider>
  );
}

