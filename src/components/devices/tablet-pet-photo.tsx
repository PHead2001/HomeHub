'use client';

// PE3-8 (OD-9d): Add pet and a pet's photo on the wall tablet, both PIN level. Add pet is the
// personal Add dialog's own form (`PetFormFields`: defaults, species hint, meal times, vet;
// `validatePetDraft`) sent as `pets.pet.create` through the device action runtime (one pet id
// and one opId per opening, so a retry writes one pet; never queued: a PIN action needs the
// server). A photo (Take photo with the rear camera, or Choose photo) is shrunk here to what the
// server takes (JPEG, PNG or WebP, at most 1024 px and 640 KB, as product photos) and sent with
// `pets.photo.upload` (`execute`: its bytes go to their own server action, never the queue),
// after the pet is created, by the same person within the same PIN unlock. The server checks the
// bytes, re-encodes them without metadata and stores them in the pet's folder
// (src/lib/server/device-pet-photo.ts). Cards show photos through `PetPhoto` (`next/image` at the
// card's size: a resized copy, never the stored original).

import { useRef, useState } from 'react';
import { Camera, ImageIcon, Loader2, Trash2 } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from '@/hooks/use-toast';
import { useUnsavedInput } from '@/hooks/use-shell-busy';
import { useBackCloses } from '@/hooks/use-back-closes';
import { PetFormFields, focusFirstError } from '@/components/pets/pet-form';
import { PetPhoto } from '@/components/pets/pet-photo';
import { latestOnly } from '@/lib/latest-only';
import { EMPTY_PET_FORM, NO_DRAFT_ERRORS, hasDraftErrors, otherPetNames, validatePetDraft, type PetDraftErrors, type PetFormState } from '@/lib/pets/pet-draft';
import { newPetId } from '@/lib/pets/profile';
import { downscaleImage } from '@/lib/images/downscale';
import { base64Of } from '@/lib/images/base64';
import { TABLET_PHOTO_MAX_BYTES, TABLET_PHOTO_MAX_EDGE, tabletPhotoSendable } from '@/lib/barcode/tablet-photo';
import { setPetPhotoFromTabletAction } from '@/app/pets/device-actions';
import { cn } from '@/lib/utils';
import { useTablet } from './tablet-context';
import { useTabletSubmit } from './use-tablet-submit';

const button = 'inline-flex min-h-12 items-center gap-2 rounded-lg border border-border px-4 text-base font-medium disabled:opacity-60';
const primary = 'inline-flex min-h-12 items-center gap-2 rounded-lg bg-primary px-4 text-base font-medium text-primary-foreground disabled:opacity-60';

/** A picked photo shrunk to what the tablet's photo action takes, or why it cannot be used. */
export async function shrinkTabletPhoto(file: File): Promise<{ ok: true; file: File } | { ok: false; error: string }> {
  const result = await downscaleImage(file, { maxBytes: TABLET_PHOTO_MAX_BYTES, maxEdge: TABLET_PHOTO_MAX_EDGE, force: true });
  if (!result.ok) return { ok: false, error: result.reason === 'too-large' ? 'This photo is still too large after shrinking it. Try another.' : 'That photo could not be read. Try another.' };
  return tabletPhotoSendable(result.file) ? { ok: true, file: result.file } : { ok: false, error: 'That photo could not be read. Try another.' };
}

/**
 * Sends a pet's photo (or its removal) as `pets.photo.upload`: PIN level, through the shell's
 * `runAction` (who, their PIN), with one opId per photo, so a retry answers as the first.
 */
