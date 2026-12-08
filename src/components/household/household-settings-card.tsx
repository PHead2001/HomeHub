'use client';

import { useId, useMemo, useState, type FormEvent } from 'react';
import { doc, updateDoc } from 'firebase/firestore';
import { Loader2, Settings } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { FieldError, fieldErrorProps } from '@/components/field-error';
import { useToast } from '@/hooks/use-toast';
import { auth, db } from '@/lib/firebase';
import { timeZoneLabel, timeZoneOptions } from '@/lib/time-zones';
import { WEEK_START_OPTIONS, readWeekStartsOn, type WeekStartsOn } from '@/lib/chores/week-start';
import { renameHouseholdAction, updateHouseholdTimeZoneAction } from '@/app/household/actions';
import { HOUSEHOLD_NAME_MAX, householdNameError } from './household-model';

/** The zone households without one use (server upkeep's default, D-6). */
const DEFAULT_ZONE = 'America/Chicago';

const dayName = (value: WeekStartsOn) => (value === 0 ? 'Sunday' : 'Monday');

/**
 * Household > Overview "Settings" (HO3-5): the household name, time zone and week start
 * in one section with one Save. Each field keeps its own authority, as before:
 * - Name (HO-19's rename): people who manage members (`canRenameHousehold`), through
 *   `renameHouseholdAction` (validated and logged on the server).
 * - Time zone (HO-19, D-6): owners and admins, through `updateHouseholdTimeZoneAction`
 *   (validated and logged); reminders, "today" and repeating chores follow it.
 * - Week starts on (CA-16): owners and admins, a write of `weekStartsOn` to the household
 *   document (the household update rule allows it only for them).
 * Save sends only what changed, one write each, and says which part failed if one does
 * (the others stay saved; the failed one keeps its draft). A field the person can't change
 * is shown read-only; with nothing to change there is no Save.
 */
