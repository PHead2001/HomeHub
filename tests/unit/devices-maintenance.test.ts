import assert from 'node:assert/strict';
import { buildMaintenanceReminders } from '../../functions/src/shared/maintenance-reminders';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { choreAnswerMeaning, queuedSendResult, SENDABLE_CAPABILITIES, UNDO_CAPABILITY_OF } from '../../src/lib/devices/device-action-answers';
import { DEVICE_ACTION_POLICY, requiredLevel } from '../../src/lib/devices/action-policy';
import { dropNotice, queueAllowed } from '../../src/lib/devices/offline-queue';
import {
  assetDetails, filterListEntry, filterSizeOf, maintenanceRoomView, scheduleFacts, soonestDue, tabletAssetOrder, tabletHistory, tabletVehicleOrder, vehicleDetails,
} from '../../src/lib/devices/tablet-maintenance';
import type { HomeAsset, MaintenanceLog, Vehicle } from '../../src/lib/types';

// Maintenance on the tablet (M8b; docs/modules/devices/README.md, "Device actions: maintenance"):
// what the tablet sends, how each answer reads, which offer Undo, what the queue keeps or
// drops, and the room the view starts in.

const ok = (data: unknown) => ({ ok: true as const, data });

describe('what the tablet sends for maintenance', () => {
  it('Done, Log service and Snooze offer their own Undo; the PIN actions have none', () => {
    assert.equal(UNDO_CAPABILITY_OF['maintenance.complete'], 'maintenance.complete.undo');
    assert.equal(UNDO_CAPABILITY_OF['maintenance.log'], 'maintenance.log.undo');
    assert.equal(UNDO_CAPABILITY_OF['maintenance.snooze'], 'maintenance.snooze.undo');
    for (const capability of ['maintenance.editSchedules', 'maintenance.log.delete', 'maintenance.record.delete'] as const) {
      assert.equal(UNDO_CAPABILITY_OF[capability], undefined, capability);
      assert.ok(SENDABLE_CAPABILITIES.has(capability), capability);
    }
    // Every sendable capability has a sender in the tablet's pipeline.
    const source = readFileSync('src/components/devices/use-device-actions.tsx', 'utf8');
    for (const capability of SENDABLE_CAPABILITIES) assert.ok(source.includes(`'${capability}': (base`), capability);
  });

  it('face actions queue for anyone with the points PIN on Everyone; PIN actions never queue', () => {
    for (const capability of ['maintenance.complete', 'maintenance.log', 'maintenance.snooze'] as const) {
      assert.equal(requiredLevel(capability, { pointsPin: 'everyone', actorRole: 'child' }), 'face', capability);
      assert.equal(queueAllowed(capability, { pointsPin: 'everyone', actorRole: 'member' }), true, capability);
    }
    for (const capability of ['maintenance.editSchedules', 'maintenance.log.delete', 'maintenance.record.delete'] as const) {
      assert.equal(DEVICE_ACTION_POLICY[capability].levelClass, 'pin', capability);
      assert.equal(queueAllowed(capability, { pointsPin: 'off', actorRole: 'owner' }), false, capability);
    }
  });
});