export function useSendPetPhoto() {
  const { householdId, idToken, runAction } = useTablet();
  return async (pet: { id: string; name: string }, photo: File | 'remove', opId: string): Promise<boolean> => {
    let data: string | null = null;
    if (photo !== 'remove') {
      try {
        data = await base64Of(photo);
      } catch {
        toast({ variant: 'destructive', description: 'That photo could not be read. Try another.' });
        return false;
      }
    }
    const outcome = await runAction({
      capability: 'pets.photo.upload',
      label: photo === 'remove' ? `Remove ${pet.name}'s photo` : `Photo of ${pet.name}`,
      execute: async (actor) => {
        const reply = await setPetPhotoFromTabletAction({
          idToken: await idToken(), householdId, actorUid: actor.actorUid, ...(actor.pinSessionId ? { pinSessionId: actor.pinSessionId } : {}), opId, petId: pet.id,
          ...(photo === 'remove' ? { remove: true as const } : { contentType: photo.type, data: data! }),
        }).catch(() => ({ ok: false as const, code: 'failed' as const }));
        return reply.ok ? { ok: true } : reply;
      },
    });
    if (outcome.ok) toast({ description: photo === 'remove' ? `${pet.name}'s photo removed.` : `${pet.name}'s photo saved.` });
    return outcome.ok;
  };
}

const ID_PREFIX = 'tablet-add-pet';