export function HouseholdSettingsCard({
  householdId,
  name,
  timeZone,
  weekStartsOn,
  canRename,
  canEditSettings,
  children,
}: {
  householdId: string;
  name: string;
  timeZone: string | null | undefined;
  weekStartsOn: unknown;
  canRename: boolean;
  /** Owners and admins (role, as in the rules): time zone and week start. */
  canEditSettings: boolean;
  /** Shown at the end of the card (the household ID behind "Support details"). */
  children?: React.ReactNode;
}) {
  const id = useId();
  const { toast } = useToast();
  const storedZone = timeZone || DEFAULT_ZONE;
  const storedWeek = readWeekStartsOn(weekStartsOn);
  // Each draft follows the live value until someone edits it.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [zoneDraft, setZoneDraft] = useState<string | null>(null);
  const [weekDraft, setWeekDraft] = useState<WeekStartsOn | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const shownName = nameDraft ?? name;
  const shownZone = zoneDraft ?? storedZone;
  const shownWeek = weekDraft ?? storedWeek;
  const zones = useMemo(() => timeZoneOptions(storedZone).map((zone) => ({ zone, label: timeZoneLabel(zone) })), [storedZone]);
  const deviceZone = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : '';

  const nameChanged = canRename && nameDraft !== null && nameDraft.trim() !== name;
  const zoneChanged = canEditSettings && zoneDraft !== null && zoneDraft !== storedZone;
  const weekChanged = canEditSettings && weekDraft !== null && weekDraft !== storedWeek;
  const nameError = canRename && nameDraft !== null ? householdNameError(nameDraft) : null;
  const showNameError = submitted ? nameError : null;
  const changed = nameChanged || zoneChanged || weekChanged;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    setFailure(null);
    if (saving || nameError || !changed) return;
    const user = auth.currentUser;
    if (!user) {
      setFailure('Your session has ended. Please sign in again.');
      return;
    }
    setSaving(true);
    const saved: string[] = [];
    const failed: string[] = [];
    try {
      const idToken = await user.getIdToken();
      if (nameChanged && nameDraft !== null) {
        const result = await renameHouseholdAction({ idToken, householdId, name: nameDraft.trim() }).catch(() => null);
        if (result?.ok) { saved.push('name'); setNameDraft(null); } else failed.push(`name (${result?.message ?? "couldn't save"})`);
      }
      if (zoneChanged && zoneDraft !== null) {
        const result = await updateHouseholdTimeZoneAction({ idToken, householdId, timeZone: zoneDraft }).catch(() => null);
        if (result?.ok) { saved.push('time zone'); setZoneDraft(null); } else failed.push(`time zone (${result?.message ?? "couldn't save"})`);
      }
      if (weekChanged && weekDraft !== null) {
        try {
          await updateDoc(doc(db, 'households', householdId), { weekStartsOn: weekDraft, updatedAt: new Date().toISOString() });
          saved.push('week start');
          setWeekDraft(null);
        } catch {
          failed.push("week start (couldn't save)");
        }
      }
    } catch {
      failed.push("settings (couldn't reach the server)");
    } finally {
      setSaving(false);
    }
    if (failed.length > 0) {
      setFailure(`Not saved: ${failed.join('; ')}.${saved.length ? ` Saved: ${saved.join(', ')}.` : ''}`);
      return;
    }
    setSubmitted(false);
    toast({ title: 'Settings saved', description: `Saved the ${saved.join(', ')}.` });
  };

  const editable = canRename || canEditSettings;
  return (
    <Card data-testid="household-settings">
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Settings aria-hidden className="h-5 w-5" /> Settings</CardTitle>
        <CardDescription>
          Everyone in the household sees the name. Reminders, &quot;today&quot; and repeating chores follow the time zone; the week start sets the Calendar&apos;s weeks and the Chores leaderboard week.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form noValidate onSubmit={(event) => void save(event)} className="grid gap-5">
          <div className="grid gap-1.5">
            {canRename ? (
              <>
                <Label htmlFor="household-name">Display name</Label>
                <Input
                  {...fieldErrorProps('household-name', showNameError)}
                  value={shownName}
                  maxLength={HOUSEHOLD_NAME_MAX}
                  autoComplete="off"
                  disabled={saving}
                  onChange={(event) => setNameDraft(event.target.value)}
                />
                <FieldError id="household-name">{showNameError}</FieldError>
              </>
            ) : (
              <>
                <span className="text-sm font-medium">Display name</span>
                <p className="break-words font-semibold">{name}</p>
              </>
            )}
          </div>

          <div className="grid gap-1.5">
            {canEditSettings ? (
              <>
                <Label htmlFor="household-time-zone">Household time zone</Label>
                <Select value={shownZone} onValueChange={setZoneDraft} disabled={saving}>
                  <SelectTrigger id="household-time-zone" className="sm:max-w-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="max-h-80">
                    {zones.map(({ zone, label }) => (
                      <SelectItem key={zone} value={zone}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {deviceZone && deviceZone !== shownZone && (
                  <Button type="button" variant="link" className="justify-start px-0" disabled={saving} onClick={() => setZoneDraft(deviceZone)}>
                    Use this device&apos;s time zone ({timeZoneLabel(deviceZone)})
                  </Button>
                )}
              </>
            ) : (
              <>
                <span className="text-sm font-medium">Household time zone</span>
                <p className="font-semibold" data-testid="household-time-zone">{timeZoneLabel(storedZone)}</p>
              </>
            )}
          </div>

          <div className="grid gap-1.5" data-testid="week-start-setting">
            <span id={`${id}-week`} className="text-sm font-medium">Week starts on</span>
            {canEditSettings ? (
              <ToggleGroup
                type="single"
                value={String(shownWeek)}
                onValueChange={(value) => { if (value) setWeekDraft(readWeekStartsOn(Number(value))); }}
                aria-labelledby={`${id}-week`}
                className="justify-start"
              >
                {WEEK_START_OPTIONS.map((option) => (
                  <ToggleGroupItem key={option.value} value={String(option.value)} disabled={saving} className="min-h-[var(--target-min)] px-4 data-[state=on]:bg-primary data-[state=on]:text-primary-foreground">
                    {option.label}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            ) : (
              <p className="font-semibold" aria-labelledby={`${id}-week`}>{dayName(storedWeek)}</p>
            )}
          </div>

          {failure && <p role="alert" className="text-sm text-destructive" data-testid="household-settings-error">{failure}</p>}
          {editable && (
            <Button type="submit" className="justify-self-start" disabled={saving || (!changed && !submitted)}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save
            </Button>
          )}
        </form>
        {children}
      </CardContent>
    </Card>
  );
}
