'use client';

// Maintenance on a registered wall tablet (M8b; docs/modules/devices/README.md, "Maintenance on
// the tablet"; audit 15, 16, 17.2; WT-4, WT-6, WT-18, WT-20, WT-22; MA-26; audit 3 MA3-1, MA3-5).
// The personal page's own pieces: the live listeners (`useMaintenanceLiveData`, through the
// device read rules, with the tablet's denied-listener recovery), the reminder builder,
// `needsDoing` and the shared Needs doing panel and reminder cards. Four areas (MA3-5): Needs
// doing (the tablet's room first, then "Elsewhere in the household", then Coming up; MA3-1),
// Assets, Vehicles and History, with the home health score; reading is device level (no face,
// no PIN). Every write is a device action through the shell (`runAction`: "Who's here?", the
// person's own permissions, the Undo journal and toast, the offline queue): Done, Snooze, Log
// service (Log replacement on a filter) and Add filter to list are face-level with Undo and
// never ask for the chore points PIN; a schedule edit and a delete ask for the person's PIN.
// Nothing here writes with the client SDK. Record forms, attachments (upload and delete),
// receipts, private details (serial number, purchase, VIN, plate, insurer), costs, the AI
// summary, QR labels, renewals and Update mileage stay on phones.

import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { Wrench } from 'lucide-react';
import { buildMaintenanceReminders, type MaintenanceReminder } from '@functions/shared/maintenance-reminders';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { FilterChips } from '@/components/maintenance/filter-chips';
import { NeedsDoingPanel } from '@/components/maintenance/needs-doing-panel';
import type { MarkDoneResult, ReminderBusy } from '@/components/maintenance/reminder-list';
import { useMaintenanceLiveData } from '@/components/maintenance/use-maintenance-data';
import { formatDate, getLogTitle } from '@/components/maintenance/page-model';
import { useBackCloses } from '@/hooks/use-back-closes';
import { useUnsavedInput } from '@/hooks/use-shell-busy';
import { COMING_UP_DAYS } from '@/lib/maintenance/coming-up';
import { householdDayZone, useHouseholdToday } from '@/lib/household-day';
import { computeHomeHealth } from '@/lib/maintenance/health';
import { needsDoing, needsDoingByRoom } from '@/lib/maintenance/needs-doing';
import { findReminderSchedule, getAssetScheduleMode, getVehicleScheduleMode, quickCompletionValues, type ScheduleCompletionTarget } from '@/lib/maintenance/schedules';
import { useLiveRecovery } from '@/lib/live/live-recovery';
import {
  assetDetails, completeIntentOf, deleteConfirmation, filterListEntry, isFilterSchedule, latestLogsOf, maintenanceRoomView, ownFileCount, needsMileageReading, reminderSubject,
  scheduleEditIntentOf, scheduleFacts, scheduleNameOf, snoozeIntentOf, vehicleDetails, type RoomChoice,
} from '@/lib/devices/tablet-maintenance';
import type { HomeAsset, MaintenanceAttachment, MaintenanceLog, Vehicle } from '@/lib/types';
import {
  TabletAssetsArea, TabletComingUp, TabletHealthSummary, TabletHistoryArea, TabletMaintenanceAreaPanel, TabletMaintenanceTabs, TabletRecordDetails, TabletVehiclesArea,
  useTabletListDestination, type TabletMaintenanceArea,
} from './tablet-maintenance-areas';
import { useTablet } from './tablet-context';
import { useTabletSubmit } from './use-tablet-submit';

/** Title, provider and notes together on a tablet entry: well inside the 16 KB tablet request budget. */
export const TABLET_LOG_TEXT_MAX = 8000;

const BUTTON = 'inline-flex min-h-12 min-w-12 items-center justify-center gap-2 rounded-lg border border-border px-4 text-base font-medium disabled:opacity-60';
const PRIMARY = 'min-h-12 rounded-lg bg-primary px-4 text-base font-medium text-primary-foreground disabled:opacity-60';

type RecordRef = { targetType: 'home_asset' | 'vehicle'; targetId: string };

/** Log service on the tablet: a reminder's completion with details, or a plain log for a record. */
type LogTarget = { reminder: MaintenanceReminder | null; target: ScheduleCompletionTarget | null; record: RecordRef | null; askMileage: boolean };

