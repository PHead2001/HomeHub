'use client';

// The wall tablet's Maintenance areas (MA3-1, MA3-5; docs/modules/devices/README.md,
// "Maintenance on the tablet"): the area tabs (Needs doing, Assets, Vehicles, History), the
// home health score, the read-only Coming up list, the Assets, Vehicles and History lists, a
// record's routine details, and where "Add filter to list" adds to. Everything here is
// read-only at device level (no face, no PIN); the writes stay in tablet-maintenance.tsx as
// device actions through the shell.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { collection } from 'firebase/firestore';
import { Car, ChevronRight, HeartPulse, History, Home, ListChecks } from 'lucide-react';
import type { MaintenanceReminder } from '@functions/shared/maintenance-reminders';
import { Badge } from '@/components/ui/badge';
import { HealthRing } from '@/components/maintenance/health-ring';
import { db } from '@/lib/firebase';
import { getDocsOfflineAware } from '@/lib/firestore-offline';
import { comingUp, COMING_UP_DAYS } from '@/lib/maintenance/coming-up';
import { matchesRoom } from '@/lib/maintenance/filters';
import { HEALTH_BAND_LABELS, healthKey, isScored, type HomeHealth } from '@/lib/maintenance/health';
import { readListDestination } from '@/lib/shopping/destination-reads';
import { cn } from '@/lib/utils';
import {
  soonestDue, tabletAssetOrder, tabletDayLabel, tabletHistory, tabletVehicleOrder, type TabletDetail,
} from '@/lib/devices/tablet-maintenance';
import type { HomeAsset, MaintenanceLog, Vehicle } from '@/lib/types';

export type TabletMaintenanceArea = 'needs' | 'assets' | 'vehicles' | 'history';

type RecordRef = { targetType: 'home_asset' | 'vehicle'; targetId: string };

const ROW = 'flex min-h-14 w-full items-center gap-3 rounded-xl border border-border bg-card px-4 py-2 text-left transition-ui hover:bg-accent';

const AREAS: Array<{ key: TabletMaintenanceArea; label: string; icon: typeof Home }> = [
  { key: 'needs', label: 'Needs doing', icon: ListChecks },
  { key: 'assets', label: 'Assets', icon: Home },
  { key: 'vehicles', label: 'Vehicles', icon: Car },
  { key: 'history', label: 'History', icon: History },
];

/** The four areas (MA3-5). The Needs doing tab carries the whole household's count (MA3-1). */
export function TabletMaintenanceTabs({ area, onArea, needsCount }: { area: TabletMaintenanceArea; onArea: (area: TabletMaintenanceArea) => void; needsCount: number }) {
  return (
    <div role="tablist" aria-label="Maintenance" className="flex flex-wrap gap-2" data-testid="tablet-maintenance-tabs">
      {AREAS.map(({ key, label, icon: Icon }) => (
        <button
          key={key}
          type="button"
          role="tab"
          id={`tablet-maintenance-tab-${key}`}
          aria-selected={area === key}
          aria-controls={`tablet-maintenance-area-${key}`}
          onClick={() => onArea(key)}
          className={cn(
            'inline-flex min-h-12 min-w-12 items-center gap-2 rounded-full border px-5 text-base font-medium transition-ui',
            area === key ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background hover:bg-accent',
          )}
          data-testid={`tablet-maintenance-tab-${key}`}
        >
          <Icon aria-hidden className="h-5 w-5" />
          {label}
          {key === 'needs' && (
            <Badge variant={needsCount > 0 ? 'destructive' : 'secondary'} className="tabular-nums" data-testid="tablet-maintenance-count" aria-label={`${needsCount} need doing in the household`}>{needsCount}</Badge>
          )}
        </button>
      ))}
    </div>
  );
}

/** The area's panel, labelled by its tab. */
export function TabletMaintenanceAreaPanel({ area, children }: { area: TabletMaintenanceArea; children: ReactNode }) {
  return (
    <div role="tabpanel" id={`tablet-maintenance-area-${area}`} aria-labelledby={`tablet-maintenance-tab-${area}`} className="space-y-4" data-testid={`tablet-maintenance-area-${area}`}>
      {children}
    </div>
  );
}

