'use client';

import { deleteObject, getDownloadURL, getStorage, ref, uploadBytes } from 'firebase/storage';
import { deletePetAction } from '@/app/pets/actions';
import { getAiActionContext } from '@/ai/client';
import { petPhotoFolder } from '@/lib/pets/profile';
import { DuplicatePetNameError } from '@/lib/pets/profile';
import type { PetFormState } from '@/lib/pets/pet-draft';
import { newPetsOpId, PetsRecordRefused, runPetsRecord, type PetsRecordOutcome, type PetsSession } from '@/lib/pets/personal-records';
import type { PetPhotoChoice } from './pet-photo-draft';

export { newPetId } from '@/lib/pets/profile';

const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

/**
 * Uploads an already shrunk photo (`usePetPhotoDraft`, PE-21e) into the pet's own
 * folder (`households/{h}/pets/{petId}/<uuid>.<ext>`), so it can later be
 * deleted as that pet's photo and never as another's. The upload stays a client write to
 * Storage (its own rules: the pet's folder, an image, a size cap); the pet document is then
 * written by the server operation, which accepts only a photo in that folder.
 */
async function uploadPetPhoto(householdId: string, petId: string, file: File): Promise<{ url: string; path: string }> {
  const extension = EXTENSIONS[file.type] ?? file.name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? 'jpg';
  const path = `${petPhotoFolder(householdId, petId)}${crypto.randomUUID()}.${extension || 'jpg'}`;
  const storageRef = ref(getStorage(), path);
  await uploadBytes(storageRef, file, file.type ? { contentType: file.type } : undefined);
  return { url: await getDownloadURL(storageRef), path };
}

/** Removes an upload the pet never used, ignoring one that is already gone; other failures are logged. */
async function removeObject(path: string): Promise<void> {
  try {
    await deleteObject(ref(getStorage(), path));
  } catch (error) {
    if ((error as { code?: string })?.code !== 'storage/object-not-found') console.warn('Could not remove an unused pet photo', error);
  }
}

/** A refusal in the dialogs' terms: a name another pet has is `DuplicatePetNameError`. */
const asProfileError = (name: string) => (error: unknown): never => {
  if (error instanceof PetsRecordRefused && error.reason === 'duplicate-name') throw new DuplicatePetNameError(name.trim());
  throw error;
};

/** One operation id per Add dialog (its pet id): a retry of the same dialog is the same create. */
const createOps = new Map<string, string>();

/**
 * Creates a pet under `petId` (`newPetId`, one per Add dialog) through the server operation
 * (`pets.pet.create`, the one a wall tablet runs): the form's values are checked there
 * again, a name another pet has is refused (`DuplicatePetNameError`). A photo is uploaded
 * first; if the pet is then refused or fails, the upload is removed again. Queued (offline):
 * the pet appears once it syncs.
 */
export async function createPet(session: PetsSession, petId: string, values: PetFormState, photoFile: File | null): Promise<PetsRecordOutcome> {
  const uploaded = photoFile ? await uploadPetPhoto(session.householdId, petId, photoFile) : null;
  const opId = createOps.get(petId) ?? newPetsOpId();
  createOps.set(petId, opId);
  try {
    const outcome = await runPetsRecord({
      session,
      capability: 'pets.pet.create',
      opId,
      intent: { petId, values, ...(uploaded ? { photoUrl: uploaded.url } : {}) },
      display: { petName: values.name.trim() },
    }).catch(asProfileError(values.name));
    createOps.delete(petId);
    return outcome;
  } catch (error) {
    if (uploaded) await removeObject(uploaded.path);
    throw error;
  }
}

/**
 * Saves the Edit pet form (rename, type, schedule and meal times, vet, weight unit, photo)
 * through the server operation (`pets.profile.edit`). A new photo is uploaded first and
 * removed again when the save is refused or fails; the photo it replaced is deleted by the
 * server after the commit, only when it is the pet's own (PE-21f).
 */
export async function updatePet(session: PetsSession, petId: string, values: PetFormState, photo: PetPhotoChoice, petName?: string): Promise<PetsRecordOutcome> {
  const uploaded = photo.kind === 'replace' ? await uploadPetPhoto(session.householdId, petId, photo.file) : null;
  const photoUrl = uploaded ? uploaded.url : photo.kind === 'remove' ? '' : null;
  try {
    return await runPetsRecord({
      session,
      capability: 'pets.profile.edit',
      opId: newPetsOpId(),
      intent: { petId, values, photoUrl },
      display: { petName: petName ?? values.name.trim() },
    }).catch(asProfileError(values.name));
  } catch (error) {
    if (uploaded) await removeObject(uploaded.path);
    throw error;
  }
}

/** Deletes a pet and everything that belongs to it, on the server (D-P12). */
export async function deletePet(householdId: string, petId: string): Promise<'deleted' | 'already' | 'finishing'> {
  const result = await deletePetAction({ ...(await getAiActionContext(householdId)), petId });
  if (!result.ok) throw new Error(result.message);
  return result.status;
}
