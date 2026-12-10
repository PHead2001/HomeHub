'use client';

/**
 * The preview and Confirm of an everyday sentence (QA3-4, `src/lib/dashboard/everyday.ts`).
 * Confirm runs the same server operation, with the same permission and the same questions,
 * as the button on that record's own screen; nothing is written before it:
 * - a care entry: Pets' `addCareEntry` (`pets.care.add`), one per pet, with Undo;
 * - a dose: Pets' `giveDose` (`pets.dose.give`) for the course's due occurrence (Give dose's
 *   own default, `doseChoices`), asking "Already given?" when the server does, with Undo;
 * - a service: Maintenance's Log service and mark done (`completeMaintenanceSchedule`) for the
 *   cycle the palette read (a changed schedule is refused, never completed twice), with Undo;
 * - a pantry use: the Pantry's Used one or Out of this (`pantry.useOne` / `pantry.outOf`
 *   through the personal offline queue), with Undo;
 * - a message: Message the house (`useHouseMessageSend`), owners and admins only.
 */
import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToastAction } from '@/components/ui/toast';
import { useToast } from '@/hooks/use-toast';
import { playFeedback } from '@/lib/feedback';
import { friendlyError } from '@/lib/friendly-error';
import { notifyDataChanged } from '@/lib/data-changed';
import { courseKey, describeEveryday, eachPet, type EverydayIntent } from '@/lib/dashboard/everyday';
import { addCareEntry, undoCarePress, type CareEntryResult } from '@/lib/pets/care-operation';
import { giveDose, MedicationActionError, undoDosePress } from '@/lib/pets/medication-operation';
import { doseChoices, doseConfirmOf, doseRepeatReason, newDoseOpId, occurrenceId, occurrenceLabel, type CourseView, type DoseConfirm } from '@/lib/pets/medication-course';
import { PetsWriteRefused, waitingWriteCopy } from '@/lib/pets/personal-writes';
import { completeIntentOf, needsMileageReading } from '@/lib/devices/tablet-maintenance';
import type { ScheduleCompletionTarget } from '@/lib/maintenance/schedules';
import { completeMaintenanceSchedule, undoMaintenanceCompletion } from '@/app/maintenance/actions';
import { alreadyDoneMessage, callMaintenanceAction, CHANGED_MESSAGE, keptMessage, NO_ANSWER_MESSAGE, newOpId, OFFLINE_MESSAGE } from '@/components/maintenance/maintenance-action-client';
import { completionUndoNotice } from '@/lib/maintenance/undo-notice';
import { undoOfferMs } from '@/lib/maintenance/action-call';
import { householdToday } from '@/lib/household-zone';
import { chooseUsedUpBatch, type PantryProduct } from '@/lib/shopping/pantry-batches';
import { outOfBatches, PANTRY_BATCHES_PER_OP, takeOneFromBatch, undoCountChange, type CountCapability } from '@/lib/shopping/personal-pantry-ops';
import type { CountChange } from '@/lib/shopping/pantry-pending-ops';
import { scannerRefusalCopy, scannerUndoCopy } from '@/lib/scanner/copy';
import { useHouseMessageSend } from '@/components/household/use-house-message';
import { QUICK_MESSAGE_HOURS, QUICK_MESSAGE_PUSH } from '@/lib/house-announcements';
import { PANTRY_HREF } from '@/lib/dashboard/links';

/** How long an Undo is offered for a care entry, a dose or a pantry change (as the module screens' toasts). */
const UNDO_MS = 10_000;

const DOSE_REFUSALS: Record<MedicationActionError['reason'], string> = {
  offline: 'Connect to the internet to record this dose.',
  missing: 'This course was removed meanwhile.',
  finished: 'This course was finished meanwhile.',
  'not-active': 'This course was finished meanwhile.',
  changed: 'This course changed meanwhile. Open the pet to record the dose.',
  occurrence: 'The schedule changed meanwhile. Open the pet to pick the dose.',
  future: 'That dose is not due yet.',
  'too-old': 'That dose is more than 7 days old. Open the pet to record it.',
  conflict: 'Someone else recorded this dose already.',
  exists: 'This dose was already recorded.',
};

const SERVICE_REFUSALS: Partial<Record<string, string>> = {
  mileage_required: 'This service needs the odometer reading. Say it ("… at 48,200") or log it in Maintenance.',
};

export type EverydayUser = { uid: string; name: string };

