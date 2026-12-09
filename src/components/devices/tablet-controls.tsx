'use client';

// Room controls on a registered wall tablet (audit 3 AU3-6; owner decision OD-9e;
// docs/modules/devices/README.md, "Room controls"). The tablet's room's lights, fans and scenes
// made only of lights and fans first, then the household's favourites, from the tablet's own
// device read (`controls.read`, every 30 s while shown). Tapping one asks "Who's here?" (unless
// someone is remembered) and sends one command for that person at face level
// (`controls.switch` / `controls.scene`): the button shows the asked-for state at once as
// pending, then "sent" once the server answers, and the next read taken after the command
// confirms it. Sliders preview locally while dragged and send coalesced values (one in flight,
// only the latest waiting). Nothing is ever queued: offline, nothing is sent. Without an answer
// in 8 s the tablet reads the state again before saying anything.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Fan, Lightbulb, Loader2, Sparkles } from 'lucide-react';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import {
  COMMAND_TIMEOUT_MS,
  ROOM_CONTROLS_REFRESH_MS,
  COMMAND_HOLD_MS,
  confirmCommand,
  createKeyedSerializer,
  createLatestSender,
  createSliderEdit,
  keepLastGoodRead,
  shownState,
  snapPercentage,
  type PendingCommand,
  type RoomControl,
} from '@/lib/devices/room-controls';
import type { ControlSettings } from '@/lib/automation/controls';
import type { RoomDevices } from '@/lib/automation/home-status';
import { isVersionSkewError, reportVersionSkew } from '@/lib/shell/version-skew';
import { controlFromTabletAction, readRoomControlsFromTabletAction } from '@/app/automation/device-actions';
import type { RoomCommandResult, RoomControlsView } from '@/lib/server/device-automation';
import { TabletHouseDevicesContext } from '@/components/dashboard/house-devices-context';
import { useTablet } from './tablet-context';

type ReadState = { view: RoomControlsView | null; problem: string | null };

/**
 * The tablet's Room controls read (`controls.read`): at once, every 30 s while the page is
 * visible, and on demand (`refresh`, which resolves with the new view). A failed read keeps the
 * last list and says why, also when Home Assistant failed behind a successful read (`keepLastGoodRead`).
 */