describe('answers', () => {
  it('applied answers offer Undo; no-op answers are plain notices that never say done', () => {
    assert.deepEqual(choreAnswerMeaning('maintenance.complete', { result: { status: 'completed' } }, 'Replace filter'), { undoable: true, message: 'Replace filter: done.' });
    assert.deepEqual(choreAnswerMeaning('maintenance.log', { result: { status: 'saved' } }, 'Checked filter'), { undoable: true, message: 'Checked filter: logged.' });
    assert.deepEqual(choreAnswerMeaning('maintenance.snooze', { result: { status: 'snoozed' } }, 'Replace filter'), { undoable: true, message: 'Replace filter: snoozed a week.' });
    const already = choreAnswerMeaning('maintenance.complete', { result: { status: 'already_done', byName: 'Sam' } }, 'x');
    assert.deepEqual(already, { undoable: false, notice: true, message: 'Already done by Sam.' });
    assert.equal(choreAnswerMeaning('maintenance.complete', { result: { status: 'already_done', byName: 'sam@example.test' } }, 'x').message.includes('@'), false);
    for (const status of ['changed', 'gone', 'refused']) {
      const meaning = choreAnswerMeaning('maintenance.complete', { result: { status, reason: 'mileage_required' } }, 'x');
      assert.equal(meaning.undoable, false, status);
      assert.equal(meaning.notice, true, status);
      assert.doesNotMatch(meaning.message, /: done\.$/, status);
    }
    assert.equal(choreAnswerMeaning('maintenance.editSchedules', { result: { status: 'saved' } }, 'Schedules for Furnace').message, 'Schedules for Furnace.');
    assert.equal(choreAnswerMeaning('maintenance.log.delete', { result: { status: 'deleted' } }, 'Delete log').undoable, false);
    assert.equal(choreAnswerMeaning('maintenance.editSchedules', { result: { status: 'too_many_schedules' } }, 'x').notice, true);
  });

  it('a queued Done or Snooze that changed nothing is dropped with a notice that says why', () => {
    assert.deepEqual(queuedSendResult('maintenance.complete', ok({ result: { status: 'completed' } })), { ok: true });
    assert.deepEqual(queuedSendResult('maintenance.snooze', ok({ result: { status: 'snoozed' } })), { ok: true });
    assert.deepEqual(queuedSendResult('maintenance.log', ok({ result: { status: 'saved' } })), { ok: true });
    const changed = queuedSendResult('maintenance.complete', ok({ result: { status: 'changed' } }));
    assert.equal(changed.ok, false);
    const notice = dropNotice([{ entry: { actorName: 'Max', capability: 'maintenance.complete' } as never, code: changed.ok ? 'failed' : changed.code, reason: changed.ok ? undefined : changed.reason }]);
    assert.equal(notice, "1 change from this tablet couldn't be saved: this changed since it was shown. The latest is shown now.");
    const done = queuedSendResult('maintenance.complete', ok({ result: { status: 'already_done', byName: 'Sam' } }));
    assert.deepEqual(done, { ok: false, code: 'conflict', reason: 'already done by Sam.' });
    for (const undo of ['maintenance.complete.undo', 'maintenance.log.undo', 'maintenance.snooze.undo'] as const) {
      for (const status of ['undone', 'already_undone', 'not_applied']) assert.deepEqual(queuedSendResult(undo, ok({ status })), { ok: true }, `${undo} ${status}`);
      assert.deepEqual(queuedSendResult(undo, ok({ status: 'has_attachments' })), { ok: false, code: 'changed_since' });
    }
  });

  it('an Undo that changed nothing (files on the log) is a refusal, never "Undone."', () => {
    const source = readFileSync('src/components/devices/use-device-actions.tsx', 'utf8');
    assert.match(source, /status === 'has_attachments' \? \{ ok: false, code: 'not_undoable' \}/);
    for (const undo of ['maintenance.complete.undo', 'maintenance.log.undo', 'maintenance.snooze.undo']) {
      const escaped = undo.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
      assert.match(source, new RegExp(`'${escaped}': \\(base\\) => [a-zA-Z]+\\(base\\)\\.then\\(maintenanceUndoAnswer\\)`), undo);
    }
  });
});

describe('the room the view starts in (MA-26)', () => {
  it("the tablet's room by default, all rooms on request, and no filter without a room", () => {
    assert.deepEqual(maintenanceRoomView('Kitchen', null), { room: 'Kitchen', all: false });
    assert.deepEqual(maintenanceRoomView('Kitchen', { room: 'Kitchen', all: true }), { room: null, all: true });
    // The record's room changed since "All rooms" was chosen: the new room applies again.
    assert.deepEqual(maintenanceRoomView('Garage', { room: 'Kitchen', all: true }), { room: 'Garage', all: false });
    assert.deepEqual(maintenanceRoomView('  ', null), { room: null, all: true });
  });
});