/** Add pet (PIN level): the personal Add dialog's form, with Take photo and Choose photo. */
export function TabletAddPetDialog({ pets, onClose }: { pets: readonly { id: string; name: string }[]; onClose: () => void }) {
  const { runAction } = useTablet();
  const sendPhoto = useSendPetPhoto();
  const [values, setValues] = useState<PetFormState>(EMPTY_PET_FORM);
  // One id per opening (PE-30b): a retry or a second press writes the same pet.
  const [petId] = useState(newPetId);
  // Every other pet's name: this dialog's own pet, already listed after a create whose answer was
  // lost, is not a duplicate of itself, so Save can replay the same opId (Codex on #359).
  const existingNames = otherPetNames(pets, petId);
  // Only the latest pick or removal applies: a slower shrink never brings back a removed or
  // replaced photo (Codex on #359).
  const [selection] = useState(latestOnly);
  const [photo, setPhoto] = useState<{ file: File; opId: string } | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [errors, setErrors] = useState<PetDraftErrors>(NO_DRAFT_ERRORS);
  const [submitted, setSubmitted] = useState(false);
  const form = useTabletSubmit();
  // One save at a time across both steps (the pet, then its photo): a second tap while the photo
  // is sent would otherwise start another create for the same pet id.
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  useUnsavedInput(values.name.trim().length > 0 || Boolean(photo));
  useBackCloses(true, () => { if (saving.current) return false; onClose(); return true; });

  const change = (patch: Partial<PetFormState>) => {
    const next = { ...values, ...patch };
    setValues(next);
    if (submitted) setErrors(validatePetDraft(next, existingNames));
  };
  const pickPhoto = async (file: File | null) => {
    const token = selection.begin();
    setPhotoError(null);
    setPhoto(null);
    if (!file) {
      setPhotoBusy(false);
      return;
    }
    setPhotoBusy(true);
    const shrunk = await shrinkTabletPhoto(file).catch(() => ({ ok: false as const, error: 'That photo could not be read. Try another.' }));
    if (!selection.isCurrent(token)) return;
    if (shrunk.ok) setPhoto({ file: shrunk.file, opId: crypto.randomUUID() });
    else setPhotoError(shrunk.error);
    setPhotoBusy(false);
  };
  const save = async () => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    try {
      await saveOnce();
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const saveOnce = async () => {
    setSubmitted(true);
    if (photoBusy) return;
    const checked = validatePetDraft(values, existingNames);
    setErrors(checked);
    if (hasDraftErrors(checked)) {
      focusFirstError(ID_PREFIX, checked);
      return;
    }
    if (photoError) return;
    const name = values.name.trim();
    let created = false;
    await form.submit(async (opId) => {
      const outcome = await runAction({ capability: 'pets.pet.create', opId, label: `${name} added`, intent: { petId, values } });
      const status = (outcome.data as { status?: string; reason?: string } | undefined)?.status;
      created = outcome.ok && status === 'saved';
      if (!created && (outcome.data as { reason?: string } | undefined)?.reason === 'duplicate-name') {
        const taken = { ...checked, fields: { ...checked.fields, name: `You already have a pet named ${name}.` } };
        setErrors(taken);
        focusFirstError(ID_PREFIX, taken);
      }
      return outcome;
    });
    if (!created) return;
    if (photo && !(await sendPhoto({ id: petId, name }, photo.file, photo.opId))) {
      toast({ description: `${name} was added without the photo. Add it from ${name}'s Profile.` });
    }
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving.current) onClose(); }}>
      <DialogContent className="max-h-[min(90vh,calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px)))] max-w-2xl overflow-y-auto" data-testid="tablet-add-pet-dialog">
        <form noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <DialogHeader>
            <DialogTitle className="font-headline text-2xl">Add a pet</DialogTitle>
            <DialogDescription>A name and a feeding schedule or meal times are all you need. Saving asks for a tablet PIN.</DialogDescription>
          </DialogHeader>
          <PetFormFields
            idPrefix={ID_PREFIX}
            values={values}
            errors={errors}
            onChange={change}
            onPhotoChange={(file) => void pickPhoto(file)}
            photoBusy={photoBusy}
            photoError={photoError}
            photoButtons
          />
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className={button} disabled={busy} onClick={onClose}>Cancel</button>
            <button type="submit" className={primary} disabled={busy || photoBusy} data-testid="tablet-add-pet-save">
              {busy && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
              Save pet
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The pet sheet's Profile photo (PIN level): the current photo, Take photo, Choose photo, Remove. */
export function TabletPetPhotoControls({ pet, photoUrl, type, hint }: { pet: { id: string; name: string }; photoUrl: string; type?: string | null; hint?: string | null }) {
  const sendPhoto = useSendPetPhoto();
  const buttons = useTabletSubmit();
  const [error, setError] = useState<string | null>(null);
  const [shrinking, setShrinking] = useState(false);
  const busy = buttons.busy || shrinking;
  const picked = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setShrinking(true);
    const shrunk = await shrinkTabletPhoto(file).finally(() => setShrinking(false));
    if (!shrunk.ok) {
      setError(shrunk.error);
      return;
    }
    const opId = crypto.randomUUID();
    await buttons.run(async () => { await sendPhoto(pet, shrunk.file, opId); });
  };
  const input = (capture: boolean) => (
    <input
      type="file"
      accept={capture ? 'image/*' : 'image/jpeg,image/png,image/webp,image/gif'}
      {...(capture ? { capture: 'environment' as const } : {})}
      className="sr-only"
      tabIndex={-1}
      aria-hidden
      disabled={busy}
      data-testid={capture ? 'tablet-pet-photo-camera' : 'tablet-pet-photo-choose'}
      onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        void picked(file);
      }}
    />
  );
  return (
    <section className="flex flex-wrap items-center gap-3" aria-label="Photo" data-testid="tablet-pet-photo">
      <PetPhoto name={pet.name} type={type} hint={hint} photoUrl={photoUrl} sizes="96px" className="h-24 w-24 shrink-0 rounded-xl" />
      <div className="grid gap-2">
        <span className="flex flex-wrap gap-2">
          <label className={cn(button, 'cursor-pointer', busy && 'pointer-events-none opacity-60')}>
            <Camera aria-hidden className="h-4 w-4" /> Take photo{input(true)}
          </label>
          <label className={cn(button, 'cursor-pointer', busy && 'pointer-events-none opacity-60')}>
            <ImageIcon aria-hidden className="h-4 w-4" /> Choose photo{input(false)}
          </label>
          {photoUrl && (
            <button type="button" className={button} disabled={busy} onClick={() => void buttons.run(async () => { await sendPhoto(pet, 'remove', crypto.randomUUID()); })}>
              <Trash2 aria-hidden className="h-4 w-4" /> Remove photo
            </button>
          )}
        </span>
        {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : busy ? <p className="text-sm text-muted-foreground" role="status">Saving the photo…</p> : null}
      </div>
    </section>
  );
}