export function EverydayPreview({
  intent, householdId, user, timeZone, courseViews, messageBlocker, onBack, onDone,
}: {
  intent: EverydayIntent<ScheduleCompletionTarget>;
  householdId: string;
  user: EverydayUser;
  timeZone: string | null;
  /** The full courses the palette read, by id (Give dose's due occurrence comes from them). */
  courseViews: ReadonlyMap<string, CourseView>;
  /** Why this member may not message the house (owners and admins only), or null. */
  messageBlocker: string | null;
  onBack: () => void;
  /** After a save: the palette closes. */
  onDone: () => void;
}) {
  const { toast } = useToast();
  const { send } = useHouseMessageSend(householdId);
  const [choice, setChoice] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ prompt: string; confirm: DoseConfirm } | null>(null);
  // One operation id per press and choice: a retry after no answer reuses it, so nothing is saved twice.
  const ops = useRef(new Map<string, string>());
  const opFor = (key: string, make: () => string = () => crypto.randomUUID()) => {
    const existing = ops.current.get(key);
    if (existing) return existing;
    const made = make();
    ops.current.set(key, made);
    return made;
  };
  const confirmRef = useRef<HTMLButtonElement>(null);
  const summaryId = useId();
  const choiceId = useId();
  useEffect(() => {
    confirmRef.current?.focus();
  }, []);

  const description = describeEveryday(intent);
  const now = new Date();
  const choices: string[] = intent.kind === 'dose' ? intent.courses.map((course) => `${course.name} (${course.dosage})`)
    : intent.kind === 'service' ? intent.schedules.map((schedule) => `${schedule.name} · ${schedule.ownerName}`)
      : intent.kind === 'pantry' ? intent.products.map((product) => `${product.name} · ${product.location} · ${product.totalPackages} left`)
        : [];

  // What Confirm will do, and why it cannot.
  let detail: string | null = null;
  let blocker: string | null = null;
  let link: { href: string; label: string } | null = null;
  if (intent.kind === 'dose') {
    const listed = intent.courses[choice];
    const course = listed ? courseViews.get(courseKey(listed.petId, listed.id)) : undefined;
    const prefill = course ? doseChoices(course, now, timeZone).prefill : null;
    if (!course || !prefill) {
      blocker = `No dose of this course is waiting to be recorded. Open ${intent.pet.name} to record one.`;
      link = { href: `/pets/${encodeURIComponent(intent.pet.id)}`, label: `Open ${intent.pet.name}` };
    } else {
      detail = `Records the ${occurrenceLabel(prefill, now, timeZone)} dose, given now.`;
    }
  } else if (intent.kind === 'service') {
    const schedule = intent.schedules[choice];
    if (schedule && needsMileageReading(schedule.target) && intent.mileage === null) {
      blocker = SERVICE_REFUSALS.mileage_required ?? null;
    } else if (schedule && !completeIntentOf(schedule.target, householdToday(timeZone), { mileage: intent.mileage ?? undefined })) {
      blocker = 'This schedule has no interval, so its next due date can\'t be worked out. Log it in Maintenance.';
    }
    if (blocker) link = { href: '/maintenance', label: 'Open Maintenance' };
    else if (schedule) detail = `Logs it as done today${intent.mileage !== null ? ` at ${intent.mileage.toLocaleString('en-US')} mi` : ''} and moves the reminder to its next due date.`;
  } else if (intent.kind === 'pantry') {
    const product = intent.products[choice];
    const stocked = product ? product.batches.filter((batch) => batch.packages > 0) : [];
    if (!product || stocked.length === 0) blocker = 'There is none of it left in the pantry.';
    else if (product.batches.some((batch) => batch.legacy || batch.needsRepair || batch.pendingRow)) blocker = 'Change this one on the Pantry page.';
    else if (intent.all && stocked.length > PANTRY_BATCHES_PER_OP) blocker = 'There are too many batches to empty at once. Use the Pantry page.';
    if (blocker) link = { href: PANTRY_HREF, label: 'Open the Pantry' };
    else if (product) detail = intent.all ? `Marks all ${product.totalPackages} as used up.` : `${Math.max(0, product.totalPackages - 1)} left after this.`;
  } else if (intent.kind === 'message') {
    blocker = messageBlocker;
    detail = `Wall tablets show it for ${QUICK_MESSAGE_HOURS} hours; phones get a notification (held during quiet hours).`;
  } else if (intent.kind === 'care') {
    detail = intent.pets.length > 1 ? `One entry for each pet, logged by you now.` : 'Logged by you now.';
  }

  const fail = (message: string) => {
    setError(message);
    setSaving(false);
  };

  const confirm = async () => {
    if (saving || blocker) return;
    setSaving(true);
    setError(null);
    try {
      if (intent.kind === 'care') await saveCare(intent);
      else if (intent.kind === 'dose') await saveDose(intent);
      else if (intent.kind === 'service') await saveService(intent);
      else if (intent.kind === 'pantry') await savePantry(intent);
      else await saveMessage(intent.message);
    } catch (caught) {
      fail(caught instanceof MedicationActionError ? DOSE_REFUSALS[caught.reason] : caught instanceof PetsWriteRefused ? caught.message : friendlyError(caught));
    }
  };

  const saveCare = async (current: Extract<typeof intent, { kind: 'care' }>) => {
    // One write per pet; a refused pet never hides the entries already saved (QA3-4 review).
    const { done: written, failed } = await eachPet(current.pets, async (pet) => {
      const opId = opFor(`care-${pet.id}`);
      const result = await addCareEntry({ householdId, user, petId: pet.id, activity: current.activity, notes: current.notes || undefined, opId });
      notifyDataChanged({ module: 'pets', householdId, petId: pet.id });
      return { opId, result };
    });
    const done: Array<{ petName: string; petId: string; opId: string; result: CareEntryResult }> = written.map(({ pet, result }) => ({ petName: pet.name, petId: pet.id, ...result }));
    if (done.length === 0) throw failed[0]?.error ?? new Error('Nothing was saved.');
    // Said in the same toast as the Undo (one toast shows at a time).
    const missed = failed.length > 0
      ? ` Not logged for ${failed.map((entry) => entry.pet.name).join(' and ')}: ${failed[0].error instanceof PetsWriteRefused ? failed[0].error.message : friendlyError(failed[0].error)}`
      : '';
    playFeedback('complete');
    const names = done.map((entry) => entry.petName).join(' and ');
    const queued = done.find((entry) => entry.result.status === 'queued');
    const copy = queued
      ? waitingWriteCopy(queued.result.durable, { title: 'Saved on this device', description: `${current.activity} for ${names} is sent when you're back online.` }, `${current.activity} for ${names} is waiting to send.`)
      : { title: `${current.activity} logged`, description: `For ${names}.` };
    const { dismiss } = toast({
      duration: UNDO_MS,
      ...copy,
      ...(missed ? { description: `${copy.description ?? ''}${missed}`.trim() } : {}),
      action: (
        <ToastAction altText={`Undo ${current.activity} for ${names}`} onClick={async () => {
          dismiss();
          try {
            for (const entry of done) {
              await undoCarePress({ householdId, uid: user.uid, opId: entry.opId });
              notifyDataChanged({ module: 'pets', householdId, petId: entry.petId });
            }
          } catch (caught) {
            toast({ variant: 'destructive', title: "Couldn't undo it", description: friendlyError(caught) });
          }
        }}>Undo</ToastAction>
      ),
    });
    onDone();
  };

  const saveDose = async (current: Extract<typeof intent, { kind: 'dose' }>) => {
    const picked = current.courses[choice];
    const course = picked ? courseViews.get(courseKey(picked.petId, picked.id)) : undefined;
    const at = new Date();
    const prefill = course ? doseChoices(course, at, timeZone).prefill : null;
    if (!course || !prefill) return fail('No dose of this course is waiting to be recorded.');
    const opId = opFor(`dose-${course.id}-${occurrenceId(prefill)}`, newDoseOpId);
    const result = await giveDose({
      householdId, petId: current.pet.id, courseId: course.id, opId, occurrenceKey: occurrenceId(prefill), givenAt: null, notes: '',
      confirm: asked?.confirm ?? null, user, timeZone, occurrenceAt: prefill.at, medication: course.name, dosage: course.dosage, petName: current.pet.name,
      onLateError: (caught) => toast({ variant: 'destructive', title: 'Could not sync', description: friendlyError(caught) }),
    });
    if (result.status === 'needsConfirm') {
      // "Already given?": Confirm then reads "Record again" (as Give dose asks).
      setAsked({ prompt: `${result.staleConfirm ? 'Someone recorded a dose since you were asked. ' : ''}${doseRepeatReason(result.check, new Date(), timeZone, user.uid)}`, confirm: doseConfirmOf(result.check) });
      setSaving(false);
      return;
    }
    notifyDataChanged({ module: 'pets', householdId, petId: current.pet.id });
    playFeedback('complete');
    const { dismiss } = toast({
      duration: UNDO_MS,
      ...(result.status === 'queued'
        ? waitingWriteCopy(result.durable, { title: 'Saved on this device', description: `Couldn't check whether someone else gave ${course.name}.` }, `${current.pet.name}'s dose is waiting to send.`)
        : { title: `${course.name} recorded`, description: `${course.dosage} for ${current.pet.name}.` }),
      action: (
        <ToastAction altText={`Undo ${course.name} for ${current.pet.name}`} onClick={async () => {
          dismiss();
          try {
            await undoDosePress({ householdId, uid: user.uid, opId });
            notifyDataChanged({ module: 'pets', householdId, petId: current.pet.id });
          } catch (caught) {
            toast({ variant: 'destructive', title: "Couldn't undo the dose", description: friendlyError(caught) });
          }
        }}>Undo</ToastAction>
      ),
    });
    onDone();
  };

  const saveService = async (current: Extract<typeof intent, { kind: 'service' }>) => {
    const schedule = current.schedules[choice];
    const payload = schedule ? completeIntentOf(schedule.target, householdToday(timeZone), { mileage: current.mileage ?? undefined }) : null;
    if (!schedule || !payload) return fail('This schedule can\'t be marked done from here. Log it in Maintenance.');
    const opId = opFor(`service-${schedule.key}`, newOpId);
    const outcome = await callMaintenanceAction(householdId, (context) => completeMaintenanceSchedule({ ...context, completion: { opId, ...payload } as Parameters<typeof completeMaintenanceSchedule>[0]['completion'] }));
    if (outcome.kind === 'offline') return fail(OFFLINE_MESSAGE);
    if (outcome.kind === 'no_answer') return fail(`${NO_ANSWER_MESSAGE} Confirm sends it again; it is never saved twice.`);
    if (outcome.kind === 'failed') return fail(outcome.message);
    const result = outcome.data;
    if (result.status === 'already_done') {
      toast({ title: alreadyDoneMessage(result) });
      onDone();
      return;
    }
    if (result.status === 'changed' || result.status === 'gone') return fail(CHANGED_MESSAGE);
    if (result.status === 'refused') return fail(SERVICE_REFUSALS[result.reason] ?? 'Maintenance refused this. Log it in Maintenance.');
    notifyDataChanged({ module: 'maintenance', householdId });
    playFeedback('complete');
    const offer = undoOfferMs(result.undoMs);
    const next = result.next.nextDueDate ? ` Next due ${result.next.nextDueDate}.` : '';
    const { dismiss } = toast({
      title: `${schedule.name} logged`,
      description: `For ${schedule.ownerName}.${next}`,
      ...(offer !== null ? {
        duration: offer,
        action: (
          <ToastAction altText={`Undo ${schedule.name}`} onClick={async () => {
            dismiss();
            const undone = await callMaintenanceAction(householdId, (context) => undoMaintenanceCompletion({ ...context, opId: result.opId }));
            if (undone.kind !== 'ok') {
              toast({ variant: 'destructive', title: "Couldn't undo it", description: undone.kind === 'failed' ? undone.message : undone.kind === 'offline' ? OFFLINE_MESSAGE : NO_ANSWER_MESSAGE });
              return;
            }
            // A refusal is a normal answer (expired, superseded, has_attachments): say the service stays logged.
            notifyDataChanged({ module: 'maintenance', householdId });
            const notice = completionUndoNotice(undone.data, schedule.name, undone.data.status === 'undone' ? keptMessage(undone.data.kept, 'marked it done') : '');
            if (notice) toast({ title: notice.title, description: notice.description });
          }}>Undo</ToastAction>
        ),
      } : {}),
    });
    onDone();
  };

  const savePantry = async (current: Extract<typeof intent, { kind: 'pantry' }>) => {
    const product: PantryProduct | undefined = current.products[choice];
    if (!product) return fail('There is none of it left in the pantry.');
    const session = { uid: user.uid, householdId };
    const kind: CountCapability = current.all ? 'pantry.outOf' : 'pantry.useOne';
    let changes: CountChange[];
    if (current.all) {
      changes = product.batches.filter((batch) => batch.packages > 0).map((batch) => ({ itemId: batch.id, delta: -batch.packages, base: batch.packages }));
    } else {
      const batch = chooseUsedUpBatch(product.batches);
      if (!batch) return fail('There is none of it left in the pantry.');
      changes = [{ itemId: batch.id, delta: -1, base: batch.packages }];
    }
    const opId = opFor(`pantry-${kind}-${product.key}`);
    const answer = kind === 'pantry.outOf'
      ? await outOfBatches(session, { name: product.name, changes }, opId)
      : await takeOneFromBatch(session, { name: product.name, change: changes[0] }, opId);
    if (answer.state === 'refused') return fail(scannerRefusalCopy(answer.code));
    if (answer.state === 'saved' && answer.data.status !== 'used' && answer.data.status !== 'emptied') return fail(CHANGED_MESSAGE);
    notifyDataChanged({ module: 'shopping', householdId });
    playFeedback('complete');
    const title = current.all ? `Out of ${product.name}` : `Used one ${product.name}`;
    const { dismiss } = toast({
      duration: UNDO_MS,
      ...(answer.state === 'queued'
        ? { title: 'Saved on this device', description: `${title}: sent when you're back online.` }
        : { title, description: current.all ? 'Marked as used up.' : `${Math.max(0, product.totalPackages - 1)} left.` }),
      action: (
        <ToastAction altText={`Undo: ${title}`} onClick={async () => {
          dismiss();
          const back = changes.map((change) => ({ itemId: change.itemId, delta: -change.delta, base: change.base + change.delta }));
          const undone = await undoCountChange(session, kind, opId, { name: product.name, changes: back }).catch(() => null);
          const copy = undone ? scannerUndoCopy(undone) : { title: 'Not undone', description: scannerRefusalCopy('failed') };
          if (copy) toast(copy);
          notifyDataChanged({ module: 'shopping', householdId });
        }}>Undo</ToastAction>
      ),
    });
    onDone();
  };

  const saveMessage = async (message: string) => {
    const result = await send({ message, hours: QUICK_MESSAGE_HOURS, push: QUICK_MESSAGE_PUSH });
    if (!result.ok) return fail(result.message);
    toast(result.duplicate
      ? { title: 'Already sent', description: 'That message went to the house a moment ago, so it was not sent again.' }
      : { title: 'Message sent to the house', description: message });
    onDone();
  };

  return (
    <div className="p-4" data-testid="everyday-preview" data-kind={intent.kind}>
      <p className="text-xs font-medium text-muted-foreground">Check before saving</p>
      <div id={summaryId} className="mt-2 rounded-lg border bg-muted/40 p-3">
        <p className="font-medium">{choices.length > 1 ? description.title.replace(/^(.*?):.*$/, '$1') : description.title}</p>
        <p className="text-sm text-muted-foreground">{choices.length > 1 ? 'Which one?' : description.detail}</p>
      </div>
      {choices.length > 1 && (
        <fieldset className="mt-2" aria-labelledby={choiceId} data-testid="everyday-choices">
          <legend id={choiceId} className="sr-only">Which one</legend>
          <div className="space-y-1">
            {choices.map((label, at) => (
              <label key={label} className="flex min-h-10 cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-sm coarse:min-h-12">
                <input type="radio" name={choiceId} checked={choice === at} onChange={() => { setChoice(at); setAsked(null); setError(null); }} disabled={saving} />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {detail && !blocker && <p className="mt-2 text-sm text-muted-foreground" data-testid="everyday-detail">{detail}</p>}
      {blocker && (
        <p className="mt-2 text-sm text-foreground" data-testid="everyday-blocker">
          {blocker}
          {link && <> <Link href={link.href} onClick={onDone} className="underline">{link.label}</Link></>}
        </p>
      )}
      {asked && <p role="alert" className="mt-3 text-sm text-foreground" data-testid="everyday-asked">{asked.prompt}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-destructive" data-testid="everyday-error">{error}</p>}
      <div className="mt-4 flex justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack} disabled={saving}>
          <ArrowLeft aria-hidden className="mr-2 h-4 w-4" />
          Back
        </Button>
        <Button ref={confirmRef} type="button" onClick={() => void confirm()} disabled={saving || blocker !== null} aria-describedby={summaryId} data-testid="everyday-confirm">
          {saving && <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" />}
          {asked ? 'Record again' : intent.kind === 'message' ? 'Send' : 'Confirm'}
        </Button>
      </div>
    </div>
  );
}
