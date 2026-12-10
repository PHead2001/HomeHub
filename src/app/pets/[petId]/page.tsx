'use client';

import { useCallback, useEffect, useRef, useState, use } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { doc, onSnapshot, type DocumentSnapshot } from 'firebase/firestore';
import { ArrowLeft, CalendarDays, Edit, MoreVertical, NotebookPen, Pill, Sparkles, Trash2, Utensils } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { db } from '@/lib/firebase';
import type { ResilientHandle } from '@/lib/live/live-listener';
import { liveAnswer, liveFailure, liveNotice, petListenerKey, petSnapshotListener, staleNoticeText, type LiveState } from '@/lib/pets/live-listener';
import { useLiveRecovery } from '@/lib/live/live-recovery';
import { useSettledPetAccess } from '@/components/pets/pet-access';
import { petTabFromParam, PET_TABS, type PetTab } from '@/lib/pets/care';
import { feedingPlan, formatPortion, petPhotoMorphName } from '@/lib/pets/care';
import { readMealPlan } from '@/lib/pets/meal-plan';
import { morphStyle } from '@/lib/motion';
import type { PetProfile } from '@/lib/pets/types';
import { DuplicatePetNameError } from '@/lib/pets/profile';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FeedingLogClient } from '@/components/feeding-log';
import { MedicationLogClient } from '@/components/medication-log';
import { CareLogClient } from '@/components/care-log';
import { EditPetDialog } from '@/components/edit-pet-dialog';
import { DeletePetAlert } from '@/components/delete-pet-alert';
import { EmptyState } from '@/components/empty-state';
import { PetPhoto } from '@/components/pets/pet-photo';
import { petTypeLabel } from '@/components/pets/living-pet-card';
import { PetCareSummary } from '@/components/pets/pet-care-summary';
import { MealPlanList, SetMealTimesButton } from '@/components/pets/meal-status';
import { deletePet, updatePet } from '@/components/pets/pet-profile-api';
import type { PetFormState } from '@/components/pets/pet-form';
import { waitingWriteCopy } from '@/lib/pets/personal-writes';
import type { PetPhotoChoice } from '@/components/pets/pet-photo-draft';
import { NotesTab } from '@/components/pets/notes-tab';
import { PinnedNoteLine } from '@/components/pets/pinned-note-line';
import { VetContact } from '@/components/pets/vet-contact';
import { WeightCard } from '@/components/pets/weight-card';
import { PetDetailSkeletonBody } from '@/components/pets/pets-skeleton';
import { SignInPrompt } from '@/components/profile/sign-in-prompt';
import { returnFocusToPet } from '@/components/pets/focus';