export function TabletMaintenanceView() {
  const { householdId, deviceId, generation, settings, household, runAction } = useTablet();
  // The personal page's listeners, keyed by this tablet's session; a settled refusal resumes
  // only after the shell's session check confirms the tablet (EH-9).
  const revalidate = useLiveRecovery();
  const live = useMaintenanceLiveData(householdId, `device:${deviceId}:${generation}`, { revalidate });
  const timeZone = householdDayZone(household?.timeZone);
  const today = useHouseholdToday(timeZone);
  const { assets, vehicles, logs, attachments } = live;
  const reminders = useMemo(
    () => buildMaintenanceReminders(assets, vehicles, today, timeZone, { expiryLookaheadDays: COMING_UP_DAYS }),
    [assets, vehicles, today, timeZone],
  );
  // MA-26: the record's room (applied live from the Devices list), or every room when asked.
  const [choice, setChoice] = useState<RoomChoice>(null);
  const roomView = maintenanceRoomView(settings.room, choice);
  const recordRoom = settings.room?.trim() ?? '';
  // MA3-1: room-aware, not room-exclusive: the room's items lead, the rest of the household follows.
  const needs = useMemo(() => needsDoingByRoom({ reminders, assets, vehicles, roomName: roomView.room }), [reminders, assets, vehicles, roomView.room]);
  const shownInNeeds = useMemo(() => new Set(needs.whole.reminders.map((reminder) => reminder.id)), [needs.whole]);
  const health = useMemo(() => computeHomeHealth({ assets, vehicles, today, timeZone }), [assets, vehicles, today, timeZone]);
  const [area, setArea] = useState<TabletMaintenanceArea>('needs');
  const [busy, setBusy] = useState<ReminderBusy>(null);
  // Bumped when an action is taken back (Undo, or a queued one dropped): the cards start over.
  const [epoch, setEpoch] = useState(0);
  const reverted = useCallback(() => setEpoch((value) => value + 1), []);
  const [logTarget, setLogTarget] = useState<LogTarget | null>(null);
  const [open, setOpen] = useState<RecordRef | null>(null);

  const completesInPlace = useCallback((reminder: MaintenanceReminder) => {
    const target = findReminderSchedule(reminder, assets, vehicles);
    return Boolean(target && !needsMileageReading(target) && quickCompletionValues(target, today));
  }, [assets, vehicles, today]);

  const markDone = useCallback(async (reminder: MaintenanceReminder): Promise<MarkDoneResult> => {
    if (busy) return 'failed';
    const target = findReminderSchedule(reminder, assets, vehicles);
    if (!target) return 'failed';
    const intent = needsMileageReading(target) ? null : completeIntentOf(target, today);
    if (!intent) {
      // The odometer first (or the next due can't be worked out): the tablet's Log service form.
      setLogTarget({ reminder, target, record: null, askMileage: target.targetType === 'vehicle' });
      return 'deferred';
    }
    setBusy({ id: reminder.id, action: 'done' });
    try {
      const outcome = await runAction({ capability: 'maintenance.complete', label: reminderSubject(reminder), intent, onReverted: reverted });
      return outcome.ok ? 'done' : 'failed';
    } finally {
      setBusy(null);
    }
  }, [assets, busy, reverted, runAction, today, vehicles]);

  const snooze = useCallback(async (reminder: MaintenanceReminder) => {
    if (busy) return;
    const target = findReminderSchedule(reminder, assets, vehicles);
    if (!target) return;
    setBusy({ id: reminder.id, action: 'snooze' });
    try {
      await runAction({ capability: 'maintenance.snooze', label: reminderSubject(reminder), intent: snoozeIntentOf(target), onReverted: reverted });
    } finally {
      setBusy(null);
    }
  }, [assets, busy, reverted, runAction, vehicles]);

  const logService = (reminder: MaintenanceReminder) => {
    const target = findReminderSchedule(reminder, assets, vehicles);
    setLogTarget({ reminder, target, record: target ? null : { targetType: reminder.targetType === 'vehicle' ? 'vehicle' : 'home_asset', targetId: reminder.targetId }, askMileage: reminder.targetType === 'vehicle' });
  };

  const reminderListProps = {
    today,
    // The person is chosen after the tap; the shell offers a face only what their permissions allow and the server decides.
    canComplete: true,
    canLog: true,
    canSnooze: true,
    busy,
    completesInPlace,
    onOpen: (reminder: MaintenanceReminder) => setOpen({ targetType: reminder.targetType === 'vehicle' ? 'vehicle' : 'home_asset', targetId: reminder.targetId }),
    onMarkDone: markDone,
    onLogService: logService,
    onSnooze: (reminder: MaintenanceReminder) => void snooze(reminder),
  };

  const status = live.failure === 'unauthorized'
    ? "This couldn't be loaded right now. It tries again on its own."
    : live.ready ? null : 'Loading…';

  const openRecord = (record: RecordRef) => setOpen(record);
  const panelProps = {
    reminderListProps,
    reminderListEpoch: epoch,
    peekFor: (item: { detail: string }) => <span>{item.detail}</span>,
    openTarget: (target: { targetType: 'home_asset' | 'vehicle'; targetId: string }) => setOpen({ targetType: target.targetType, targetId: target.targetId }),
    headingLevel: 'h2' as const,
  };

  return (
    <section className="mx-auto max-w-5xl space-y-4 p-6" data-testid="tablet-view-maintenance" aria-labelledby="tablet-view-maintenance-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 id="tablet-view-maintenance-title" className="flex items-center gap-3 font-headline text-3xl font-bold">
          <Wrench aria-hidden className="h-7 w-7 text-primary" />
          Maintenance
        </h1>
        {!status && <TabletHealthSummary health={health} />}
      </div>
      {status ? <p className="text-lg text-muted-foreground">{status}</p> : (
        <>
          <TabletMaintenanceTabs area={area} onArea={setArea} needsCount={needs.whole.count} />
          {area === 'needs' && (
            <TabletMaintenanceAreaPanel area="needs">
              {recordRoom && (
                <FilterChips
                  label="Room"
                  chips={[{ value: recordRoom, label: recordRoom, count: needsDoing({ reminders, assets, vehicles, roomName: recordRoom }).count }]}
                  selected={roomView.room}
                  allLabel="All rooms"
                  onSelect={(value) => setChoice(value ? null : { room: recordRoom, all: true })}
                />
              )}
              <div className="space-y-4 [&_button]:min-h-12 [&_button]:min-w-12" data-testid="tablet-maintenance-needs" data-room={roomView.room ?? ''}>
                {roomView.room ? (
                  <>
                    <div data-testid="tablet-maintenance-room">
                      <NeedsDoingPanel
                        {...panelProps}
                        needs={needs.room}
                        room={roomView.room}
                        title={roomView.room}
                        emptyTitle={`${roomView.room} is up to date`}
                        emptyDescription={needs.elsewhere.count > 0 ? `Nothing is due in ${roomView.room}. Work elsewhere in the household is below.` : `Nothing is due in ${roomView.room} right now.`}
                        testId="tablet-maintenance-room-panel"
                        countTestId="tablet-maintenance-room-count"
                      />
                    </div>
                    <div data-testid="tablet-maintenance-elsewhere">
                      <NeedsDoingPanel
                        {...panelProps}
                        needs={needs.elsewhere}
                        room={null}
                        title="Elsewhere in the household"
                        description="Other rooms, things with no room, and vehicles: overdue first, then due today and due soon."
                        emptyTitle="Nothing needs doing elsewhere"
                        emptyDescription="Nothing else in the household is overdue, due soon or flagged."
                        testId="tablet-maintenance-elsewhere-panel"
                        countTestId="tablet-maintenance-elsewhere-count"
                      />
                    </div>
                  </>
                ) : (
                  <NeedsDoingPanel {...panelProps} needs={needs.whole} room={null} title="All rooms" testId="tablet-maintenance-all-panel" countTestId="tablet-maintenance-all-count" />
                )}
              </div>
              <TabletComingUp reminders={reminders} shown={shownInNeeds} today={today} timeZone={timeZone} onOpen={openRecord} />
            </TabletMaintenanceAreaPanel>
          )}
          {area === 'assets' && (
            <TabletMaintenanceAreaPanel area="assets">
              <TabletAssetsArea assets={assets} room={recordRoom || null} health={health} timeZone={timeZone} onOpen={openRecord} />
            </TabletMaintenanceAreaPanel>
          )}
          {area === 'vehicles' && (
            <TabletMaintenanceAreaPanel area="vehicles">
              <TabletVehiclesArea vehicles={vehicles} health={health} timeZone={timeZone} onOpen={openRecord} />
            </TabletMaintenanceAreaPanel>
          )}
          {area === 'history' && (
            <TabletMaintenanceAreaPanel area="history">
              <TabletHistoryArea logs={logs} assets={assets} vehicles={vehicles} onOpen={openRecord} />
            </TabletMaintenanceAreaPanel>
          )}
        </>
      )}
      <p className="text-sm text-muted-foreground">Adding or editing records, files, receipts, costs and private details (serial numbers, purchase, VIN, plate) stay in HomeHub on a phone.</p>
      {logTarget && (
        <TabletLogServiceDialog
          key={logTarget.reminder?.id ?? logTarget.record?.targetId ?? 'log'}
          entry={logTarget}
          assets={assets}
          vehicles={vehicles}
          today={today}
          onReverted={reverted}
          onClose={() => setLogTarget(null)}
        />
      )}
      {open && (
        <TabletMaintenanceRecordSheet
          record={open}
          assets={assets}
          vehicles={vehicles}
          logs={logs}
          attachments={attachments}
          today={today}
          timeZone={timeZone}
          onLog={(record) => setLogTarget({ reminder: null, target: null, record, askMileage: record.targetType === 'vehicle' })}
          onLogSchedule={(target) => setLogTarget({ reminder: null, target, record: null, askMileage: needsMileageReading(target) || target.targetType === 'vehicle' })}
          onClose={() => setOpen(null)}
        />
      )}
    </section>
  );
}

