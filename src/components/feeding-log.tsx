"use client";

import * as React from 'react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { format, parse } from 'date-fns';
import { CalendarIcon, ChevronDown, Clock, Loader2, PlusCircle, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/hooks/use-auth';
import { playFeedback } from '@/lib/feedback';
import { formatPortion, isValidPortion, knownFoodType, PORTION_MAX, UNIT_LABELS, type FeedingPlan } from '@/lib/pets/care';
import { authorMayDelete, knownFromLogs } from '@/lib/pets/feed-decision';
import { feedingTimes, mayCorrectFeedTime } from '@/lib/pets/feed-plan';
import { feedTarget, mealStatus, slotNameOf } from '@/lib/pets/meal-plan';
import { undoFeed } from '@/lib/pets/feed-operation';
import { FOOD_TYPES, PORTION_UNITS, type FoodType, type PetFeedingLog, type PetProfile } from '@/lib/pets/types';
import { cn } from '@/lib/utils';
import { Skeleton } from './ui/skeleton';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { RadioGroup, RadioGroupItem } from './ui/radio-group';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { Calendar } from './ui/calendar';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import { PetLogDeleteAlert } from './pet-log-delete-alert';
import { LoggedBy } from './pets/logged-by';
import { usePendingPetWrites } from './pets/use-pending-pet-writes';
import { isPendingEntry, PendingSync } from './pets/pending-sync';
import { pendingDeletes, pendingFeedLogs, waitingWriteCopy, withoutDeleted, withPending } from '@/lib/pets/personal-writes';
import { useHistoryWindow, usePetLogs } from './pets/pet-log-api';
import { LoadMoreHistory } from './pets/load-more';
import { FeedAgainDialog, useFeedAction } from './pets/use-feed-action';
import { useNow } from './pets/use-now';
import { unavailableText } from '@/lib/pets/live-listener';
import { CorrectFeedTimeDialog, type CorrectableFeeding } from './pets/correct-feed-time-dialog';

const logSchema = z.object({
  date: z.date(),
  time: z.string().regex(/^(0?[1-9]|1[0-2]):[0-5][0-9]$/, "Use the hh:mm format, e.g. 7:30."),
  ampm: z.enum(['AM', 'PM']),
  // Accepts every planned portion (e.g. "1/3 cup" → 0.33), so the default always validates.
  cups: z.coerce
    .number<number>({ error: 'Enter an amount.' })
    .refine(isValidPortion, `Use an amount above 0 and up to ${PORTION_MAX}.`),
  foodAmountType: z.enum(PORTION_UNITS),
  foodType: z.enum(FOOD_TYPES),
  comments: z.string().max(500, 'Keep comments under 500 characters.').optional(),
});

type LogValues = z.infer<typeof logSchema>;

interface FeedingLogProps {
  petId: string;
  /** For the "Feed again?" question and toasts. */
  petName?: string;
  /** Planned portion; the form defaults to it (section 3: no more "1" when the plan says 1.5). */
  plan: FeedingPlan;
  /** The pet: with meal slots the form defaults to the target meal's portion and history names each feeding's meal. */
  pet?: PetProfile;
}

function defaults(plan: FeedingPlan, foodType: FoodType = 'Dry'): LogValues {
  const now = new Date();
  return {
    date: now,
    time: format(now, 'hh:mm'),
    ampm: format(now, 'a').toUpperCase() as 'AM' | 'PM',
    cups: plan.amount,
    foodAmountType: plan.unit,
    foodType,
    comments: '',
  };
}

/** A chosen time within a minute of now is a live feeding, not a backdated one. */
const BACKDATE_MARGIN_MS = 60_000;

/** `future`: refuse; otherwise the backdated time, or undefined for a live feeding. */
function backdateFor(chosen: Date | null): { future: true } | { future: false; backdatedAt?: Date } {
  if (!chosen) return { future: false };
  const nowMs = Date.now();
  if (chosen.getTime() > nowMs + BACKDATE_MARGIN_MS) return { future: true };
  return { future: false, backdatedAt: chosen.getTime() < nowMs - BACKDATE_MARGIN_MS ? chosen : undefined };
}

export function FeedingLogClient({ petId, petName = 'This pet', plan: legacyPlan, pet }: FeedingLogProps) {
  const { currentUser, permissions, household } = useAuth();
  const { toast, toastError } = useToast();
  const now = useNow();
  const canAdd = Boolean(permissions['pets.addLogs']);
  const canDelete = Boolean(permissions['pets.deleteLogs']);
  const householdId = currentUser?.householdId ?? null;
  // A paginated window (PE-21h): today's feedings are always in the first page, so the meal status and the
  // last-fed check never depend on how much history is shown.
  const history = useHistoryWindow(petId);
  const { logs: loaded, loading, error, failure, hasMore, loadingMore } = usePetLogs<PetFeedingLog>(householdId, petId, 'feeding-logs', history.max);
  // Feeds this device is still sending or holding offline show at once, marked pending (EH-23).
  const pendingWrites = usePendingPetWrites(householdId);
  const logs = React.useMemo(
    // A removal waiting on this device hides its feed meanwhile.
    () => withoutDeleted(
      withPending(loaded as (PetFeedingLog & { id: string })[], pendingFeedLogs(pendingWrites, petId) as unknown as (PetFeedingLog & { id: string })[]),
      pendingDeletes(pendingWrites, petId, 'feeding-logs'),
    ),
    [loaded, pendingWrites, petId],
  );
  const [useCurrentTime, setUseCurrentTime] = useState(true);
  const [logToDelete, setLogToDelete] = useState<string | null>(null);
  const [logToCorrect, setLogToCorrect] = useState<CorrectableFeeding | null>(null);
  // The history control that opened a dialog gets focus back when it closes (PE-20e).
  const [returnTo, setReturnTo] = useState<HTMLElement | null>(null);
  const focusBack = (event: Event) => {
    if (!returnTo?.isConnected) return;
    event.preventDefault();
    returnTo.focus();
  };
  const [formOpen, setFormOpen] = useState(false);
  const lastFoodType = knownFoodType(logs[0]?.foodType);
  // With meal slots the form defaults to the portion of the meal a feed now is for (PE-22d).
  const target = pet && !loading && !error ? feedTarget(mealStatus(pet, logs, now, household?.timeZone)) : null;
  const plan: FeedingPlan = target ? { ...legacyPlan, amount: target.amount, unit: target.unit } : legacyPlan;
  // Every feeding, live or backdated, goes through the shared feed operation.
  const feeding = useFeedAction(petId, petName, {
    onFed: () => {
      playFeedback('complete');
      setFormOpen(false);
    },
    describe: () => {
      const values = form.getValues();
      return { title: 'Feeding logged', description: `${formatPortion(values.cups, values.foodAmountType)} of ${values.foodType.toLowerCase()} food.` };
    },
  });

  const form = useForm<LogValues>({
    resolver: zodResolver(logSchema),
    defaultValues: defaults(plan, lastFoodType),
  });

  const openForm = () => {
    form.reset(defaults(plan, lastFoodType));
    setUseCurrentTime(true);
    setFormOpen(true);
  };

  const onSubmit = async (values: LogValues) => {
    if (!householdId || !currentUser) return;
    const chosen = useCurrentTime
      ? null
      : parse(`${format(values.date, 'yyyy-MM-dd')} ${values.time} ${values.ampm}`, 'yyyy-MM-dd hh:mm a', new Date());
    const when = backdateFor(chosen);
    if (when.future) {
      form.setError('time', { message: 'Pick a time that has already passed.' });
      return;
    }
    // A chosen past time is a backdated entry (its own date, no "Feed again?");
    // otherwise the feeding is live (server time) and runs the last-fed check.
    const { backdatedAt } = when;
    await feeding.run({
      portion: { amount: values.cups, unit: values.foodAmountType },
      food: values.foodType,
      comments: values.comments ?? '',
      backdatedAt,
      known: loading || error ? null : knownFromLogs(logs, now, household?.timeZone),
    });
  };

  const deleteLog = async (logId: string) => {
    if (!householdId) return;
    try {
      // On the server: the feeding state follows (the previous feed again when this was the latest).
      if (!currentUser) return;
      const removed = await undoFeed({ householdId, uid: currentUser.uid, petId, logId, petName });
      toast(removed.status === 'queued'
        ? waitingWriteCopy(removed.durable, { title: 'Removal saved on this device', description: 'The feeding is removed when this device is back online.' }, 'The removal is waiting to send.')
        : { title: 'Log removed' });
    } catch (deleteError) {
      toastError(deleteError, "Couldn't remove the log");
    }
  };

  return (
    <>
    <FeedAgainDialog action={feeding} petName={petName} />
    <CorrectFeedTimeDialog
      petId={petId}
      petName={petName}
      log={logToCorrect}
      onOpenChange={(open) => !open && setLogToCorrect(null)}
      onCloseAutoFocus={focusBack}
    />
    <PetLogDeleteAlert
      open={!!logToDelete}
      logType="feeding"
      onCancel={() => setLogToDelete(null)}
      onConfirm={() => {
        if (!logToDelete) return;
        void deleteLog(logToDelete);
        setLogToDelete(null);
      }}
    />
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div className="space-y-1.5">
          <CardTitle className="font-headline">Feeding Log</CardTitle>
          <CardDescription>Who fed, when, and how much.</CardDescription>
        </div>
        {canAdd && !formOpen && (
          <Button type="button" variant="outline" size="sm" onClick={openForm}>
            <PlusCircle className="mr-2 h-4 w-4" /> Log with details
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-6">
        {canAdd && formOpen && (
          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4 rounded-lg border p-4" aria-label="Log a feeding with details">
              <div className="flex items-center space-x-2">
                <Checkbox id="useCurrentTime" checked={useCurrentTime} onCheckedChange={(checked) => setUseCurrentTime(!!checked)} />
                <label htmlFor="useCurrentTime" className="flex min-h-[var(--target-min)] cursor-pointer items-center text-sm font-medium leading-none">Use current time</label>
              </div>

              {!useCurrentTime && (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <FormField
                    control={form.control}
                    name="date"
                    render={({ field }) => (
                      <FormItem className="flex flex-col">
                        <FormLabel>Date</FormLabel>
                        <Popover>
                          <PopoverTrigger asChild>
                            <FormControl>
                              <Button variant="outline" className={cn('w-full pl-3 text-left font-normal', !field.value && 'text-muted-foreground')}>
                                {field.value ? format(field.value, 'PPP') : <span>Pick a date</span>}
                                <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                              </Button>
                            </FormControl>
                          </PopoverTrigger>
                          <PopoverContent className="w-auto p-0" align="start">
                            <Calendar
                              mode="single"
                              selected={field.value}
                              onSelect={field.onChange}
                              disabled={(date) => date > new Date() || date < new Date('1900-01-01')}
                              initialFocus
                            />
                          </PopoverContent>
                        </Popover>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  {/* The time and AM/PM share a row only when both fit: on a phone the bordered 48 px options wrap to their own row (PE-14e). */}
                  <div className="flex flex-wrap items-end gap-2" data-testid="feeding-time-row">
                    <div className="min-w-[8rem] flex-1">
                      <FormField
                        control={form.control}
                        name="time"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Time</FormLabel>
                            <FormControl>
                              <Input placeholder="hh:mm" {...field} />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                    <FormField
                      control={form.control}
                      name="ampm"
                      render={({ field }) => (
                        <FormItem className="shrink-0">
                          <FormControl>
                            <RadioGroup onValueChange={field.onChange} value={field.value} className="flex items-center gap-2" aria-label="AM or PM">
                              {/* PE-14e: each option's label is its 48 px (44 px) target; the radio adds no overlapping slop. */}
                              <FormItem className="flex items-center space-y-0 rounded-md border border-input pl-3">
                                <FormControl><RadioGroupItem value="AM" className="hit-slop-off" /></FormControl>
                                <FormLabel className="flex min-h-[var(--target-min)] cursor-pointer items-center px-3 text-sm font-normal">AM</FormLabel>
                              </FormItem>
                              <FormItem className="flex items-center space-y-0 rounded-md border border-input pl-3">
                                <FormControl><RadioGroupItem value="PM" className="hit-slop-off" /></FormControl>
                                <FormLabel className="flex min-h-[var(--target-min)] cursor-pointer items-center px-3 text-sm font-normal">PM</FormLabel>
                              </FormItem>
                            </RadioGroup>
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <FormField
                  control={form.control}
                  name="cups"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Amount</FormLabel>
                      <FormControl>
                        <Input type="number" inputMode="decimal" min={0.01} max={PORTION_MAX} step="any" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="foodAmountType"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Unit</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value}>
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder="Select a unit" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          {PORTION_UNITS.map((unit) => <SelectItem key={unit} value={unit}>{UNIT_LABELS[unit]}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <FormField
                control={form.control}
                name="foodType"
                render={({ field }) => (
                  <FormItem className="space-y-3">
                    <FormLabel>Food Type</FormLabel>
                    <FormControl>
                      <RadioGroup onValueChange={field.onChange} value={field.value} className="flex flex-wrap items-center gap-2">
                        {FOOD_TYPES.map((type) => (
                          <FormItem key={type} className="flex items-center space-y-0 rounded-md border border-input pl-3">
                            <FormControl><RadioGroupItem value={type} className="hit-slop-off" /></FormControl>
                            <FormLabel className="flex min-h-[var(--target-min)] cursor-pointer items-center px-3 font-normal">{type}</FormLabel>
                          </FormItem>
                        ))}
                      </RadioGroup>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="comments"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Comments (Optional)</FormLabel>
                    <FormControl>
                      <Textarea placeholder="e.g. Mixed with a little water." rows={2} {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="sm" disabled={form.formState.isSubmitting || feeding.saving}>
                  {feeding.saving ? <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" /> : <PlusCircle className="mr-2 h-4 w-4" />} Save feeding
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setFormOpen(false)}>
                  <ChevronDown className="mr-2 h-4 w-4 rotate-180" /> Cancel
                </Button>
              </div>
            </form>
          </Form>
        )}

        <section className="space-y-3" aria-labelledby={`feeding-history-${petId}`}>
          <h3 id={`feeding-history-${petId}`} className="font-semibold">History</h3>
          {loading && (
            <div className="space-y-2">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          )}
          {!loading && error ? (
            <p className="py-4 text-center text-sm text-muted-foreground">{unavailableText('Feeding history', failure ?? 'retrying')}</p>
          ) : null}
          {!loading && !error && logs.length === 0 && (
            <p className="py-4 text-center text-sm text-muted-foreground">No feedings logged yet.</p>
          )}
          {!loading && logs.map((log) => {
            // When the pet ate (effective, correctable) and when it was saved (recorded, immutable), PE-5e.
            const times = feedingTimes(log);
            const when = times.effective ? format(times.effective, 'PPP p') : 'Unknown time';
            const recordedSameDay = times.effective && times.recorded && format(times.effective, 'yyyy-MM-dd') === format(times.recorded, 'yyyy-MM-dd');
            const recorded = times.recorded ? format(times.recorded, recordedSameDay ? 'p' : 'PPP p') : null;
            // A pending entry is not on the server yet: nothing to correct or delete (its Undo is the toast's).
            const pending = isPendingEntry(log);
            const canCorrect = !pending && mayCorrectFeedTime(log, currentUser?.uid, canDelete, now);
            // The meal this feeding recorded, named by the plan of its own day (PE-22g).
            // An earlier feeding whose meal was already fed is an extra of its day, never a meal.
            const mealName = log.extra ? 'Extra feeding' : pet ? slotNameOf(pet, log, now, household?.timeZone) : null;
            return (
              <div key={log.id} className="flex items-start justify-between gap-3 rounded-md bg-secondary/50 p-3 text-sm">
                <div className="min-w-0 space-y-0.5">
                  <p className="font-semibold text-foreground">
                    {mealName ? `${mealName} · ` : ''}
                    {formatPortion(Number(log.cups) || 0, log.foodAmountType)} of {String(log.foodType || 'dry').toLowerCase()} food
                  </p>
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                    <span>{when}</span>
                    <LoggedBy entry={log} />
                    {isPendingEntry(log) && <PendingSync />}
                  </p>
                  {(times.showRecorded || times.corrected) && (
                    <p className="text-xs text-muted-foreground" data-testid={`feeding-times-${log.id}`}>
                      {times.corrected
                        ? `Time changed${times.corrected.byName ? ` by ${times.corrected.byName}` : ''}${times.corrected.from ? ` (was ${format(times.corrected.from, 'PPP p')})` : ''}. `
                        : log.repeat === 'offline'
                          ? 'Saved offline with this device’s clock. '
                          : log.backdated
                            ? 'Logged for an earlier time. '
                            : ''}
                      {recorded && `Recorded ${recorded}.`}
                    </p>
                  )}
                  {log.comments && <p className="mt-1 text-muted-foreground">{log.comments}</p>}
                </div>
                <div className="flex flex-shrink-0 items-center gap-1">
                  {/* pets.deleteLogs, or the author within 10 minutes of logging (PE-5e, same window as delete). */}
                  {canCorrect && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Change the time of the feeding from ${when}`}
                      className="h-8 w-8"
                      onClick={(event) => {
                        setReturnTo(event.currentTarget);
                        setLogToCorrect({ id: log.id, date: times.effective, loggedByUid: log.loggedByUid, loggedAt: log.loggedAt });
                      }}
                    >
                      <Clock className="h-4 w-4" />
                    </Button>
                  )}
                  {/* pets.deleteLogs, or the author within 10 minutes of logging (PE-2). */}
                  {!pending && (canDelete || authorMayDelete(log, currentUser?.uid, now)) && (
                    <Button variant="ghost" size="icon" aria-label={`Delete feeding log from ${when}`} className="h-8 w-8" onClick={() => setLogToDelete(log.id)}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
          {!loading && !error && <LoadMoreHistory hasMore={hasMore} loadingMore={loadingMore} onLoadMore={history.loadMore} what="feedings" />}
        </section>
      </CardContent>
    </Card>
    </>
  );
}
