// Maintenance on a registered wall tablet (M8b; docs/modules/devices/README.md, "Maintenance
// on the tablet"). Pure: the room the view starts in (MA-26) and the intents the tablet sends
// for Done, Snooze, Log service and a schedule edit, built from the stored schedule as the
// personal page builds them (scheduleRef, cycleOf), so the server's checks are the same; and
// what the read-only Assets, Vehicles and History areas and the record sheet show (MA3-5).

import type { MaintenanceReminder } from '../../../functions/src/shared/maintenance-reminders';
import { toDay } from '../../../functions/src/shared/calendar';
import { publicDisplayName } from '../member-directory';
import { logDateLabel } from '../maintenance/display';
import { latestServiceLog, relativeDayText, type HistoryLog } from '../maintenance/history-line';
import { formatInterval, formatVehicleInterval } from '../maintenance/interval';
import { logTargetType } from '../maintenance/links';
import { cycleOf, scheduleRef, type StoredSchedule } from '../maintenance/operations';
import { serviceCompletionValues, type ScheduleCompletionTarget } from '../maintenance/schedules';
import { matchesRoom, sortLogs } from '../maintenance/filters';
import type { HomeAsset, MaintenanceAttachment, MaintenanceLog, Vehicle } from '../types';

/** "All rooms", chosen while the record named `room`; a new room on the record starts filtered again. */
export type RoomChoice = { room: string; all: boolean } | null;

/**
 * The room the Needs doing list shows: the tablet record's room (WT-4, edited from the Devices
 * list and applied live) unless "All rooms" was chosen for that same room; a tablet with no room
 * shows every room.
 */
export const maintenanceRoomView = (recordRoom: string | null | undefined, choice: RoomChoice): { room: string | null; all: boolean } => {
  const room = recordRoom?.trim() ? recordRoom.trim() : null;
  if (!room) return { room: null, all: true };
  if (choice && choice.all && choice.room === room) return { room: null, all: true };
  return { room, all: false };
};

/** A vehicle service with a mileage interval asks for the odometer first (as the personal page, MA-6a). */
export const needsMileageReading = (target: ScheduleCompletionTarget): boolean =>
  target.targetType === 'vehicle' && Boolean(target.schedule.intervalMiles);

const ownerIdOf = (target: ScheduleCompletionTarget) => (target.targetType === 'home_asset' ? target.asset.id : target.vehicle.id);

const scheduleIdOf = (target: ScheduleCompletionTarget) => scheduleRef(target.schedule as StoredSchedule, target.scheduleIndex, target.targetType);

/** The schedule's display name. */
export const scheduleNameOf = (target: ScheduleCompletionTarget): string => {
  const schedule = target.schedule as StoredSchedule;
  const name = target.targetType === 'home_asset' ? schedule.scheduleName : schedule.serviceName;
  return typeof name === 'string' && name.trim() ? name.trim() : target.targetType === 'home_asset' ? 'Scheduled maintenance' : 'Scheduled service';
};

export type CompleteDetails = { title?: string; notes?: string; cost?: number; serviceProvider?: string };

/**
 * A Done (or a Log service of a reminder: a completion with details) for one schedule cycle, or
 * null when the next due can't be worked out without asking (the server would refuse it).
 * `mileage`: the reading typed for a vehicle (else its recorded mileage).
 */
export const completeIntentOf = (
  target: ScheduleCompletionTarget,
  today: string,
  options: { mileage?: number; completedDate?: string; details?: CompleteDetails } = {},
): Record<string, unknown> | null => {
  const reading = target.targetType === 'vehicle' ? options.mileage ?? target.vehicle.currentMileage : undefined;
  const values = serviceCompletionValues(target, options.completedDate ?? today, reading);
  if (!values) return null;
  const details = options.details ?? {};
  const detailFields = Object.fromEntries(Object.entries({ title: details.title?.trim(), cost: details.cost, serviceProvider: details.serviceProvider?.trim() })
    .filter(([, value]) => value !== undefined && value !== ''));
  return {
    ownerType: target.targetType,
    ownerId: ownerIdOf(target),
    scheduleId: scheduleIdOf(target),
    seen: cycleOf(target.schedule as StoredSchedule),
    completedDate: values.completedDate,
    ...(typeof values.mileage === 'number' ? { mileage: values.mileage } : {}),
    ...(values.nextDueDate ? { nextDueDate: values.nextDueDate } : {}),
    ...(typeof values.nextDueMileage === 'number' ? { nextDueMileage: values.nextDueMileage } : {}),
    ...(details.notes?.trim() ? { notes: details.notes.trim() } : {}),
    ...(Object.keys(detailFields).length > 0 ? { details: { ...detailFields, type: 'routine' } } : {}),
  };
};

