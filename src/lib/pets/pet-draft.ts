/**
 * The add and edit pet forms' values, defaults, checks and the profile fields they make
 * (PE-22k, PE-28, PE-30), pure: shared by the personal dialogs
 * (`src/components/pets/pet-form.tsx` re-exports them) and the wall tablet's Add pet, whose
 * server action (`createPetAs`, src/lib/server/pet-records.ts) checks the same values with
 * the same functions (PE3-8).
 */
import { parsePortion, speciesHintFor, validatePetForm, type PetFormErrors, type PetFormValues } from './care';
import { draftFromPlan, readMealPlan, slotsFromDraft, validateMealDraft, type MealSlotDraft, type MealSlotErrors } from './meal-plan';
import { EMPTY_VET, validateVet, vetDraftFrom, vetFields, type VetDraft, type VetErrors } from './profile';
import { DEFAULT_WEIGHT_UNIT, petWeightUnit, type WeightUnit } from './weights';
import type { MealSlot, PetProfile, PortionUnit } from './types';

export type PetFormState = PetFormValues & {
  type: string;
  portionUnit: PortionUnit;
  /** Meal time rows (PE-22k); empty keeps the legacy daily count. */
  meals: MealSlotDraft[];
  /** The unit weights are shown in (PE-28c). */
  weightUnit: WeightUnit;
} & VetDraft;

export const EMPTY_PET_FORM: PetFormState = {
  name: '',
  type: 'Dog',
  foodSchedule: '',
  feedingsPerDay: '',
  portionAmount: '',
  portionUnit: 'Cups',
  meals: [],
  weightUnit: DEFAULT_WEIGHT_UNIT,
  ...EMPTY_VET,
};

export function petFormFromProfile(pet: PetProfile): PetFormState {
  const portion = parsePortion(pet.foodSchedule);
  return {
    name: pet.name,
    type: pet.type || 'Other',
    foodSchedule: pet.foodSchedule ?? '',
    feedingsPerDay: pet.feedingsPerDay ? String(pet.feedingsPerDay) : '',
    portionAmount: pet.portionAmount ? String(pet.portionAmount) : '',
    portionUnit: pet.portionUnit ?? portion?.unit ?? 'Cups',
    meals: draftFromPlan(readMealPlan(pet)),
    weightUnit: petWeightUnit(pet),
    ...vetDraftFrom(pet),
  };
}

/** Field errors of the whole form: the pet fields, each meal row, and the plan. */
export type PetDraftErrors = { fields: PetFormErrors; meals: MealSlotErrors[]; plan: string | null; vet: VetErrors };

/**
 * Validates the add and edit forms. With meal times the free-text schedule is
 * optional (notes) and the legacy count and portion are not used; a pet that
 * already has confirmed meal times keeps at least one (a plan cannot be removed).
 */
export function validatePetDraft(values: PetFormState, existingNames: string[] = [], original?: PetFormState, confirmed = false): PetDraftErrors {
  const fields = validatePetForm(values, existingNames, original, { hasMealTimes: values.meals.length > 0 });
  const meals = validateMealDraft(values.meals);
  const plan = meals.plan ?? (confirmed && values.meals.length === 0 ? 'Keep at least one meal time.' : null);
  const vet = validateVet(values, original);
  return { fields, meals: meals.rows, plan, vet };
}

export function hasDraftErrors(errors: PetDraftErrors): boolean {
  return Object.keys(errors.fields).length > 0 || errors.plan !== null || errors.meals.some((row) => Object.keys(row).length > 0)
    || Object.keys(errors.vet).length > 0;
}

/**
 * The names an add form checks a new name against: every other pet's. The form's own pet (its id
 * taken when the form opened) is left out, so a create that committed while its answer was lost
 * (the pet already in the live list) is not its own duplicate and its retry can replay (PE3-8).
 */
export function otherPetNames(pets: readonly { id: string; name: string }[], petId: string): string[] {
  return pets.filter((pet) => pet.id !== petId).map((pet) => pet.name);
}

export const NO_DRAFT_ERRORS: PetDraftErrors = { fields: {}, meals: [], plan: null, vet: {} };

/**
 * Firestore fields for a pet from the form (optional numbers only when set).
 * `previous` is the stored pet when editing: an unchanged type keeps its photo
 * hint, so legacy species art survives a save (PE-8a).
 */
export function petFieldsFromForm(values: PetFormState, previous?: Pick<PetProfile, 'type' | 'dataAiHint'> | null) {
  const perDay = values.feedingsPerDay.trim() ? Number(values.feedingsPerDay) : null;
  const amount = values.portionAmount.trim() ? Number(values.portionAmount) : null;
  // With meal times the plan sets the count and portion (confirmMealPlan); the hidden legacy inputs are ignored.
  const slots: MealSlot[] | null = values.meals.length > 0 ? slotsFromDraft(values.meals) : null;
  return {
    name: values.name.trim(),
    type: values.type,
    dataAiHint: speciesHintFor(values.type, previous),
    foodSchedule: values.foodSchedule.trim(),
    feedingsPerDay: slots ? null : perDay,
    portionAmount: slots ? null : amount,
    portionUnit: !slots && amount ? values.portionUnit : null,
    slots,
    ...vetFields(values),
    weightUnit: values.weightUnit,
  };
}

export type PetFields = ReturnType<typeof petFieldsFromForm>;
