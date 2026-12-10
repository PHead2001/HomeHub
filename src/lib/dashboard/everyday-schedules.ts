import type { EverydaySchedule } from '@/lib/dashboard/everyday';
import { isActionableAssetSchedule, isActionableVehicleSchedule, scheduleKeyFor, type ScheduleCompletionTarget } from '@/lib/maintenance/schedules';
import type { HomeAsset, HomeAssetSchedule, Vehicle, VehicleServiceSchedule } from '@/lib/types';

type Row = Record<string, unknown> & { id: string };
const str = (value: unknown, fallback = '') => (typeof value === 'string' && value.trim() ? value.trim() : fallback);

/**
 * The actionable schedules of active assets and vehicles, as Log service and mark done takes them
 * (QA3-4). Null rows mean that section could not be read: then no schedule is offered at all, so
 * a sentence that would have to choose between an asset's and a vehicle's schedule never resolves
 * to the one that happened to load (QA3-4 review).
 */
export function everydaySchedules(assetRows: Row[] | null, vehicleRows: Row[] | null): EverydaySchedule<ScheduleCompletionTarget>[] {
  if (!assetRows || !vehicleRows) return [];
  const found: EverydaySchedule<ScheduleCompletionTarget>[] = [];
  for (const row of assetRows) {
    if (row.status === 'retired' || !Array.isArray(row.schedules)) continue;
    const asset = row as unknown as HomeAsset;
    (row.schedules as HomeAssetSchedule[]).forEach((schedule, scheduleIndex) => {
      if (!schedule || typeof schedule !== 'object' || !isActionableAssetSchedule(schedule)) return;
      const name = str(schedule.scheduleName, 'Scheduled maintenance');
      found.push({ key: scheduleKeyFor(asset.id, schedule, scheduleIndex, 'home_asset'), name, ownerName: str(asset.name, 'Home asset'), ownerId: `asset-${asset.id}`, ownerWords: [str(asset.name), str(row.location), str(row.category)].filter(Boolean), target: { targetType: 'home_asset', asset, scheduleIndex, schedule } });
    });
  }
  for (const row of vehicleRows) {
    if (row.status === 'retired' || row.status === 'sold' || !Array.isArray(row.serviceSchedules)) continue;
    const vehicle = row as unknown as Vehicle;
    (row.serviceSchedules as VehicleServiceSchedule[]).forEach((schedule, scheduleIndex) => {
      if (!schedule || typeof schedule !== 'object' || !isActionableVehicleSchedule(schedule)) return;
      const name = str(schedule.serviceName, 'Scheduled service');
      found.push({ key: scheduleKeyFor(vehicle.id, schedule, scheduleIndex, 'vehicle'), name, ownerName: str(vehicle.nickname, 'Vehicle'), ownerId: `vehicle-${vehicle.id}`, ownerWords: [str(vehicle.nickname), str(row.make), str(row.model), 'car', 'vehicle'].filter(Boolean), target: { targetType: 'vehicle', vehicle, scheduleIndex, schedule } });
    });
  }
  return found;
}