/** A Snooze of the cycle the card shows. */
export const snoozeIntentOf = (target: ScheduleCompletionTarget): Record<string, unknown> => ({
  ownerType: target.targetType,
  ownerId: ownerIdOf(target),
  scheduleId: scheduleIdOf(target),
  seen: cycleOf(target.schedule as StoredSchedule),
});

/**
 * A schedule edit (PIN): only that schedule, as it was shown (`base`) and as edited (`values`),
 * named by its id (a legacy schedule by its legacy key, which the server makes its id); the
 * server merges by id, so schedules someone else changed meanwhile keep their values.
 */
export const scheduleEditIntentOf = (target: ScheduleCompletionTarget, changes: Record<string, unknown>): Record<string, unknown> => {
  const id = scheduleIdOf(target);
  const base = { ...(target.schedule as StoredSchedule), id };
  delete (base as Record<string, unknown>).lastCompletion;
  // Timing makes it a scheduled item: a checklist item never becomes due, so a repeat or a next
  // due date given here switches it to scheduled (PR #212 review).
  const timed = ['intervalValue', 'intervalMonths', 'intervalMiles', 'nextDueDate'].some((field) => changes[field] !== null && changes[field] !== undefined && changes[field] !== '');
  const mode = timed ? { mode: 'scheduled' } : {};
  return { ownerType: target.targetType, ownerId: ownerIdOf(target), base: [base], values: [{ ...base, ...changes, ...mode }] };
};

/** A reminder's subject line ("Replace filter for Furnace"). */
export const reminderSubject = (reminder: Pick<MaintenanceReminder, 'title' | 'relatedName'>): string => `${reminder.title} for ${reminder.relatedName}`;

/**
 * A record's latest logs for the tablet's record sheet: the shared date-descending order
 * (`sortLogs`: newest date first, undated last), then the first `count`. The live listener
 * reads logs unordered (document-id order), so the slice must come after the sort.
 */
export const latestLogsOf = <T extends MaintenanceLog>(logs: readonly T[], record: { targetType: 'home_asset' | 'vehicle'; targetId: string }, count = 5): T[] =>
  sortLogs(logs.filter((log) => (record.targetType === 'home_asset' ? log.assetId === record.targetId : log.vehicleId === record.targetId))).slice(0, count);

/** The attachments a record owns (its own files, which a permanent delete removes). */
export const ownFileCount = (attachments: readonly Pick<MaintenanceAttachment, 'targetType' | 'targetId'>[], targetType: 'home_asset' | 'vehicle' | 'maintenance_log', targetId: string): number =>
  attachments.filter((attachment) => attachment.targetType === targetType && attachment.targetId === targetId).length;

const files = (count: number) => (count === 1 ? '1 attached file' : `${count} attached files`);

/**
 * What the tablet asks before a permanent delete (as the personal page's DeleteDialogs): the
 * record by name and what goes with it. Asked every time, also while a PIN session is open
 * (the PIN proves who, not that the tap was meant; these deletes have no Undo).
 */
