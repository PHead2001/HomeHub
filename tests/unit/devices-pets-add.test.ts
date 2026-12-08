import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { DEVICE_ACTION_POLICY, DEVICE_CAPABILITIES, requiredLevel } from '../../src/lib/devices/action-policy';

const policy = (capability: keyof typeof DEVICE_ACTION_POLICY) => DEVICE_ACTION_POLICY[capability];
import { choreAnswerMeaning, PET_PIN_CAPABILITIES, SENDABLE_CAPABILITIES } from '../../src/lib/devices/device-action-answers';
import { queueAllowed } from '../../src/lib/devices/offline-queue';
import { newPetDocument } from '../../src/lib/pets/new-pet';
import { EMPTY_PET_FORM, petFieldsFromForm, validatePetDraft, hasDraftErrors } from '../../src/lib/pets/pet-draft';
import { newPetData } from '../../src/lib/pets/profile-transaction';
import { canOptimizePetPhoto, ownedPhotoPath } from '../../src/lib/pets/profile';
import * as petForm from '../../src/components/pets/pet-form';

// PE3-8 (OD-9d): Add pet and a pet's photo on the wall tablet at PIN level; feeding and care stay
// face level. The server side (the gate, the create, the photo pipeline, replays) is in
// tests/server/device-pets-add.test.ts; the tablet itself in tests/e2e/devices-pets.spec.ts.

const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