describe('unsaved schedule edits on a tablet (PR #212 review)', () => {
  it('the schedule dialog registers its unsaved input, so idle return and reloads wait for it', () => {
    const source = readFileSync('src/components/devices/tablet-maintenance.tsx', 'utf8');
    const dialog = source.slice(source.indexOf('function TabletScheduleEditDialog'));
    assert.match(dialog.slice(0, 2000), /useUnsavedInput\(dirty\)/);
    assert.match(dialog.slice(0, 2000), /const dirty = name !== initial\.name/);
  });

  it('the log form counts its title and odometer reading as unsaved input too', () => {
    const source = readFileSync('src/components/devices/tablet-maintenance.tsx', 'utf8');
    const dialog = source.slice(source.indexOf('function TabletLogServiceDialog'));
    assert.match(dialog.slice(0, 2500), /useUnsavedInput\(title !== initial\.title \|\| mileage !== initial\.mileage/);
  });
});

describe('tablet entries stay inside the request budget, and timing schedules a checklist item (PR #212 review)', () => {
  it('the log form limits its text and checks it before asking who is here', () => {
    const source = readFileSync('src/components/devices/tablet-maintenance.tsx', 'utf8');
    assert.match(source, /export const TABLET_LOG_TEXT_MAX = 8000;/);
    assert.match(source, /maxLength=\{TABLET_LOG_TEXT_MAX\}/);
    const dialog = source.slice(source.indexOf('function TabletLogServiceDialog'));
    assert.ok(dialog.indexOf('title.length + notes.length + provider.length > TABLET_LOG_TEXT_MAX') > 0, 'checked in the log dialog');
    assert.ok(dialog.indexOf('title.length + notes.length + provider.length > TABLET_LOG_TEXT_MAX') < dialog.indexOf('form.submit('), 'checked before dispatch');
  });
  it('a repeat or a next due date turns a checklist item into a scheduled one; a rename does not', async () => {
    const { scheduleEditIntentOf } = await import('../../src/lib/devices/tablet-maintenance');
    const asset = { id: 'a1', name: 'Fridge', category: 'Appliance', status: 'active', householdId: 'h', createdAt: 'x', updatedAt: 'x', schedules: [{ id: 's1', mode: 'checklist', scheduleName: 'Clean coils' }] };
    const target = { targetType: 'home_asset', asset, scheduleIndex: 0, schedule: asset.schedules[0] } as never;
    const timed = scheduleEditIntentOf(target, { scheduleName: 'Clean coils', intervalValue: 6, frequencyType: 'months', nextDueDate: '2026-12-01' }) as { values: Array<Record<string, unknown>> };
    assert.equal(timed.values[0].mode, 'scheduled');
    const renamed = scheduleEditIntentOf(target, { scheduleName: 'Clean the coils', intervalValue: null, frequencyType: 'months', nextDueDate: null }) as { values: Array<Record<string, unknown>> };
    assert.equal(renamed.values[0].mode, 'checklist');
  });
});

describe('what the tablet shows, read-only (MA3-5)', () => {
  const hvac: HomeAsset = {
    id: 'hvac', householdId: 'h', name: 'Central HVAC', category: 'HVAC', location: 'Hallway', brand: 'Carrier', model: 'X1', serialNumber: 'SN-SECRET',
    purchaseDate: '2020-01-01', purchasePrice: 5000, warrantyExpiration: '2030-01-01', warrantyProvider: 'Carrier', status: 'active',
    notes: 'Filter is 16 x 25 x 1, MERV 8.', createdAt: '', updatedAt: '',
    schedules: [
      { id: 'filter', mode: 'scheduled', scheduleName: 'Replace HVAC filter', frequencyType: 'months', intervalValue: 3, lastCompletedDate: '2026-09-01', nextDueDate: '2026-12-01' },
      { id: 'tune', mode: 'scheduled', scheduleName: 'Tune-up', frequencyType: 'years', intervalValue: 1, nextDueDate: '2027-04-01' },
    ],
  };
  const car: Vehicle = {
    id: 'car', householdId: 'h', nickname: 'Family car', year: 2019, make: 'Honda', model: 'Civic', vin: 'VIN-SECRET', licensePlate: 'PLATE-SECRET', insuranceProvider: 'Insurer',
    purchasePrice: 20000, currentMileage: 42000, registrationExpiration: '2027-02-01', status: 'active', createdAt: '', updatedAt: '',
    serviceSchedules: [{ id: 'oil', mode: 'scheduled', serviceName: 'Oil change', intervalMiles: 5000, intervalMonths: 6, nextDueMileage: 45000, nextDueDate: '2027-01-15' }],
  };

  it('routine details only: never the serial number, purchase, VIN, plate or insurer', () => {
    const asset = JSON.stringify(assetDetails(hvac, 'America/Chicago'));
    assert.match(asset, /Hallway/);
    assert.match(asset, /Carrier/);
    assert.match(asset, /Until Jan 1, 2030/);
    for (const secret of ['SN-SECRET', '5000', '5,000', '2020']) assert.ok(!asset.includes(secret), secret);
    const vehicle = JSON.stringify(vehicleDetails(car, 'America/Chicago'));
    assert.match(vehicle, /2019 Honda Civic/);
    assert.match(vehicle, /42,000 mi/);
    assert.match(vehicle, /Expires Feb 1, 2027/);
    for (const secret of ['VIN-SECRET', 'PLATE-SECRET', 'Insurer', '20000', '20,000']) assert.ok(!vehicle.includes(secret), secret);
  });

  it('a filter size is read from the notes; "Add filter to list" names it, only for a filter schedule', () => {
    assert.equal(filterSizeOf('Filter is 16 x 25 x 1, MERV 8.'), '16 x 25 x 1');
    assert.equal(filterSizeOf('uses a 20x20 filter'), '20 x 20');
    assert.equal(filterSizeOf('14 by 20 by 1'), '14 x 20 x 1');
    assert.equal(filterSizeOf(undefined, 'no size here'), null);
    assert.equal(filterListEntry(hvac, 'Replace HVAC filter'), 'Filter 16 x 25 x 1 for Central HVAC');
    assert.equal(filterListEntry({ name: 'Dishwasher' }, 'Clean dishwasher filter'), 'Filter for Dishwasher');
    assert.equal(filterListEntry(hvac, 'Tune-up'), null);
    assert.ok((filterListEntry({ name: 'x'.repeat(300), notes: '' }, 'filter') ?? '').length <= 120);
  });

  it("a schedule's facts answer \"when did we last change it, and what size?\"", () => {
    const logs = [
      { id: 'l1', targetType: 'home_asset', assetId: 'hvac', title: 'Replace HVAC filter', date: '2026-10-20', doneByName: 'Sam', completion: { scheduleId: 'filter' } },
      { id: 'l2', targetType: 'home_asset', assetId: 'hvac', title: 'Replace HVAC filter', date: '2026-08-01', doneByName: 'sam@example.test' },
    ] as unknown as MaintenanceLog[];
    const target = { targetType: 'home_asset', asset: hvac, schedule: hvac.schedules![0], scheduleIndex: 0 } as never;
    const facts = scheduleFacts(target, logs, { today: '2026-11-05', timeZone: 'America/Chicago', notes: hvac.notes });
    assert.equal(facts.interval, 'Every 3 months');
    assert.equal(facts.filterSize, '16 x 25 x 1');
    assert.match(facts.lastDone ?? '', /^Oct 20, 2026 \(.+ ago\) by Sam$/);
    assert.equal(facts.nextDue, 'Dec 1, 2026');
    // No log: the schedule's own completion day, with no name; an email is never shown.
    const bare = scheduleFacts(target, [logs[1]], { today: '2026-11-05', timeZone: 'America/Chicago', notes: hvac.notes });
    assert.match(bare.lastDone ?? '', /^Sep 1, 2026/);
    assert.ok(!(bare.lastDone ?? '').includes('@'));
    const oil = scheduleFacts({ targetType: 'vehicle', vehicle: car, schedule: car.serviceSchedules![0], scheduleIndex: 0 } as never, [], { today: '2026-11-05', timeZone: 'America/Chicago' });
    assert.equal(oil.interval, 'Every 5,000 miles or 6 months');
    assert.equal(oil.lastDone, null);
    assert.equal(oil.nextDue, 'Jan 15, 2027 or 45,000 mi');
    assert.equal(oil.filterSize, null);
  });

  it("assets: the tablet's room first, then the rest, retired last; vehicles: active first", () => {
    const assets = [
      { name: 'Washer', location: 'Laundry', status: 'active' },
      { name: 'Old fridge', location: 'Kitchen', status: 'retired' },
      { name: 'Dishwasher', location: ' kitchen ', status: 'active' },
      { name: 'Attic fan', location: undefined, status: 'active' },
    ] as HomeAsset[];
    assert.deepEqual(tabletAssetOrder(assets, 'Kitchen').map((a) => a.name), ['Dishwasher', 'Attic fan', 'Washer', 'Old fridge']);
    assert.deepEqual(tabletAssetOrder(assets, null).map((a) => a.name), ['Attic fan', 'Dishwasher', 'Washer', 'Old fridge']);
    const vehicles = [{ nickname: 'Truck', status: 'sold' }, { nickname: 'Van', status: 'active' }, { nickname: 'Bike', status: 'needs_attention' }] as Vehicle[];
    assert.deepEqual(tabletVehicleOrder(vehicles).map((v) => v.nickname), ['Bike', 'Van', 'Truck']);
    assert.equal(soonestDue(hvac.schedules, 'America/Chicago'), '2026-12-01');
    assert.equal(soonestDue([], 'America/Chicago'), null);
  });

  it('history: newest first, what it was for and who, never cost or an email; a removed record opens nothing', () => {
    const logs = [
      { id: 'a', targetType: 'home_asset', assetId: 'hvac', title: 'Replace HVAC filter', date: '2026-10-20', doneByName: 'Sam', cost: 987 },
      { id: 'b', targetType: 'vehicle', vehicleId: 'car', title: 'Oil change', date: '2026-11-01', doneByName: 'alex@example.test' },
      { id: 'c', targetType: 'general', formerTargetType: 'home_asset', formerTargetName: 'Old boiler', title: 'Serviced', date: '2025-01-01' },
      { id: 'd', targetType: 'home_asset', assetId: 'gone', title: 'Fixed', date: '' },
    ] as unknown as MaintenanceLog[];
    const rows = tabletHistory(logs, [hvac], [car]);
    assert.deepEqual(rows.map((row) => row.log.id), ['b', 'a', 'c', 'd']);
    assert.deepEqual(rows.map((row) => row.target), ['Family car', 'Central HVAC', 'Old boiler', 'General']);
    assert.equal(rows[0].detail, 'Nov 1, 2026');
    assert.equal(rows[1].detail, 'Oct 20, 2026 · by Sam');
    assert.ok(!JSON.stringify(rows.map((row) => [row.title, row.target, row.detail])).includes('987'));
    assert.deepEqual(rows[1].record, { targetType: 'home_asset', targetId: 'hvac' });
    assert.equal(rows[2].record, null);
    assert.equal(rows[3].record, null);
  });
});

describe('legacy instants are read as the household day (PR #351 review)', () => {
  const TZ = 'America/Chicago';
  // 02:00 UTC on Dec 1 is the evening of Nov 30 in Chicago: the reminder builder and comingUp say Nov 30.
  const asset: HomeAsset = {
    id: 'a', householdId: 'h', name: 'Furnace', category: 'HVAC', status: 'active', createdAt: '', updatedAt: '', warrantyExpiration: '2027-03-01T03:00:00Z',
    schedules: [{ id: 'f', mode: 'scheduled', scheduleName: 'Replace filter', frequencyType: 'months', intervalValue: 3, lastCompletedDate: '2026-09-01T01:00:00Z', nextDueDate: '2026-12-01T02:00:00Z' }],
  };
  const car = { year: 2019, make: 'Honda', model: 'Civic', status: 'active', registrationExpiration: '2027-02-01T04:00:00Z', inspectionExpiration: '2027-05-10' } as Vehicle;

  it("the record sheet's next due, last done and the Assets row agree with the reminder builder", () => {
    const due = buildMaintenanceReminders([asset], [], '2026-11-05', TZ).find((reminder) => reminder.targetId === 'a' && reminder.group === 'scheduled');
    assert.ok(due);
    const facts = scheduleFacts({ targetType: 'home_asset', asset, schedule: asset.schedules![0], scheduleIndex: 0 } as never, [], { today: '2026-11-05', timeZone: TZ });
    assert.equal(facts.nextDue, 'Nov 30, 2026');
    assert.match(facts.lastDone ?? '', /^Aug 31, 2026/);
    assert.equal(soonestDue(asset.schedules, TZ), '2026-11-30');
    assert.equal(soonestDue([{ nextDueDate: '2026-12-01' }], TZ), '2026-12-01', 'a plain day stays as it is');
  });

  it('warranty, registration and inspection dates too; plain days unchanged', () => {
    assert.match(JSON.stringify(assetDetails(asset, TZ)), /Until Feb 28, 2027/);
    const vehicle = JSON.stringify(vehicleDetails(car, TZ));
    assert.match(vehicle, /Expires Jan 31, 2027/);
    assert.match(vehicle, /Expires May 10, 2027/);
  });
});