/** The home health score (H10) for the whole household, read-only. */
export function TabletHealthSummary({ health }: { health: HomeHealth }) {
  const overall = health.overall;
  if (!overall || !isScored(overall)) {
    return (
      <div className="flex items-center gap-2 text-base text-muted-foreground" data-testid="tablet-maintenance-health" data-health-state="not-enough-tracked">
        <HeartPulse aria-hidden className="h-5 w-5" />
        Home health: not enough tracked yet
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 text-base" data-testid="tablet-maintenance-health" data-score={overall.score}>
      <HealthRing score={overall.score} band={overall.band} label="Home health" />
      <span>
        <span className="font-semibold">Home health {overall.score}</span>
        <span className="text-muted-foreground"> · {HEALTH_BAND_LABELS[overall.band]}</span>
      </span>
    </div>
  );
}

const SHOWN_COMING_UP = 8;

/**
 * Coming up (MA3-5), read-only: the next 90 days for the whole household (`comingUp`), less
 * what Needs doing already shows (each schedule on one card at a time), then services due by
 * mileage with no date. A row opens its asset or vehicle.
 */
export function TabletComingUp({ reminders, shown, today, timeZone, onOpen }: {
  reminders: readonly MaintenanceReminder[]; shown: ReadonlySet<string>; today: string; timeZone: string; onOpen: (record: RecordRef) => void;
}) {
  const [all, setAll] = useState(false);
  const entries = useMemo(() => {
    const upcoming = comingUp(reminders.filter((reminder) => !shown.has(reminder.id)), today, COMING_UP_DAYS, { timeZone });
    return [...upcoming.dated, ...upcoming.byMileage];
  }, [reminders, shown, today, timeZone]);
  const visible = all ? entries : entries.slice(0, SHOWN_COMING_UP);
  return (
    <section aria-labelledby="tablet-maintenance-coming-up" className="space-y-2" data-testid="tablet-maintenance-coming-up">
      <h2 id="tablet-maintenance-coming-up" className="font-headline text-xl font-semibold">Coming up</h2>
      {entries.length === 0 ? <p className="text-muted-foreground">Nothing else is due in the next {COMING_UP_DAYS} days.</p> : (
        <ul className="grid gap-2 lg:grid-cols-2">
          {visible.map(({ reminder, date, milesLeft }) => {
            const verb = reminder.group === 'warranty' || reminder.group === 'vehicle_document' ? 'Expires' : 'Due';
            const when = date ? `${verb} ${tabletDayLabel(date, timeZone)}` : typeof milesLeft === 'number' ? `${milesLeft.toLocaleString('en-US')} mi left` : '';
            return (
              <li key={reminder.id}>
                <button type="button" className={ROW} onClick={() => onOpen({ targetType: reminder.targetType === 'vehicle' ? 'vehicle' : 'home_asset', targetId: reminder.targetId })} data-testid="tablet-maintenance-coming-up-row">
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-medium [overflow-wrap:anywhere]">{reminder.title} · {reminder.relatedName}</span>
                    <span className="block text-sm text-muted-foreground">{when}{reminder.snoozed ? ' · Snoozed' : ''}</span>
                  </span>
                  <ChevronRight aria-hidden className="h-5 w-5 shrink-0 text-muted-foreground" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {entries.length > SHOWN_COMING_UP && (
        <button type="button" className="min-h-12 rounded-lg border border-border px-4 text-base font-medium" onClick={() => setAll((value) => !value)} aria-expanded={all}>
          {all ? 'Show fewer' : `Show all ${entries.length}`}
        </button>
      )}
    </section>
  );
}

function ScoreRing({ health, target, name }: { health: HomeHealth; target: RecordRef; name: string }) {
  const item = health.targets[healthKey(target.targetType, target.targetId)];
  return item ? <HealthRing score={item.score} band={item.band} label={`${name} health`} className="shrink-0" /> : null;
}

function RecordRow({ testId, title, detail, onClick, trailing }: { testId: string; title: string; detail: string; onClick: () => void; trailing?: ReactNode }) {
  return (
    <li>
      <button type="button" className={ROW} onClick={onClick} data-testid={testId}>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-base font-medium [overflow-wrap:anywhere]">{title}</span>
          {detail && <span className="block break-words text-sm text-muted-foreground">{detail}</span>}
        </span>
        {trailing}
        <ChevronRight aria-hidden className="h-5 w-5 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function Group({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h2 id={id} className="font-headline text-xl font-semibold">{title}</h2>
      <ul className="grid gap-2 lg:grid-cols-2">{children}</ul>
    </section>
  );
}

const dueLine = (day: string | null, timeZone: string) => (day ? `Next due ${tabletDayLabel(day, timeZone)}` : null);

/**
 * Assets (MA3-5), read-only: the tablet's room first ("In Kitchen"), then "Elsewhere in the
 * household" (room-aware, not room-exclusive), retired ones last; each with its health score
 * and next due. A row opens the record sheet.
 */
export function TabletAssetsArea({ assets, room, health, timeZone, onOpen }: { assets: readonly HomeAsset[]; room: string | null; health: HomeHealth; timeZone: string; onOpen: (record: RecordRef) => void }) {
  const ordered = tabletAssetOrder(assets, room);
  if (ordered.length === 0) return <p className="text-lg text-muted-foreground">No home assets yet. They are added in HomeHub on a phone.</p>;
  const here = room ? ordered.filter((asset) => asset.status !== 'retired' && matchesRoom(asset.location, room)) : [];
  const rest = ordered.filter((asset) => asset.status !== 'retired' && !here.includes(asset));
  const retired = ordered.filter((asset) => asset.status === 'retired');
  const row = (asset: HomeAsset) => (
    <RecordRow
      key={asset.id}
      testId={`tablet-maintenance-asset-${asset.id}`}
      title={asset.name}
      detail={[[asset.category, asset.location].filter(Boolean).join(' · '), dueLine(soonestDue(asset.schedules, timeZone), timeZone), asset.status === 'needs_attention' ? 'Needs attention' : null].filter(Boolean).join(' · ')}
      onClick={() => onOpen({ targetType: 'home_asset', targetId: asset.id })}
      trailing={<ScoreRing health={health} target={{ targetType: 'home_asset', targetId: asset.id }} name={asset.name} />}
    />
  );
  return (
    <div className="space-y-5" data-testid="tablet-maintenance-assets">
      {room && <Group id="tablet-assets-here" title={`In ${room}`}>{here.length > 0 ? here.map(row) : <li className="text-muted-foreground">No assets in {room}.</li>}</Group>}
      {rest.length > 0 && <Group id="tablet-assets-elsewhere" title={room ? 'Elsewhere in the household' : 'Home assets'}>{rest.map(row)}</Group>}
      {retired.length > 0 && <Group id="tablet-assets-retired" title="Retired">{retired.map(row)}</Group>}
    </div>
  );
}

/** Vehicles (MA3-5), read-only: each with its health score, mileage and next service. */
export function TabletVehiclesArea({ vehicles, health, timeZone, onOpen }: { vehicles: readonly Vehicle[]; health: HomeHealth; timeZone: string; onOpen: (record: RecordRef) => void }) {
  const ordered = tabletVehicleOrder(vehicles);
  if (ordered.length === 0) return <p className="text-lg text-muted-foreground">No vehicles yet. They are added in HomeHub on a phone.</p>;
  return (
    <ul className="grid gap-2 lg:grid-cols-2" data-testid="tablet-maintenance-vehicles">
      {ordered.map((vehicle) => (
        <RecordRow
          key={vehicle.id}
          testId={`tablet-maintenance-vehicle-${vehicle.id}`}
          title={vehicle.nickname}
          detail={[
            [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' '),
            typeof vehicle.currentMileage === 'number' ? `${vehicle.currentMileage.toLocaleString('en-US')} mi` : null,
            dueLine(soonestDue(vehicle.serviceSchedules, timeZone), timeZone),
            vehicle.status === 'sold' ? 'Sold' : vehicle.status === 'retired' ? 'Retired' : vehicle.status === 'needs_attention' ? 'Needs attention' : null,
          ].filter(Boolean).join(' · ')}
          onClick={() => onOpen({ targetType: 'vehicle', targetId: vehicle.id })}
          trailing={<ScoreRing health={health} target={{ targetType: 'vehicle', targetId: vehicle.id }} name={vehicle.nickname} />}
        />
      ))}
    </ul>
  );
}

const HISTORY_PAGE = 30;

/**
 * History (MA3-5), read-only: every log, newest first, with what it was for, when and by
 * whom (never cost, parts or files). A row whose asset or vehicle still exists opens it.
 */
export function TabletHistoryArea({ logs, assets, vehicles, onOpen }: { logs: readonly MaintenanceLog[]; assets: readonly HomeAsset[]; vehicles: readonly Vehicle[]; onOpen: (record: RecordRef) => void }) {
  const [count, setCount] = useState(HISTORY_PAGE);
  const rows = useMemo(() => tabletHistory(logs, assets, vehicles), [logs, assets, vehicles]);
  if (rows.length === 0) return <p className="text-lg text-muted-foreground">Nothing has been logged yet.</p>;
  return (
    <div className="space-y-3" data-testid="tablet-maintenance-history">
      <ul className="space-y-2">
        {rows.slice(0, count).map((row) => {
          const body = (
            <span className="min-w-0 flex-1">
              <span className="block break-words text-base font-medium [overflow-wrap:anywhere]">{row.title} · {row.target}</span>
              <span className="block text-sm text-muted-foreground">{row.detail}</span>
            </span>
          );
          return (
            <li key={row.log.id} data-testid={`tablet-maintenance-history-${row.log.id}`}>
              {row.record ? (
                <button type="button" className={ROW} onClick={() => onOpen(row.record!)}>
                  {body}
                  <ChevronRight aria-hidden className="h-5 w-5 shrink-0 text-muted-foreground" />
                </button>
              ) : <div className={cn(ROW, 'hover:bg-card')}>{body}</div>}
            </li>
          );
        })}
      </ul>
      {rows.length > count && (
        <button type="button" className="min-h-12 rounded-lg border border-border px-4 text-base font-medium" onClick={() => setCount((value) => value + HISTORY_PAGE)} data-testid="tablet-maintenance-history-more">
          Show more ({rows.length - count} older)
        </button>
      )}
    </div>
  );
}

/** A record's routine details and notes on the record sheet (MA3-5). */
export function TabletRecordDetails({ details, notes }: { details: readonly TabletDetail[]; notes?: string | null }) {
  if (details.length === 0 && !notes?.trim()) return null;
  return (
    <section className="space-y-2" aria-label="Details" data-testid="tablet-maintenance-details">
      {details.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-base">
          {details.map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="min-w-0 break-words [overflow-wrap:anywhere]">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {notes?.trim() && (
        <div className="rounded-xl bg-muted/50 p-3" data-testid="tablet-maintenance-notes">
          <h3 className="text-sm font-medium text-muted-foreground">Notes</h3>
          <p className="whitespace-pre-wrap break-words text-base [overflow-wrap:anywhere]">{notes.trim()}</p>
        </div>
      )}
    </section>
  );
}

export type TabletListDestination = { id: string; name: string } | null;

/**
 * Where "Add filter to list" adds (MA3-5): the shared destination resolver (`readListDestination`:
 * the household default Grocery list, else the one used most recently; with no Grocery list,
 * the list of any kind used most recently), read once while `enabled` (the Shopping section on
 * and a filter shown). `undefined` while it is read; null when there is no list or it can't be read.
 */
export function useTabletListDestination(householdId: string | null | undefined, enabled: boolean): TabletListDestination | undefined {
  const [list, setList] = useState<TabletListDestination | undefined>(undefined);
  useEffect(() => {
    if (!enabled || !householdId) return undefined;
    let live = true;
    void (async () => {
      try {
        const snapshot = await getDocsOfflineAware(collection(db, 'households', householdId, 'shopping-lists'));
        const lists = snapshot.docs.map((doc) => {
          const name = doc.get('name');
          const type = doc.get('type');
          return { id: doc.id, name: typeof name === 'string' && name.trim() ? name.trim() : 'Shopping list', ...(typeof type === 'string' ? { type } : {}) };
        });
        const choice = lists.length === 0 ? null : (await readListDestination(householdId, lists)).list;
        if (live) setList(choice ? { id: choice.id, name: choice.name } : null);
      } catch {
        if (live) setList(null);
      }
    })();
    return () => { live = false; };
  }, [enabled, householdId]);
  return enabled ? list : null;
}