export default function PetDetailPage({ params }: { params: Promise<{ petId: string }> }) {
  const { petId } = use(params);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { toast, toastError } = useToast();
  const { currentUser, permissions, loading: authLoading } = useAuth();
  const householdId = currentUser?.householdId ?? null;
  const canEdit = Boolean(permissions['pets.editProfiles']);

  const [petToEdit, setPetToEdit] = useState<PetProfile | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // The tab follows `?tab=` (PE-8f): a medication reminder tapped while this pet's
  // page is already open switches to its tab; choosing a tab updates the URL.
  const requestedTab = searchParams.get('tab');
  const [tab, setTab] = useState<PetTab>(petTabFromParam(requestedTab));
  const [seenTabParam, setSeenTabParam] = useState(requestedTab);
  if (requestedTab !== seenTabParam) {
    setSeenTabParam(requestedTab);
    if (requestedTab !== null) setTab(petTabFromParam(requestedTab));
  }
  // A medication reminder's link (`?tab=medication&dose=<courseId>`) opens Give
  // dose for that course (PE-24i); the param is removed once handled. Arriving
  // on the Medication tab from a link brings the tabs on screen on a phone (PE-13d).
  const doseParam = searchParams.get('dose');
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const clearDoseParam = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('dose')) return;
    params.delete('dose');
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }, [pathname, router]);
  const chooseTab = (next: PetTab) => {
    setTab(next);
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    // The URL catches up on a later render; the param check above then agrees with `tab`.
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  // Live pet document: edits from other members appear without a refresh. Keyed by
  // path so navigating between pets never shows the previous one. A resilient
  // listener (PE-8g): a failed read resubscribes on its own (backoff, `online`,
  // page visible); a refused one is reported as no access, without "Try again" (PE-18c).
  // Keyed by member and pets.view too, so a page refused for lack of access recovers when access returns.
  // On the settled access (`useSettledPetAccess`): no second subscription, and no flash of
  // "unavailable", while permissions settle after the first render.
  const access = useSettledPetAccess();
  const docKey = access ? petListenerKey(householdId ? `${householdId}/${petId}` : null, access) : null;
  const [loaded, setLoaded] = useState<LiveState<PetProfile>>({ key: null, value: null, loaded: false, failed: false });
  const petHandle = useRef<ResilientHandle | null>(null);
  const revalidate = useLiveRecovery();
  useEffect(() => {
    if (!householdId || !docKey) return;
    const handle = petSnapshotListener<DocumentSnapshot>(
      (next, error) => onSnapshot(doc(db, 'households', householdId, 'pets', petId), { includeMetadataChanges: true }, next, error),
      {
        revalidate,
        next: (snapshot) => {
          setLoaded(liveAnswer(docKey, snapshot.exists() ? ({ id: snapshot.id, ...snapshot.data() } as PetProfile) : null));
        },
        status: (status) => {
          if (status.kind === 'live') return;
          console.error('Error loading pet:', status.error);
          // A pet already on screen stays, with the failure recorded so the page says
          // it is reconnecting or that access changed (never silently stale).
          setLoaded((previous) => liveFailure(previous, docKey, status.kind));
        },
      },
    );
    petHandle.current = handle;
    return () => {
      handle.stop();
      if (petHandle.current === handle) petHandle.current = null;
    };
  }, [householdId, petId, docKey, revalidate]);

  const ready = loaded.key === docKey;
  const petShown = ready && Boolean(loaded.value);
  useEffect(() => {
    if (!petShown || (requestedTab !== 'medication' && !doseParam)) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'reduce';
    tabsRef.current?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  }, [petShown, requestedTab, doseParam]);
  const loading = authLoading || (Boolean(householdId) && !access) || (Boolean(docKey) && !ready);
  const pet = ready ? loaded.value : null;
  // With nothing loaded the failure is the page's state; with a pet on screen it is a notice beside it.
  const loadFailed = ready && !loaded.loaded ? loaded.failed : false;
  const missing = ready && loaded.loaded && !loaded.value;
  const notice = ready && pet ? liveNotice(loaded) : null;

  const handleUpdatePet = async (values: PetFormState, photo: PetPhotoChoice): Promise<boolean | 'name-taken'> => {
    if (!householdId || !pet || !currentUser) return false;
    const name = values.name.trim();
    try {
      // On the server (`pets.profile.edit`): meal times confirmed by this member on the household's
      // day (PE-22k); a rename keeps this page's id and every history under it (PE-30b), its
      // duplicate check reads the other pets in the same transaction.
      const outcome = await updatePet({ uid: currentUser.uid, householdId }, pet.id, values, photo, pet.name);
      setPetToEdit(null);
      toast(outcome.status === 'queued'
        ? waitingWriteCopy(outcome.durable, { title: 'Saved on this device', description: `${name}'s changes show when this device is back online.` }, `The changes to ${name} are waiting to send.`)
        : { title: 'Pet updated', description: `${name}'s details are saved.` });
      return true;
    } catch (error) {
      if (error instanceof DuplicatePetNameError) return 'name-taken';
      console.error('Error updating pet:', error);
      toastError(error, "Couldn't update the pet");
      return false;
    }
  };

  const handleDeletePet = async () => {
    setConfirmDelete(false);
    if (!householdId || !pet) return;
    try {
      // On the server: the pet, its histories, notes, weights, photos and open reminders (D-P12).
      await deletePet(householdId, pet.id);
      toast({ title: 'Pet deleted', description: `${pet.name} and everything logged for them have been removed.` });
      router.push('/pets');
    } catch (error) {
      console.error('Error deleting pet:', error);
      toastError(error, "Couldn't delete the pet");
    }
  };

  const backButton = (
    <div className="mb-4">
      <Button asChild variant="outline">
        <Link href="/pets">
          <ArrowLeft aria-hidden className="mr-2" />
          Back to All Pets
        </Link>
      </Button>
    </div>
  );

  if (loading) {
    return (
      // The route's own skeleton (PE-21g); its photo placeholder lands the /pets card → hero morph (H12).
      <div className="container mx-auto px-4 py-8" role="status" aria-busy="true" aria-label="Loading pet details">
        <PetDetailSkeletonBody />
      </div>
    );
  }

  if (!pet || !householdId) {
    return (
      <div className="container mx-auto px-4 py-8">
        {/* Signed out, in-app navigation would only lead to another sign-in (SL3-2): the prompt alone. */}
        {currentUser && backButton}
        {currentUser ? (
          <EmptyState
            kind="pets"
            title={missing ? 'This pet isn’t here' : loadFailed === 'unauthorized' ? 'This pet isn’t available to you' : 'This pet is unavailable right now'}
            description={
              missing
                ? 'It may have been removed. Your other pets are still on the Pets page.'
                : loadFailed === 'unauthorized'
                  ? "Your household role doesn't include viewing pets. Ask an owner or admin if you need access."
                  : "We couldn't load this pet. HomeHub keeps trying; check your connection or try again now."
            }
            action={loadFailed === 'retrying' ? { label: 'Try again', onClick: () => petHandle.current?.retryNow() } : loadFailed === 'unauthorized' ? undefined : { label: 'All pets', href: '/pets' }}
          />
        ) : (
          <SignInPrompt what="see your pets" />
        )}
      </div>
    );
  }

  const plan = feedingPlan(pet);
  const mealPlan = readMealPlan(pet);

  return (
    <div className="container mx-auto px-4 py-8">
      <EditPetDialog pet={petToEdit} onUpdatePet={handleUpdatePet} onOpenChange={(isOpen) => !isOpen && setPetToEdit(null)} onCloseAutoFocus={returnFocusToPet(pet.id)} />
      <DeletePetAlert isOpen={confirmDelete} petName={pet.name} onConfirm={handleDeletePet} onCancel={() => setConfirmDelete(false)} onCloseAutoFocus={returnFocusToPet(pet.id)} />

      {backButton}
      {notice && (
        <p role="status" className="-mt-2 mb-4 text-sm text-muted-foreground" data-testid="pet-stale">
          {staleNoticeText(notice, pet.name)}
        </p>
      )}

      {/* Phones (PE-13c): the name first, then the tabs, then the photo and Info cards below them. */}
      <div className="mb-4 md:hidden" data-testid="pet-phone-header">
        <h1 tabIndex={-1} data-pets-heading className="break-words font-headline text-2xl font-bold tracking-tight [overflow-wrap:anywhere] focus:outline-none">{pet.name}</h1>
        <p className="text-sm text-muted-foreground">{petTypeLabel(pet)}</p>
      </div>

      <div className="grid grid-cols-1 gap-8 md:grid-cols-3">
        <div className="space-y-6 md:col-span-1">
          <Card className="overflow-hidden">
            <CardHeader className="relative p-0">
              {canEdit && (
                <div className="absolute right-2 top-2 z-10">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="secondary" size="icon" aria-label={`Open actions for ${pet.name}`} data-pet-actions={pet.id} className="h-9 w-9 rounded-full bg-background/80 shadow-raised hover:bg-background">
                        <MoreVertical className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => setPetToEdit(pet)}>
                        <Edit className="mr-2 h-4 w-4" />
                        <span>Edit</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setConfirmDelete(true)} className="text-destructive focus:bg-destructive/10 focus:text-destructive">
                        <Trash2 className="mr-2 h-4 w-4" />
                        <span>Delete</span>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
              <PetPhoto
                name={pet.name}
                type={pet.type}
                hint={pet.dataAiHint}
                photoUrl={pet.photoUrl}
                sizes="(max-width: 768px) 100vw, 33vw"
                priority
                className="aspect-[4/3] w-full"
                frameStyle={morphStyle(petPhotoMorphName(pet.id))}
                frameTestId="pet-hero"
              />
            </CardHeader>
            <CardContent className="space-y-4 p-4">
              <div>
                <h1 tabIndex={-1} data-pets-heading className="hidden break-words font-headline text-3xl font-bold tracking-tight [overflow-wrap:anywhere] focus:outline-none md:block">{pet.name}</h1>
                <p className="hidden text-sm text-muted-foreground md:block">{petTypeLabel(pet)}</p>
                <PinnedNoteLine householdId={householdId} petId={pet.id} className="mt-2" />
              </div>
              <div className="flex flex-col gap-3">
                <PetCareSummary pet={pet} householdId={householdId} maxMedicationChips={4} showWeek onSetMealTimes={canEdit ? () => setPetToEdit(pet) : undefined} />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="font-headline text-xl">Info</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              {mealPlan ? (
                <div className="flex items-start gap-3">
                  <Utensils aria-hidden className="mt-1 h-4 w-4 flex-shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <h2 className="font-semibold">Meal times</h2>
                    <MealPlanList slots={mealPlan.slots} />
                    {canEdit && (
                      <Button type="button" variant="outline" size="sm" className="mt-1" onClick={() => setPetToEdit(pet)}>
                        Edit meal times
                      </Button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex items-start gap-3">
                  <Utensils aria-hidden className="mt-1 h-4 w-4 flex-shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <h2 className="font-semibold">Usual portion</h2>
                    <p className="text-muted-foreground">
                      {formatPortion(plan.amount, plan.unit)}
                      {plan.perDay ? `, ${plan.perDay} ${plan.perDay === 1 ? 'time' : 'times'} a day` : ''}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">No meal times are set, so meals are not tracked by time.</p>
                    {canEdit && <SetMealTimesButton petName={pet.name} onClick={() => setPetToEdit(pet)} className="mt-2 w-auto" />}
                  </div>
                </div>
              )}
              {pet.foodSchedule ? (
                <div className="flex items-start gap-3">
                  <CalendarDays aria-hidden className="mt-1 h-4 w-4 flex-shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <h2 className="font-semibold">{mealPlan ? 'Schedule notes' : 'Feeding schedule'}</h2>
                    <p className="break-words text-muted-foreground">{pet.foodSchedule}</p>
                  </div>
                </div>
              ) : null}
              <VetContact pet={pet} onEdit={canEdit ? () => setPetToEdit(pet) : undefined} />
            </CardContent>
          </Card>

          <WeightCard pet={pet} />
        </div>

        <div className="order-first scroll-mt-20 md:order-none md:col-span-2" ref={tabsRef} data-testid="pet-tabs-column">
          <Tabs value={tab} onValueChange={(value) => { if ((PET_TABS as readonly string[]).includes(value)) chooseTab(value as PetTab); }}>
            <TabsList className="grid w-full grid-cols-2 sm:grid-cols-4 md:grid-cols-2 lg:grid-cols-4">
              <TabsTrigger value="feeding"><Utensils className="mr-2" /> Feeding</TabsTrigger>
              <TabsTrigger value="medication"><Pill className="mr-2" /> Medication</TabsTrigger>
              <TabsTrigger value="care"><Sparkles className="mr-2" /> Care</TabsTrigger>
              <TabsTrigger value="notes"><NotebookPen className="mr-2" /> Notes</TabsTrigger>
            </TabsList>
            <TabsContent value="feeding">
              <FeedingLogClient petId={pet.id} petName={pet.name} plan={plan} pet={pet} />
            </TabsContent>
            <TabsContent value="medication">
              <MedicationLogClient petId={pet.id} petName={pet.name} doseCourseId={doseParam} onDoseHandled={clearDoseParam} />
            </TabsContent>
            <TabsContent value="care">
              <CareLogClient petId={pet.id} />
            </TabsContent>
            <TabsContent value="notes">
              <NotesTab petId={pet.id} petName={pet.name} />
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  );
}