describe('Add pet and pet photos on a tablet (PE3-8)', () => {
  it('pet create and photos are PIN level with pets.editProfiles; feeding and care stay face level for everyone', () => {
    for (const capability of ['pets.pet.create', 'pets.photo.upload'] as const) {
      assert.equal(policy(capability).levelClass, 'pin', capability);
      assert.deepEqual(policy(capability).permissions, ['pets.editProfiles'], capability);
      for (const pointsPin of ['off', 'kids', 'everyone'] as const) {
        for (const actorRole of ['owner', 'member', 'child'] as const) assert.equal(requiredLevel(capability, { pointsPin, actorRole }), 'pin', capability);
      }
      // A PIN action never waits in the offline queue: offline it is refused, never replayed later.
      assert.equal(queueAllowed(capability, { pointsPin: 'off', actorRole: 'owner' }), false, capability);
    }
    for (const capability of ['pets.feed', 'pets.feed.backdated', 'pets.care.add'] as const) {
      for (const pointsPin of ['off', 'kids', 'everyone'] as const) {
        for (const actorRole of ['owner', 'member', 'child'] as const) assert.equal(requiredLevel(capability, { pointsPin, actorRole }), 'face', capability);
      }
    }
    assert.ok(DEVICE_CAPABILITIES.includes('pets.pet.create'));
    assert.ok(SENDABLE_CAPABILITIES.has('pets.pet.create'));
    assert.ok(PET_PIN_CAPABILITIES.has('pets.pet.create'));
    // The photo's bytes never go through the action runtime (or its queue): their own server action.
    assert.equal(SENDABLE_CAPABILITIES.has('pets.photo.upload'), false);
  });

  it('Add pet answers read as the other PIN-level Pets actions (saved, a duplicate name, invalid)', () => {
    assert.deepEqual(choreAnswerMeaning('pets.pet.create', { status: 'saved', petId: 'pet-x' }, 'Maple added'), { undoable: false, message: 'Maple added.' });
    assert.deepEqual(choreAnswerMeaning('pets.pet.create', { status: 'refused', reason: 'duplicate-name' }, 'Maple added'), { undoable: false, notice: true, message: 'Another pet already has that name.' });
    assert.deepEqual(choreAnswerMeaning('pets.pet.create', { status: 'refused', reason: 'invalid', errors: { name: 'x' } }, 'Maple added'), { undoable: false, notice: true, message: 'Check the form and try again.' });
  });

  it('the form\'s values, defaults and checks are one pure module, shared by the personal dialogs and the tablet', () => {
    assert.equal(petForm.EMPTY_PET_FORM, EMPTY_PET_FORM);
    assert.equal(petForm.validatePetDraft, validatePetDraft);
    assert.equal(petForm.petFieldsFromForm, petFieldsFromForm);
    // Defaults: a dog, cups, no meal times, an empty name (refused).
    assert.equal(EMPTY_PET_FORM.type, 'Dog');
    assert.equal(EMPTY_PET_FORM.portionUnit, 'Cups');
    assert.ok(hasDraftErrors(validatePetDraft(EMPTY_PET_FORM)));
    assert.equal(read('src/lib/pets/pet-draft.ts').includes("'use client'"), false, 'importable by the server action');
    assert.equal(read('src/lib/pets/new-pet.ts').includes('firebase/firestore'), false, 'no client SDK in the shared document builder');
  });

  it('the tablet\'s new pet document is the personal one, but for the server-time stamp each SDK supplies', () => {
    const values = { ...EMPTY_PET_FORM, name: ' Maple ', type: 'Cat', meals: [{ id: 'm1', name: 'Breakfast', time: '07:30', amount: '0.5', unit: 'Cups' as const, offDays: [] }], vetPhone: '555 0100' };
    assert.equal(hasDraftErrors(validatePetDraft(values)), false);
    const fields = petFieldsFromForm(values);
    const now = new Date('2026-12-08T15:00:00Z');
    const confirmer = { uid: 'sam', name: 'Sam', timeZone: 'America/Chicago' };
    const personal = newPetData(fields, '', confirmer, now) as { mealPlan: Record<string, unknown> };
    const tablet = newPetDocument(fields, '', confirmer, now, 'SERVER-TIME') as { mealPlan: Record<string, unknown> };
    assert.equal(tablet.mealPlan.confirmedAt, 'SERVER-TIME');
    const { confirmedAt: _a, ...personalPlan } = personal.mealPlan;
    const { confirmedAt: _b, ...tabletPlan } = tablet.mealPlan;
    void _a; void _b;
    assert.deepEqual({ ...tablet, mealPlan: tabletPlan }, { ...personal, mealPlan: personalPlan });
    assert.equal((tablet as Record<string, unknown>).name, 'Maple');
    assert.equal((tablet as Record<string, unknown>).dataAiHint, 'cat');
  });

  it('a stored tablet photo is the pet\'s own (deletable as its photo) and loads resized through next/image (a thumbnail, never the original)', () => {
    const url = `https://firebasestorage.googleapis.com/v0/b/demo-bucket/o/${encodeURIComponent('households/h1/pets/pet-abc/1b4e28ba-2fa1-11d2-883f-0016d3cca427.jpg')}?alt=media&token=t`;
    assert.equal(canOptimizePetPhoto(url), true);
    assert.equal(ownedPhotoPath(url, { householdId: 'h1', petId: 'pet-abc', bucket: 'demo-bucket' }), 'households/h1/pets/pet-abc/1b4e28ba-2fa1-11d2-883f-0016d3cca427.jpg');
    assert.equal(ownedPhotoPath(url, { householdId: 'h1', petId: 'pet-other', bucket: 'demo-bucket' }), null);
    const config = read('next.config.ts');
    assert.match(config, /hostname: 'firebasestorage\.googleapis\.com'/);
    // The card and the Profile photo draw through PetPhoto (next/image with `sizes`).
    assert.match(read('src/components/devices/tablet-pet-photo.tsx'), /<PetPhoto [^>]*sizes="96px"/);
  });

  it('the tablet offers the camera and existing images, shrinks to the upload limits, and never writes with the client SDK', () => {
    const photo = read('src/components/devices/tablet-pet-photo.tsx');
    assert.match(photo, /capture: 'environment'/);
    assert.match(photo, /photoButtons\n/);
    assert.match(photo, /maxBytes: TABLET_PHOTO_MAX_BYTES, maxEdge: TABLET_PHOTO_MAX_EDGE, force: true/);
    assert.match(photo, /capability: 'pets\.photo\.upload'/);
    assert.match(photo, /capability: 'pets\.pet\.create'/);
    for (const forbidden of ['firebase/storage', 'firebase/firestore', 'pet-profile-api']) assert.equal(photo.includes(forbidden), false, forbidden);
    assert.equal(read('src/components/devices/tablet-pet-sheet.tsx').includes('Photos are changed from a phone'), false);
  });
});