export const deleteConfirmation = (
  target: { kind: 'log' | 'home_asset' | 'vehicle'; name: string; files: number },
): { title: string; description: string; confirm: string } => {
  const name = target.name.trim() || (target.kind === 'log' ? 'this log' : target.kind === 'vehicle' ? 'this vehicle' : 'this asset');
  const withFiles = target.files > 0 ? ` Its ${files(target.files)} will be deleted too.` : '';
  if (target.kind === 'log') {
    return { title: `Delete maintenance log "${name}"?`, description: `This permanently deletes the log.${withFiles} This cannot be undone.`, confirm: 'Delete log' };
  }
  const noun = target.kind === 'vehicle' ? 'vehicle' : 'home asset';
  return {
    title: `Delete ${noun} "${name}"?`,
    description: `This removes the ${noun} and its schedules. Its logs stay as general maintenance records, and its reminders are resolved.${withFiles} This cannot be undone.`,
    confirm: target.kind === 'vehicle' ? 'Delete vehicle' : 'Delete home asset',
  };
};

// ---------------------------------------------------------------------------------------------
// MA3-5: the tablet answers maintenance questions, read-only at device level (no face, no PIN):
// Assets, Vehicles, History and an asset's or vehicle's details. Only routine details are shown;
// private details (serial number, purchase date and price, VIN, licence plate, insurer, a log's
// cost and parts) and every attached file stay on phones.