export function useRoomControls(enabled: boolean) {
  const { householdId, idToken } = useTablet();
  const [state, setState] = useState<ReadState>({ view: null, problem: null });
  const refresh = useCallback(async (options: { confirm?: true } = {}): Promise<RoomControlsView | null> => {
    try {
      const reply = await readRoomControlsFromTabletAction({ idToken: await idToken(), householdId, ...(options.confirm ? { confirm: true as const } : {}) });
      if (reply.ok) {
        setState((current) => ({ view: keepLastGoodRead(current.view, reply.data), problem: null }));
        return reply.data;
      }
      setState((current) => ({ ...current, problem: reply.message ?? "Room controls couldn't be loaded right now. They try again on their own." }));
    } catch (error) {
      if (isVersionSkewError(error)) reportVersionSkew();
      setState((current) => ({ ...current, problem: "Room controls couldn't be loaded right now. They try again on their own." }));
    }
    return null;
  }, [householdId, idToken]);
  useEffect(() => {
    if (!enabled) return;
    const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
    const first = setTimeout(() => { if (visible()) void refresh(); }, 0);
    const timer = setInterval(() => { if (visible()) void refresh(); }, ROOM_CONTROLS_REFRESH_MS);
    const onVisible = () => { if (visible()) void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, refresh]);
  return { ...state, refresh };
}

/** The tablet's Home view gets the house marks from the same read while Room controls is on (AU3-6). */
export function TabletHouseDevices({ children }: { children: ReactNode }) {
  const { settings } = useTablet();
  const enabled = settings.sections.controls === true;
  const { view } = useRoomControls(enabled);
  const house: Record<string, RoomDevices> | null = enabled && view?.connected ? view.house : null;
  return <TabletHouseDevicesContext.Provider value={house}>{children}</TabletHouseDevicesContext.Provider>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What the button says for a state. */
const stateLabel = (control: RoomControl, shown: ReturnType<typeof shownState>, pending: PendingCommand | undefined): string => {
  if (control.kind === 'scene') return pending ? 'Activating…' : 'Scene';
  if (pending?.phase === 'pending') return shown.on ? 'Turning on…' : 'Turning off…';
  if (pending?.phase === 'sent') return 'Checking…';
  if (!shown.on) return 'Off';
  if (control.kind === 'light' && shown.brightnessPct !== null) return `On · ${shown.brightnessPct} %`;
  if (control.kind === 'fan' && control.fan?.speeds && shown.percentage) return `On · speed ${shown.percentage} %`;
  return 'On';
};

const ICON = { light: Lightbulb, fan: Fan, scene: Sparkles } as const;

function Slider({ label, min, max, step, value, onPreview, onCommit, testId, unit }: {
  label: string; min: number; max: number; step: number; value: number; unit: string;
  onPreview: (value: number) => void; onCommit: (value: number) => void; testId: string;
}) {
  // Only an edit is ever sent; the read's value replaces the slider's own while nothing is edited.
  const edit = useRef(createSliderEdit(value));
  useEffect(() => { edit.current.sync(value); }, [value]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const commit = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const next = edit.current.commit();
    if (next !== null) onCommit(next);
  };
  return (
    <label className="flex flex-col gap-1 text-sm text-muted-foreground">
      <span className="flex justify-between"><span>{label}</span><span className="tabular-nums text-foreground">{value}{unit}</span></span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        className="h-12 w-full cursor-pointer accent-[hsl(var(--primary))]"
        data-testid={testId}
        onChange={(event) => {
          // Shown at once; sent when the finger lifts, or after a short pause while dragging.
          const next = Number(event.target.value);
          edit.current.change(next);
          onPreview(next);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(commit, 400);
        }}
        onPointerUp={commit}
        onKeyUp={commit}
      />
    </label>
  );
}

function ControlCard({ control, pending, draft, busy, onToggle, onPreview, onCommit }: {
  control: RoomControl;
  pending: PendingCommand | undefined;
  draft: ControlSettings | undefined;
  busy: boolean;
  onToggle: () => void;
  onPreview: (settings: ControlSettings) => void;
  onCommit: (settings: ControlSettings) => void;
}) {
  const shown = shownState(control, pending);
  const on = shown.on === true;
  const Icon = ICON[control.kind];
  const brightness = draft?.brightnessPct ?? shown.brightnessPct ?? 100;
  const kelvin = draft?.colorTempKelvin ?? shown.colorTempKelvin ?? control.light?.colorTemp?.min ?? 2700;
  const speed = draft?.percentage ?? (shown.percentage || 50);
  const label = stateLabel(control, shown, pending);
  return (
    <li
      className={cn('flex flex-col gap-3 rounded-2xl border bg-card p-4', on && 'border-primary/60 bg-primary/5')}
      data-testid={`tablet-control-${control.entityId}`}
      data-state={control.kind === 'scene' ? 'scene' : on ? 'on' : 'off'}
      data-phase={pending?.phase ?? 'settled'}
    >
      <button
        type="button"
        onClick={onToggle}
        // Until the server has answered a tap, the next one waits (a scene: until it is confirmed).
        disabled={busy && (control.kind === 'scene' || pending?.phase === 'pending')}
        aria-pressed={control.kind === 'scene' ? undefined : on}
        aria-label={control.kind === 'scene' ? `Activate ${control.name}` : `${control.name}: turn ${on ? 'off' : 'on'}`}
        className={cn(
          'flex min-h-16 w-full items-center gap-3 rounded-xl px-3 text-left text-lg font-semibold transition-colors',
          on ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground',
        )}
        data-testid={`tablet-control-toggle-${control.entityId}`}
      >
        <Icon aria-hidden className="h-7 w-7 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{control.name}</span>
        <span className="flex shrink-0 items-center gap-1 text-sm font-medium" aria-live="polite" data-testid={`tablet-control-state-${control.entityId}`}>
          {pending && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
          {label}
        </span>
      </button>
      {control.kind === 'light' && control.light?.dimmable && on && (
        <Slider label="Brightness" unit=" %" min={1} max={100} step={1} value={brightness} testId={`tablet-control-brightness-${control.entityId}`}
          onPreview={(value) => onPreview({ brightnessPct: value })} onCommit={(value) => onCommit({ brightnessPct: value })} />
      )}
      {control.kind === 'light' && control.light?.colorTemp && on && (
        <Slider label="Warm to cool" unit=" K" min={control.light.colorTemp.min} max={control.light.colorTemp.max} step={50} value={kelvin} testId={`tablet-control-warmth-${control.entityId}`}
          onPreview={(value) => onPreview({ colorTempKelvin: value })} onCommit={(value) => onCommit({ colorTempKelvin: Math.min(control.light!.colorTemp!.max, Math.max(control.light!.colorTemp!.min, value)) })} />
      )}
      {control.kind === 'fan' && control.fan?.speeds && on && (
        <Slider label="Speed" unit=" %" min={control.fan.step} max={100} step={control.fan.step} value={speed} testId={`tablet-control-speed-${control.entityId}`}
          onPreview={(value) => onPreview({ percentage: value })} onCommit={(value) => onCommit({ percentage: snapPercentage(value, control.fan!.step) })} />
      )}
    </li>
  );
}

/** The Room controls section (AU3-6). */
export function TabletRoomControlsView({ section }: { section: (props: { title: string; empty?: string | null; children: ReactNode }) => ReactNode }) {
  const { householdId, idToken, runAction, settings } = useTablet();
  const { view, problem, refresh } = useRoomControls(true);
  const [pending, setPending] = useState<Record<string, PendingCommand>>({});
  const [drafts, setDrafts] = useState<Record<string, ControlSettings>>({});
  const viewRef = useRef(view);
  useEffect(() => { viewRef.current = view; }, [view]);

  const clearPending = useCallback((entityId: string, startedAt: number) => {
    setPending((current) => {
      if (current[entityId]?.startedAt !== startedAt) return current;
      const next = { ...current };
      delete next[entityId];
      return next;
    });
  }, []);
  const clearDraft = useCallback((entityId: string) => setDrafts((current) => {
    if (!(entityId in current)) return current;
    const next = { ...current };
    delete next[entityId];
    return next;
  }), []);

  /**
   * Reads until a read taken after the command settles it (or gives up after a few tries). Each is
   * a confirm read (`confirm: true`): a Home Assistant read at most 1 s old, never the shared
   * 15-second one, so a read taken while the device was still changing is not seen again.
   */
  // The newest command per device (its tap time): an older command's confirm loop, toasts and cleanup stop once a newer one is made.
  const newest = useRef(new Map<string, number>());
  const isNewest = useCallback((entityId: string, startedAt: number) => newest.current.get(entityId) === startedAt, []);
  const confirm = useCallback(async (command: PendingCommand) => {
    const { verdict, control: entry } = await confirmCommand(command, {
      read: async () => {
        const latest = await refresh({ confirm: true });
        return latest?.connected ? latest : null;
      },
      wait,
      isCurrent: () => isNewest(command.entityId, command.startedAt),
    });
    if (verdict === 'superseded') return;
    if (verdict === 'refuted') {
      const onOffDiffers = !entry || (entry.on === true) !== (command.desired === 'on');
      toast({ description: onOffDiffers
        ? `${entry?.name ?? 'That'} is still ${entry?.on ? 'on' : 'off'}. Home Assistant may not have reached it.`
        : `${entry.name} didn't change. Home Assistant may not have reached it.` });
    }
    clearPending(command.entityId, command.startedAt);
    clearDraft(command.entityId);
  }, [clearDraft, clearPending, isNewest, refresh]);

  const serialize = useMemo(() => createKeyedSerializer(), []);
  // False once the view has closed: a command still queued behind another never starts.
  const mounted = useRef(true);
  const send = useCallback(async (control: RoomControl, desired: 'on' | 'off', settingsIn?: ControlSettings) => {
    if (!mounted.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      toast({ description: 'Room controls need a connection. Nothing was sent.' });
      clearDraft(control.entityId);
      return;
    }
    const startedAt = Math.max(Date.now(), (newest.current.get(control.entityId) ?? 0) + 1);
    newest.current.set(control.entityId, startedAt);
    const command: PendingCommand = { entityId: control.entityId, desired, ...(settingsIn ? { settings: settingsIn } : {}), phase: 'pending', sentAt: null, startedAt };
    setPending((current) => ({ ...current, [control.entityId]: command }));
    let answer: RoomCommandResult | null = null;
    let noAnswer = false;
    // One command per device at a time, in the order made (a quick on then off arrives as on, off).
    const outcome = await serialize(control.entityId, (keep) => (!mounted.current ? Promise.resolve({ ok: false as const }) : runAction({
      capability: control.kind === 'scene' ? 'controls.scene' : 'controls.switch',
      label: control.kind === 'scene' ? `Activate ${control.name}` : `${control.name} ${desired === 'on' ? 'on' : 'off'}`,
      execute: async (actor) => {
        const call = controlFromTabletAction({
          idToken: await idToken(), householdId, actorUid: actor.actorUid, ...(actor.pinSessionId ? { pinSessionId: actor.pinSessionId } : {}),
          opId: crypto.randomUUID(), entityId: control.entityId, desired, ...(settingsIn ? { settings: settingsIn } : {}),
        });
        // A request still out after the tablet stops waiting holds this device's next command back.
        keep(Promise.race([call, wait(COMMAND_HOLD_MS)]));
        const reply = await Promise.race([call, wait(COMMAND_TIMEOUT_MS).then(() => 'timeout' as const)]).catch((error: unknown) => {
          // A deploy in between: the old action id was not found, so nothing was sent.
          if (isVersionSkewError(error)) {
            reportVersionSkew();
            return { ok: false as const, code: 'busy' as const };
          }
          return 'timeout' as const;
        });
        if (reply === 'timeout') {
          noAnswer = true;
          return { ok: true };
        }
        if (reply.ok) {
          answer = reply.data;
          return { ok: true };
        }
        return reply;
      },
    })));
    if (!outcome.ok) {
      // Refused, or nobody chosen: nothing was sent; the last read shows again.
      clearPending(control.entityId, startedAt);
      if (isNewest(control.entityId, startedAt)) clearDraft(control.entityId);
      return;
    }
    // A newer command for this device was made meanwhile: it speaks for the device now.
    if (!isNewest(control.entityId, startedAt)) return;
    if (noAnswer) {
      // No answer: read the state before saying anything (it may well have switched).
      const latest = await refresh({ confirm: true });
      if (!isNewest(control.entityId, startedAt)) return;
      const entry = latest?.connected ? latest.controls.find((item) => item.entityId === control.entityId) : undefined;
      const happened = entry && entry.kind !== 'scene' ? (entry.on === true) === (desired === 'on') : false;
      if (!happened) toast({ description: `No answer from HomeHub, and ${control.name} ${entry && entry.kind !== 'scene' ? `is still ${entry.on ? 'on' : 'off'}` : "can't be checked"}. Try again.` });
      clearPending(control.entityId, startedAt);
      clearDraft(control.entityId);
      return;
    }
    const sent = answer as RoomCommandResult | null;
    if (!sent) return;
    if (control.kind === 'scene') toast({ description: `${control.name} is on.` });
    const confirmed: PendingCommand = { ...command, phase: 'sent', sentAt: sent.sentAt };
    setPending((current) => (current[control.entityId]?.startedAt === startedAt ? { ...current, [control.entityId]: confirmed } : current));
    await confirm(confirmed);
  }, [clearDraft, clearPending, confirm, householdId, idToken, isNewest, refresh, runAction, serialize]);

  // One coalescing sender per control for slider values (only the latest waits while one is out).
  const senders = useRef(new Map<string, ReturnType<typeof createLatestSender<ControlSettings>>>());
  const sendRef = useRef(send);
  useEffect(() => { sendRef.current = send; }, [send]);
  // Leaving Room controls drops every waiting slider value and starts no further command: a later
  // visit has its own senders, and a value left behind here must never follow its newer switch.
  useEffect(() => {
    mounted.current = true;
    const open = senders.current;
    return () => {
      mounted.current = false;
      for (const sender of open.values()) sender.close();
      open.clear();
    };
  }, []);
  const sliderSend = useCallback((control: RoomControl, settingsIn: ControlSettings) => {
    let sender = senders.current.get(control.entityId);
    if (!sender) {
      // Through sendRef: the latest send (and so the latest runAction, roster and permissions), never the first render's.
      sender = createLatestSender<ControlSettings>((value) => {
        const current = viewRef.current?.connected ? viewRef.current.controls.find((item) => item.entityId === control.entityId) : undefined;
        return sendRef.current(current ?? control, 'on', value);
      }, (waiting, next) => ({ ...waiting, ...next }));
      senders.current.set(control.entityId, sender);
    }
    void sender(settingsIn);
  }, []);

  const controls = useMemo(() => (view?.connected ? view.controls : []), [view]);
  const room = view?.connected ? view.room : null;
  const here = controls.filter((control) => control.group === 'room');
  const favorites = controls.filter((control) => control.group === 'favorite');

  const empty = !view
    ? (problem ?? 'Loading…')
    : !view.connected
      ? "Home Assistant isn't connected. An owner or admin connects it in HomeHub's Automation page on a phone."
      : controls.length === 0 && !view.problem
        ? (room
          ? `Nothing is placed in ${room.name} yet. An owner or admin places its lights, fans and scenes from Automation on a phone (Details, Room).`
          : `This tablet's room ${settings.room ? `(${settings.room}) ` : ''}doesn't match a chore room, and there are no favourites yet. An owner or admin can pin favourites from Automation on a phone.`)
        : null;

  const group = (title: string, items: RoomControl[], testId: string) => items.length > 0 && (
    <section aria-labelledby={`${testId}-title`} className="space-y-2" data-testid={testId}>
      <h2 id={`${testId}-title`} className="text-xl font-semibold">{title}</h2>
      <ul className="grid grid-cols-3 gap-3">
        {items.map((control) => (
          <ControlCard
            key={control.entityId}
            control={control}
            pending={pending[control.entityId]}
            draft={drafts[control.entityId]}
            busy={Boolean(pending[control.entityId])}
            onToggle={() => {
              if (control.kind === 'scene') return void send(control, 'on');
              // A switch drops any slider value still waiting, so it never turns the device back on afterwards.
              senders.current.get(control.entityId)?.cancel();
              const shown = shownState(control, pending[control.entityId]);
              void send(control, shown.on ? 'off' : 'on');
            }}
            onPreview={(value) => setDrafts((current) => ({ ...current, [control.entityId]: { ...current[control.entityId], ...value } }))}
            onCommit={(value) => sliderSend(control, value)}
          />
        ))}
      </ul>
    </section>
  );

  return section({
    title: 'Room controls',
    empty,
    children: (
      <div className="space-y-5">
        {(problem || (view?.connected && view.problem)) && (
          <p role="status" className="rounded-xl border border-warning/50 bg-warning/10 px-4 py-3 text-base" data-testid="tablet-controls-problem">
            {view?.connected && view.problem ? view.problem : problem}
          </p>
        )}
        {group(room ? room.name : 'This room', here, 'tablet-controls-room')}
        {group('Favourites', favorites, 'tablet-controls-favorites')}
        <p className="text-sm text-muted-foreground">Lights, fans and scenes made only of lights and fans. HomeHub never switches locks, alarms, garage doors or cameras.</p>
      </div>
    ),
  });
}