/**
 * Log service on the tablet: for a reminder, its completion with the details typed (as the
 * personal Log service: `maintenance.complete`); for a record without a schedule to complete, a
 * plain log (`maintenance.log`). The person is chosen after Save and recorded as who logged it
 * (WT-18), so there is no name to type; Save leads, and the optional service provider, cost and
 * notes sit behind "Add details" (MA3-2). Undo for 10 s.
 */
function TabletLogServiceDialog({ entry, assets, vehicles, today, onReverted, onClose }: {
  entry: LogTarget; assets: HomeAsset[]; vehicles: Vehicle[]; today: string; onReverted: () => void; onClose: () => void;
}) {
  const { runAction } = useTablet();
  const record = entry.target
    ? { targetType: entry.target.targetType, targetId: entry.target.targetType === 'home_asset' ? entry.target.asset.id : entry.target.vehicle.id }
    : entry.record;
  const vehicle = record?.targetType === 'vehicle' ? vehicles.find((item) => item.id === record.targetId) : undefined;
  const asset = record?.targetType === 'home_asset' ? assets.find((item) => item.id === record.targetId) : undefined;
  const [title, setTitle] = useState(entry.target ? scheduleNameOf(entry.target) : '');
  const [notes, setNotes] = useState('');
  const [cost, setCost] = useState('');
  const [provider, setProvider] = useState('');
  // MA3-2: provider, cost and notes wait behind "Add details"; whoever is chosen after Save is
  // recorded as the one who logged it, so nobody types their own name.
  const [details, setDetails] = useState(false);
  const detailsId = useId();
  const saveRef = useRef<HTMLButtonElement>(null);
  const [mileage, setMileage] = useState(typeof vehicle?.currentMileage === 'number' ? String(vehicle.currentMileage) : '');
  const [error, setError] = useState<string | null>(null);
  const form = useTabletSubmit();
  // Every editable field counts, against the values the form opened with (PR #212 review).
  const [initial] = useState(() => ({ title, mileage }));
  useUnsavedInput(title !== initial.title || mileage !== initial.mileage
    || notes.trim().length > 0 || cost.trim().length > 0 || provider.trim().length > 0);
  useBackCloses(true, onClose);
  const name = asset?.name ?? vehicle?.nickname ?? 'General';
  const save = async () => {
    setError(null);
    const reading = mileage.trim() ? Number(mileage) : undefined;
    if (reading !== undefined && (!Number.isInteger(reading) || reading < 0 || reading > 2_000_000)) {
      setError('Enter the mileage as a whole number.');
      return;
    }
    const costValue = cost.trim() ? Number(cost) : undefined;
    if (costValue !== undefined && !Number.isFinite(costValue)) {
      setDetails(true);
      setError('Enter the cost as a number.');
      return;
    }
    if (!title.trim()) {
      setError('Give it a title.');
      return;
    }
    // A tablet request has a 16 KB budget (FACE_MAX_BYTES on the server, with the sign-in token):
    // the fields together stay well under it, and a too-long entry is caught here, before
    // anyone is asked who they are (PR #212 review).
    if (title.length + notes.length + provider.length > TABLET_LOG_TEXT_MAX) {
      setDetails(true);
      setError(`That is too much text for a tablet entry (at most ${TABLET_LOG_TEXT_MAX.toLocaleString('en-US')} characters in all). Shorten the notes, or add the rest on a phone.`);
      return;
    }
    await form.submit(async (opId) => {
      if (entry.target) {
        const intent = completeIntentOf(entry.target, today, { mileage: reading, details: { title, notes, cost: costValue, serviceProvider: provider } });
        if (!intent) {
          setError(needsMileageReading(entry.target) ? 'Enter the odometer reading so the next service can be scheduled.' : 'This needs a next due date. Mark it done on a phone.');
          return { ok: false };
        }
        const outcome = await runAction({ capability: 'maintenance.complete', opId, label: `${title.trim()} for ${name}`, intent, onReverted });
        if (outcome.ok) onClose();
        return outcome;
      }
      const values = {
        targetType: record?.targetType ?? 'general',
        ...(record?.targetType === 'home_asset' ? { assetId: record.targetId } : {}),
        ...(record?.targetType === 'vehicle' ? { vehicleId: record.targetId, ...(reading !== undefined ? { mileage: reading } : {}) } : {}),
        title: title.trim(),
        date: today,
        type: 'routine',
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        ...(costValue !== undefined ? { cost: costValue } : {}),
        ...(provider.trim() ? { serviceProvider: provider.trim() } : {}),
      };
      const outcome = await runAction({ capability: 'maintenance.log', opId, label: `${title.trim()} for ${name}`, intent: { values }, onReverted });
      if (outcome.ok) onClose();
      return outcome;
    });
  };
  return (
    <Dialog open onOpenChange={(value) => { if (!value) onClose(); }}>
      <DialogContent
        className="max-w-xl overflow-y-auto"
        data-testid="tablet-maintenance-log"
        // MA3-2: with a title already there (a reminder's name), focus goes to Save, not the
        // title, so the on-screen keyboard does not cover the form when it opens.
        onOpenAutoFocus={(event) => {
          if (!title.trim()) return;
          event.preventDefault();
          saveRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="font-headline text-2xl">{entry.target ? `Log service: ${name}` : `Log maintenance: ${name}`}</DialogTitle>
          <DialogDescription>
            {entry.target ? 'Records what was done today and marks it done. ' : 'Records what was done today. '}
            It is saved for the person you choose next.
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <Input value={title} onChange={(event) => setTitle(event.target.value)} aria-label="Title" maxLength={200} className="min-h-12 text-lg" data-testid="tablet-maintenance-log-title" />
          {entry.askMileage && (
            <Input value={mileage} onChange={(event) => setMileage(event.target.value.replace(/[^0-9]/g, ''))} inputMode="numeric" aria-label="Odometer reading (miles)" placeholder="Odometer reading" className="min-h-12 text-lg" data-testid="tablet-maintenance-log-mileage" />
          )}
          {error && <p role="alert" className="text-sm font-medium text-destructive" data-testid="tablet-maintenance-log-error">{error}</p>}
          <button ref={saveRef} type="submit" className={`${PRIMARY} min-h-14 w-full text-lg`} disabled={form.busy} data-testid="tablet-maintenance-log-save">{entry.target ? 'Save and mark done' : 'Save'}</button>
          <button
            type="button"
            className={`${BUTTON} w-full`}
            aria-expanded={details}
            aria-controls={detailsId}
            onClick={() => setDetails((value) => !value)}
            data-testid="tablet-maintenance-log-details-toggle"
          >
            {details ? 'Hide details' : 'Add details'}
          </button>
          <div id={detailsId} hidden={!details} className="space-y-3" data-testid="tablet-maintenance-log-details">
            <Input value={provider} onChange={(event) => setProvider(event.target.value)} aria-label="Service provider or technician (optional)" placeholder="Service provider or technician (optional)" maxLength={200} className="min-h-12 text-base" />
            <Input value={cost} onChange={(event) => setCost(event.target.value)} inputMode="decimal" aria-label="Cost (optional)" placeholder="Cost (optional)" className="min-h-12 text-base" />
            <Textarea value={notes} onChange={(event) => setNotes(event.target.value)} aria-label="Notes (optional)" placeholder="Notes (optional)" maxLength={TABLET_LOG_TEXT_MAX} className="min-h-24 text-base" />
          </div>
          <div className="flex justify-end">
            <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * One asset or vehicle on the tablet (MA3-5): its routine details and notes (read-only, device
 * level; never the serial number, purchase, VIN, plate or insurer, nor files), its schedules
 * with how often, when last done and by whom, next due and a filter's size, each with **Log
 * service** (**Log replacement** on a filter; face, the completion with Undo), **Add filter to
 * list** (face, `shopping.add` onto the household's list, when the Shopping section is on) and
 * **Edit schedule** (PIN); its latest logs with **Delete** (PIN), **Log maintenance** (face) and
 * **Delete** the record (PIN; its logs stay as history and its own files go). Nothing else of the
 * record is editable here.
 */
function TabletMaintenanceRecordSheet({ record, assets, vehicles, logs, attachments, today, timeZone, onLog, onLogSchedule, onClose }: {
  record: RecordRef; assets: HomeAsset[]; vehicles: Vehicle[]; logs: MaintenanceLog[]; attachments: MaintenanceAttachment[]; today: string; timeZone: string;
  onLog: (record: RecordRef) => void; onLogSchedule: (target: ScheduleCompletionTarget) => void; onClose: () => void;
}) {
  const { runAction, householdId, settings } = useTablet();
  const asset = record.targetType === 'home_asset' ? assets.find((item) => item.id === record.targetId) : undefined;
  const vehicle = record.targetType === 'vehicle' ? vehicles.find((item) => item.id === record.targetId) : undefined;
  const [editing, setEditing] = useState<ScheduleCompletionTarget | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  // A permanent delete is confirmed first, naming the record and its files (as the personal
  // page's DeleteDialogs), every time: a PIN session still open proves who, not that the tap was meant.
  const [confirming, setConfirming] = useState<{ key: string; text: ReturnType<typeof deleteConfirmation>; request: Parameters<typeof runAction>[0]; after?: () => void } | null>(null);
  useBackCloses(!editing && !confirming, onClose);
  const name = asset?.name ?? vehicle?.nickname ?? null;
  const schedules: ScheduleCompletionTarget[] = asset
    ? (asset.schedules ?? []).map((schedule, scheduleIndex) => ({ targetType: 'home_asset' as const, asset, schedule, scheduleIndex }))
    : vehicle ? (vehicle.serviceSchedules ?? []).map((schedule, scheduleIndex) => ({ targetType: 'vehicle' as const, vehicle, schedule, scheduleIndex })) : [];
  // The latest five by date (the listener reads logs unordered).
  const ownLogs = latestLogsOf(logs, record);
  // "Add filter to list" (MA3-5): only with the Shopping section on (`shopping.add` is a Shopping
  // device action) and a filter schedule on a home asset; the list is the household's usual one.
  const filterEntries = asset ? schedules.map((target) => filterListEntry(asset, scheduleNameOf(target))) : [];
  const listDestination = useTabletListDestination(householdId, Boolean(settings.sections.shopping) && filterEntries.some(Boolean));
  const run = async (key: string, request: Parameters<typeof runAction>[0], after?: () => void) => {
    if (pending) return;
    setPending(key);
    try {
      const outcome = await runAction(request);
      if (outcome.ok) after?.();
    } finally {
      setPending(null);
    }
  };
  // Add filter to list (face, `shopping.add` with its Undo): one tap at a time, as the other sheet actions.
  const addToList = async (key: string, entry: string, list: { id: string; name: string }) => {
    if (pending) return;
    setPending(key);
    try {
      await runAction({ capability: 'shopping.add', label: `Add to ${list.name}`, intent: { listId: list.id, entries: [{ name: entry, quantity: 1 }] } });
    } finally {
      setPending(null);
    }
  };
  return (
    <Dialog open onOpenChange={(value) => { if (!value) onClose(); }}>
      <DialogContent className="max-w-2xl overflow-y-auto" data-testid="tablet-maintenance-record">
        <DialogHeader>
          <DialogTitle className="font-headline text-2xl">{name ?? 'Removed'}</DialogTitle>
          <DialogDescription>
            {name ? [asset?.category, asset?.location, vehicle && [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || 'Maintenance' : 'This was removed meanwhile.'}
          </DialogDescription>
        </DialogHeader>
        {name && (
          <div className="space-y-5">
            <TabletRecordDetails details={asset ? assetDetails(asset, timeZone) : vehicle ? vehicleDetails(vehicle, timeZone) : []} notes={asset?.notes ?? vehicle?.notes} />
            <section className="space-y-2" aria-label="Schedules">
              <h2 className="font-headline text-lg font-semibold">Schedules</h2>
              {schedules.length === 0 ? <p className="text-muted-foreground">No schedules.</p> : (
                <ul className="space-y-2">
                  {schedules.map((target) => {
                    const scheduleName = scheduleNameOf(target);
                    const facts = scheduleFacts(target, logs, { today, timeZone, notes: asset?.notes ?? vehicle?.notes });
                    const listEntry = filterEntries[target.scheduleIndex] ?? null;
                    // A checklist item is never due, so it has nothing to complete (as the personal detail's `!checklist`).
                    const checklist = (target.targetType === 'home_asset' ? getAssetScheduleMode(target.schedule) : getVehicleScheduleMode(target.schedule)) === 'checklist';
                    const lines = [
                      facts.interval,
                      facts.filterSize ? `Filter size ${facts.filterSize}` : null,
                      facts.lastDone ? `Last done ${facts.lastDone}` : 'Not logged yet',
                      facts.nextDue ? `Next due ${facts.nextDue}` : 'No due date',
                    ].filter(Boolean);
                    return (
                      <li key={`${target.scheduleIndex}`} className="space-y-2 rounded-xl border border-border px-4 py-3" data-testid={`tablet-maintenance-schedule-${target.scheduleIndex}`}>
                        <span className="block min-w-0">
                          <span className="block text-base font-medium">{scheduleName}</span>
                          {lines.map((line) => <span key={line} className="block text-sm text-muted-foreground">{line}</span>)}
                        </span>
                        <span className="flex flex-wrap gap-2">
                          {!checklist && (
                            <button type="button" className={PRIMARY} onClick={() => { onLogSchedule(target); onClose(); }} data-testid="tablet-maintenance-log-schedule">
                              {isFilterSchedule(scheduleName) ? 'Log replacement' : 'Log service'}
                            </button>
                          )}
                          {listEntry && settings.sections.shopping && (
                            <button
                              type="button"
                              className={BUTTON}
                              disabled={pending !== null || !listDestination}
                              onClick={() => { if (listDestination) void addToList(`list:${target.scheduleIndex}`, listEntry, listDestination); }}
                              data-testid="tablet-maintenance-add-filter"
                            >
                              {listDestination ? `Add filter to ${listDestination.name}` : listDestination === null ? 'No shopping list yet' : 'Add filter to list'}
                            </button>
                          )}
                          <button type="button" className={BUTTON} onClick={() => setEditing(target)} data-testid="tablet-maintenance-edit-schedule">Edit schedule</button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            <section className="space-y-2" aria-label="Latest logs">
              <h2 className="font-headline text-lg font-semibold">Latest logs</h2>
              {ownLogs.length === 0 ? <p className="text-muted-foreground">No logs yet.</p> : (
                <ul className="space-y-2">
                  {ownLogs.map((log) => (
                    <li key={log.id} className="flex min-h-14 items-center justify-between gap-3 rounded-xl border border-border px-4 py-2" data-testid={`tablet-maintenance-log-${log.id}`}>
                      <span className="min-w-0">
                        <span className="block text-base font-medium">{getLogTitle(log)}</span>
                        <span className="block text-sm text-muted-foreground">{[formatDate(log.date), log.doneByName].filter(Boolean).join(' · ')}</span>
                      </span>
                      <button type="button" className={BUTTON} disabled={pending !== null} onClick={() => setConfirming({ key: `log:${log.id}`, text: deleteConfirmation({ kind: 'log', name: getLogTitle(log), files: ownFileCount(attachments, 'maintenance_log', log.id) }), request: { capability: 'maintenance.log.delete', label: `Deleted ${getLogTitle(log)}`, intent: { logId: log.id } } })} data-testid={`tablet-maintenance-delete-log-${log.id}`}>Delete</button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <div className="flex flex-wrap justify-between gap-2">
              <button type="button" className={BUTTON} disabled={pending !== null} onClick={() => setConfirming({
                key: 'record',
                text: deleteConfirmation({ kind: record.targetType, name, files: ownFileCount(attachments, record.targetType, record.targetId) }),
                request: { capability: 'maintenance.record.delete', label: `Deleted ${name}`, intent: { targetType: record.targetType, targetId: record.targetId } },
                after: onClose,
              })} data-testid="tablet-maintenance-delete-record">
                Delete {record.targetType === 'vehicle' ? 'vehicle' : 'asset'}
              </button>
              <span className="flex gap-2">
                <button type="button" className={BUTTON} onClick={onClose}>Close</button>
                <button type="button" className={PRIMARY} onClick={() => { onLog(record); onClose(); }} data-testid="tablet-maintenance-log-record">Log maintenance</button>
              </span>
            </div>
            <p className="text-sm text-muted-foreground">Deleting and editing schedules ask for your PIN. Serial numbers, purchase details, files and receipts are in HomeHub on a phone.</p>
          </div>
        )}
        {editing && <TabletScheduleEditDialog target={editing} onClose={() => setEditing(null)} />}
        <AlertDialog open={confirming !== null} onOpenChange={(value) => { if (!value) setConfirming(null); }}>
          <AlertDialogContent data-testid="tablet-maintenance-delete-confirm">
            <AlertDialogHeader>
              <AlertDialogTitle>{confirming?.text.title}</AlertDialogTitle>
              <AlertDialogDescription>{confirming?.text.description}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="min-h-12">Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="min-h-12 bg-destructive text-destructive-foreground hover:bg-destructive/90"
                data-testid="tablet-maintenance-delete-confirm-button"
                onClick={() => {
                  const chosen = confirming;
                  setConfirming(null);
                  if (chosen) void run(chosen.key, chosen.request, chosen.after);
                }}
              >
                {confirming?.text.confirm}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}

/** Edit one schedule (PIN, `maintenance.editSchedules`): its name, repeat and next due. */
function TabletScheduleEditDialog({ target, onClose }: { target: ScheduleCompletionTarget; onClose: () => void }) {
  const { runAction } = useTablet();
  const schedule = target.schedule as Record<string, unknown>;
  const asset = target.targetType === 'home_asset';
  const [name, setName] = useState(scheduleNameOf(target));
  const [interval, setRepeat] = useState(String((asset ? schedule.intervalValue : schedule.intervalMonths) ?? ''));
  const [frequency, setFrequency] = useState(String(schedule.frequencyType ?? 'months'));
  const [miles, setMiles] = useState(String(schedule.intervalMiles ?? ''));
  const [nextDue, setNextDue] = useState(String(schedule.nextDueDate ?? ''));
  const [error, setError] = useState<string | null>(null);
  const form = useTabletSubmit();
  useBackCloses(true, onClose);
  // Unsaved edits keep the tablet from idle-returning or reloading under the form (PR #212 review).
  const [initial] = useState(() => ({ name, interval, frequency, miles, nextDue }));
  const dirty = name !== initial.name || interval !== initial.interval || frequency !== initial.frequency
    || miles !== initial.miles || nextDue !== initial.nextDue;
  useUnsavedInput(dirty);
  const whole = (value: string) => (value.trim() ? Number(value) : null);
  const save = async () => {
    setError(null);
    const repeat = whole(interval);
    const repeatMiles = whole(miles);
    if (!name.trim()) return setError('Give it a name.');
    if ((repeat !== null && (!Number.isInteger(repeat) || repeat < 1)) || (repeatMiles !== null && (!Number.isInteger(repeatMiles) || repeatMiles < 1))) {
      return setError('Repeat values are whole numbers above zero.');
    }
    if (nextDue && !/^\d{4}-\d{2}-\d{2}$/.test(nextDue)) return setError('Pick the next due date.');
    const changes: Record<string, unknown> = asset
      ? { scheduleName: name.trim(), intervalValue: repeat, frequencyType: frequency, nextDueDate: nextDue || null }
      : { serviceName: name.trim(), intervalMonths: repeat, intervalMiles: repeatMiles, nextDueDate: nextDue || null };
    await form.submit(async (opId) => {
      const outcome = await runAction({ capability: 'maintenance.editSchedules', opId, label: `Saved ${name.trim()}`, intent: scheduleEditIntentOf(target, changes) });
      if (outcome.ok) onClose();
      return outcome;
    });
  };
  return (
    <Dialog open onOpenChange={(value) => { if (!value) onClose(); }}>
      <DialogContent className="max-w-xl" data-testid="tablet-maintenance-schedule">
        <DialogHeader>
          <DialogTitle className="font-headline text-2xl">Edit schedule</DialogTitle>
          <DialogDescription>Saving asks for your PIN.</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <Input value={name} onChange={(event) => setName(event.target.value)} aria-label="Name" maxLength={1000} className="min-h-12 text-lg" />
          <div className="flex gap-2">
            <Input value={interval} onChange={(event) => setRepeat(event.target.value.replace(/[^0-9]/g, ''))} inputMode="numeric" aria-label={asset ? 'Repeat every' : 'Repeat every (months)'} placeholder={asset ? 'Every' : 'Months'} className="min-h-12 text-base" data-testid="tablet-maintenance-schedule-interval" />
            {asset ? (
              <select value={frequency} onChange={(event) => setFrequency(event.target.value)} aria-label="Unit" className="min-h-12 rounded-md border border-input bg-background px-3 text-base">
                <option value="days">days</option>
                <option value="weeks">weeks</option>
                <option value="months">months</option>
                <option value="years">years</option>
              </select>
            ) : (
              <Input value={miles} onChange={(event) => setMiles(event.target.value.replace(/[^0-9]/g, ''))} inputMode="numeric" aria-label="Repeat every (miles)" placeholder="Miles" className="min-h-12 text-base" />
            )}
          </div>
          <Input type="date" value={nextDue} onChange={(event) => setNextDue(event.target.value)} aria-label="Next due" className="min-h-12 text-base" />
          {error && <p role="alert" className="text-sm font-medium text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
            <button type="submit" className={PRIMARY} disabled={form.busy} data-testid="tablet-maintenance-schedule-save">Save</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