/** One labelled detail line on the tablet's record sheet. */
export type TabletDetail = { label: string; value: string };

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * A stored day as the household-local day (`toDay`, as the reminder builder and `comingUp` read
 * it): a plain "2026-12-01" stays as it is; a legacy ISO instant ("2026-12-01T02:00:00Z") is the
 * day it fell on in the household zone (Nov 30 in Chicago), never its UTC date (PR #351 review).
 */
const householdDay = (value: unknown, timeZone: string): string | null => toDay(text(value) ?? undefined, timeZone);

const dayText = (value: unknown, timeZone: string): string | null => {
  const day = householdDay(value, timeZone);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [year, month, date] = day.split('-').map(Number);
  const value_ = new Date(Date.UTC(year, month - 1, date, 12));
  return Number.isNaN(value_.getTime()) ? null : value_.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
};

/**
 * An asset's routine details for the tablet (MA3-5): category, room, brand, model, warranty
 * and a "Needs attention" flag. Never the serial number, purchase date or price.
 */
export const assetDetails = (asset: Pick<HomeAsset, 'category' | 'location' | 'brand' | 'model' | 'warrantyExpiration' | 'warrantyLifetime' | 'warrantyProvider' | 'status'>, timeZone: string): TabletDetail[] => {
  const ends = dayText(asset.warrantyExpiration, timeZone);
  const warranty = asset.warrantyLifetime === true ? 'Lifetime' : ends ? `Until ${ends}` : null;
  return [
    { label: 'Category', value: text(asset.category) },
    { label: 'Room', value: text(asset.location) },
    { label: 'Brand', value: text(asset.brand) },
    { label: 'Model', value: text(asset.model) },
    { label: 'Warranty', value: warranty ? [warranty, text(asset.warrantyProvider)].filter(Boolean).join(' · ') : null },
    { label: 'Status', value: asset.status === 'needs_attention' ? 'Needs attention' : asset.status === 'retired' ? 'Retired' : null },
  ].filter((row): row is TabletDetail => Boolean(row.value));
};

/**
 * A vehicle's routine details for the tablet (MA3-5): the car, its last recorded mileage, the
 * registration and inspection dates. Never the VIN, plate, insurer, purchase date or price.
 */
export const vehicleDetails = (vehicle: Pick<Vehicle, 'year' | 'make' | 'model' | 'trim' | 'currentMileage' | 'registrationExpiration' | 'inspectionExpiration' | 'status'>, timeZone: string): TabletDetail[] => [
  { label: 'Vehicle', value: [vehicle.year, text(vehicle.make), text(vehicle.model), text(vehicle.trim)].filter(Boolean).join(' ') || null },
  { label: 'Mileage', value: typeof vehicle.currentMileage === 'number' && Number.isFinite(vehicle.currentMileage) ? `${vehicle.currentMileage.toLocaleString('en-US')} mi` : null },
  { label: 'Registration', value: dayText(vehicle.registrationExpiration, timeZone) ? `Expires ${dayText(vehicle.registrationExpiration, timeZone)}` : null },
  { label: 'Inspection', value: dayText(vehicle.inspectionExpiration, timeZone) ? `Expires ${dayText(vehicle.inspectionExpiration, timeZone)}` : null },
  { label: 'Status', value: vehicle.status === 'needs_attention' ? 'Needs attention' : vehicle.status === 'retired' ? 'Retired' : vehicle.status === 'sold' ? 'Sold' : null },
].filter((row): row is TabletDetail => Boolean(row.value));

/**
 * A filter size written in the record's notes or the schedule's name: "16 x 25", "16x25x1",
 * "20 by 20 by 1" read as "16 x 25", "16 x 25 x 1", "20 x 20 x 1". Null when none is written.
 */
export const filterSizeOf = (...sources: unknown[]): string | null => {
  const size = /(\d{1,3}(?:\.\d{1,2})?)\s*(?:x|×|by)\s*(\d{1,3}(?:\.\d{1,2})?)(?:\s*(?:x|×|by)\s*(\d{1,3}(?:\.\d{1,2})?))?/i;
  for (const source of sources) {
    const match = typeof source === 'string' ? source.match(size) : null;
    if (match) return [match[1], match[2], match[3]].filter(Boolean).join(' x ');
  }
  return null;
};

/** True for a schedule about a filter ("Replace HVAC filter", "Clean dishwasher filter"). */
export const isFilterSchedule = (name: string): boolean => /\bfilters?\b/i.test(name);

/** The shopping list's item limit (`parseQuickAdd`, 120 characters). */
const LIST_NAME_MAX = 120;

/**
 * "Add filter to list" (MA3-5): the shopping entry for a filter schedule of a home asset,
 * "Filter 16 x 25 for Central HVAC" (without a size when none is written), or null when the
 * schedule is not about a filter. Added through the existing `shopping.add` device action.
 */
export const filterListEntry = (asset: Pick<HomeAsset, 'name' | 'notes'>, scheduleName: string): string | null => {
  if (!isFilterSchedule(scheduleName)) return null;
  const size = filterSizeOf(asset.notes, scheduleName);
  const head = size ? `Filter ${size}` : 'Filter';
  const name = text(asset.name);
  return (name ? `${head} for ${name}` : head).slice(0, LIST_NAME_MAX);
};

/** One schedule on the record sheet: how often, when it was last done (and by whom) and when it is next due. */
export type ScheduleFacts = { interval: string | null; lastDone: string | null; nextDue: string | null; filterSize: string | null };

/**
 * What the record sheet says about a schedule (MA3-5, "When did we last change the furnace
 * filter?"): its repeat, the latest of the schedule's own completion day and its newest linked
 * log (`latestServiceLog`; the person through `publicDisplayName`, never an email), the next due
 * date or mileage, and a filter's size from the record's notes.
 */
export const scheduleFacts = (
  target: ScheduleCompletionTarget,
  logs: readonly HistoryLog[],
  options: { today: string; timeZone: string; notes?: string | null },
): ScheduleFacts => {
  const schedule = target.schedule as StoredSchedule & Record<string, unknown>;
  const name = scheduleNameOf(target);
  const interval = target.targetType === 'home_asset'
    ? formatInterval(schedule.intervalValue, schedule.frequencyType)
    : formatVehicleInterval(schedule.intervalMiles, schedule.intervalMonths);
  const owner = { type: target.targetType, id: ownerIdOf(target) } as const;
  const latest = latestServiceLog(logs, owner, { today: options.today, timeZone: options.timeZone, scheduleName: name, scheduleIds: [scheduleIdOf(target), typeof schedule.id === 'string' ? schedule.id : null] });
  const stored = householdDay(schedule.lastCompletedDate, options.timeZone);
  const day = [stored, latest?.day ?? null].filter((value): value is string => Boolean(value) && /^\d{4}-\d{2}-\d{2}$/.test(value as string) && (value as string) <= options.today).sort().pop() ?? null;
  const by = latest && latest.day === day ? publicDisplayName(latest.log.doneByName, '') : '';
  const lastDone = day ? `${dayText(day, options.timeZone)} (${relativeDayText(day, options.today)})${by ? ` by ${by}` : ''}` : null;
  const dueDay = dayText(schedule.nextDueDate, options.timeZone);
  const dueMiles = typeof schedule.nextDueMileage === 'number' ? `${schedule.nextDueMileage.toLocaleString('en-US')} mi` : null;
  const nextDue = [dueDay, dueMiles].filter(Boolean).join(' or ') || null;
  return { interval, lastDone, nextDue, filterSize: isFilterSchedule(name) ? filterSizeOf(options.notes, name) : null };
};

/**
 * The tablet's Assets list (MA3-5): the tablet's room first (room-aware, not room-exclusive),
 * then the other rooms and assets with no room, by name; retired assets last.
 */
export const tabletAssetOrder = <T extends Pick<HomeAsset, 'name' | 'location' | 'status'>>(assets: readonly T[], room: string | null | undefined): T[] => {
  const here = room?.trim() ? room.trim() : null;
  const rank = (asset: T) => (asset.status === 'retired' ? 2 : here && matchesRoom(asset.location, here) ? 0 : 1);
  return [...assets].sort((a, b) => rank(a) - rank(b) || String(a.name ?? '').localeCompare(String(b.name ?? '')));
};

/** The soonest next due household day among a record's schedules ("2027-03-01"), or null when none has one. */
export const soonestDue = (schedules: readonly { nextDueDate?: unknown }[] | undefined, timeZone: string): string | null =>
  (schedules ?? []).map((schedule) => householdDay(schedule.nextDueDate, timeZone)).filter((day): day is string => Boolean(day && /^\d{4}-\d{2}-\d{2}$/.test(day))).sort()[0] ?? null;

/** "Mar 1, 2027" for a stored day (or legacy instant), or null. */
export const tabletDayLabel = (value: unknown, timeZone: string): string | null => dayText(value, timeZone);

/** The tablet's Vehicles list: active first, by nickname; retired and sold last. */
export const tabletVehicleOrder = <T extends Pick<Vehicle, 'nickname' | 'status'>>(vehicles: readonly T[]): T[] => {
  const rank = (vehicle: T) => (vehicle.status === 'retired' || vehicle.status === 'sold' ? 1 : 0);
  return [...vehicles].sort((a, b) => rank(a) - rank(b) || String(a.nickname ?? '').localeCompare(String(b.nickname ?? '')));
};

/** One History row: the log, what it was for (the record's name, or its former name) and the line under it. */
export type HistoryRow<T> = { log: T; title: string; target: string; detail: string; record: { targetType: 'home_asset' | 'vehicle'; targetId: string } | null };

/**
 * The tablet's History (MA3-5): every log, newest first (`sortLogs`), with what it was for, its
 * date and who did it (`publicDisplayName`). No cost, parts or files: those stay on phones.
 * `record` names the asset or vehicle the row opens, while it still exists.
 */
export const tabletHistory = <T extends MaintenanceLog>(logs: readonly T[], assets: readonly Pick<HomeAsset, 'id' | 'name'>[], vehicles: readonly Pick<Vehicle, 'id' | 'nickname'>[]): HistoryRow<T>[] => {
  const assetNames = new Map(assets.map((asset) => [asset.id, asset.name]));
  const vehicleNames = new Map(vehicles.map((vehicle) => [vehicle.id, vehicle.nickname]));
  return sortLogs(logs).map((log) => {
    const type = logTargetType(log);
    const id = type === 'home_asset' ? log.assetId : type === 'vehicle' ? log.vehicleId : undefined;
    const live = id ? (type === 'home_asset' ? assetNames.get(id) : vehicleNames.get(id)) : undefined;
    const target = text(live) ?? text(log.formerTargetName) ?? 'General';
    const by = publicDisplayName(log.doneByName, '');
    return {
      log,
      title: text(log.title) ?? text(log.item) ?? 'Maintenance log',
      target,
      detail: [logDateLabel(log.date), by ? `by ${by}` : null].filter(Boolean).join(' · '),
      record: id && live !== undefined ? { targetType: type as 'home_asset' | 'vehicle', targetId: id } : null,
    };
  });
};
