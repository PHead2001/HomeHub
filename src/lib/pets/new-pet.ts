/**
 * A new pet's document (PE-30b, PE-22k), pure: the personal Add dialog's write
 * (`newPetData`/`runCreatePet`, ./profile-transaction.ts, with the client's `serverTimestamp()`) and the
 * wall tablet's `pets.pet.create` (`createPetAs`, src/lib/server/pet-records.ts, with the
 * Admin SDK's) build the same fields; only the meal plan's confirmation stamp is passed in.
 */
import { householdToday } from '../household-zone';
import type { MealSlot, PortionUnit } from './types';
import type { WeightUnit } from './weights';

/** The profile fields a form produces (see `petFieldsFromForm`). */
export type PetProfileFields = {
  name: string;
  type: string;
  dataAiHint: string;
  foodSchedule: string;
  feedingsPerDay: number | null;
  portionAmount: number | null;
  portionUnit: PortionUnit | null;
  slots: MealSlot[] | null;
  /** Optional vet contact; null removes a field (PE-28a). */
  vetName?: string | null;
  vetClinic?: string | null;
  vetPhone?: string | null;
  /** The unit weights are shown in (PE-28c). */
  weightUnit?: WeightUnit | null;
};

/** Who confirms a meal plan (the signed-in member, rules: the writer) and the household zone ("today"). */
export type MealConfirmer = { uid: string; name: string; timeZone?: string | null };

const optionalText = (value: string | null | undefined) => (value ? value : undefined);

/**
 * The new pet's document. `confirmedAt` is the plan's server-time stamp (each SDK's own
 * `serverTimestamp()`); the rules require server time.
 */
export function newPetDocument(fields: PetProfileFields, photoUrl: string, confirmer: MealConfirmer | undefined, now: Date, confirmedAt: unknown): Record<string, unknown> {
  const data: Record<string, unknown> = {
    name: fields.name,
    type: fields.type,
    dataAiHint: fields.dataAiHint,
    foodSchedule: fields.foodSchedule,
    photoUrl,
  };
  for (const key of ['vetName', 'vetClinic', 'vetPhone'] as const) {
    const value = optionalText(fields[key]);
    if (value) data[key] = value;
  }
  if (fields.weightUnit) data.weightUnit = fields.weightUnit;
  if (fields.slots && confirmer) {
    // A new pet has no earlier plan to keep; the count and portion follow the plan for older clients.
    const effectiveFrom = householdToday(confirmer.timeZone, now);
    data.mealPlan = { slots: fields.slots, effectiveFrom, confirmedAt, confirmedByUid: confirmer.uid, confirmedByName: confirmer.name };
    // No goal before the first plan (PE3-2): kept first through later edits, so a
    // changed plan never judges the days before the pet had meal times.
    data.mealPlanHistory = [{ until: effectiveFrom, perDay: null }];
    data.feedingsPerDay = fields.slots.length;
    data.portionAmount = fields.slots[0].amount;
    data.portionUnit = fields.slots[0].unit;
  } else {
    if (fields.feedingsPerDay) data.feedingsPerDay = fields.feedingsPerDay;
    if (fields.portionAmount) {
      data.portionAmount = fields.portionAmount;
      data.portionUnit = fields.portionUnit;
    }
  }
  return data;
}
