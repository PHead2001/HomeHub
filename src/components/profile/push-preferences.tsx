'use client';

import { useEffect, useId, useState } from 'react';
import { doc, onSnapshot, runTransaction, serverTimestamp } from 'firebase/firestore';
import { Loader2, Smartphone } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { db } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { notificationCategories, notificationCategoryLabels } from '@/lib/notifications';
import { canSeeCategory } from '@functions/shared/push-audience';
import { readPushPrefs, validatePushPrefs, type PushPrefs } from '@functions/shared/push-prefs';
import { pushSwitchOn, shownMutedCategories, unsettledSwitches, validQuietTimes, withPushSwitch, type PendingSwitches } from '@/lib/profile/push-switches';
import { myPushDevices, pushTurnOffMessage, readPushDevice, type MyPushDevice } from '@/lib/push-tokens';
import { onPushRegistrationChange } from '@/lib/push-changes';
import { deviceStorage } from '@/lib/dashboard/house-snapshot';
import { removePushDevice, turnOffPushOnThisDevice } from '@/lib/push-registration';
import { friendlyError } from '@/lib/friendly-error';

/**
 * NO-24, NO-26 and PR3-1/PR3-2: the member's own push preferences (which categories reach
 * their phone, their quiet hours in the household's time zone) and "My devices" (every
 * browser getting their pushes, with Turn off), shown as sections of Profile's one
 * Notifications card. Stored in the owner-only users/{email}/private/push document, which
 * the push function already reads; the bell and the Notification Center are unaffected.
 */
export function usePushPreferences() {
  const { currentUser } = useAuth();
  const email = currentUser?.email ?? null;
  const [loaded, setLoaded] = useState(false);
  const [stored, setStored] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (!email) return;
    return onSnapshot(doc(db, 'users', email, 'private', 'push'), (snapshot) => {
      setStored(snapshot.exists() ? snapshot.data() : null);
      setLoaded(true);
    }, () => setLoaded(true));
  }, [email]);

  /**
   * Applies a change to the preferences as stored now, in a transaction, so a registration
   * that creates the document meanwhile is kept (only a still-missing document starts with
   * an empty token list) and another device's change to a different switch is not undone.
   * Resolves false when the change is not valid.
   */
  const update = async (change: (current: PushPrefs) => PushPrefs): Promise<boolean> => {
    if (!email) return false;
    const ref = doc(db, 'users', email, 'private', 'push');
    return runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(ref);
      const next = validatePushPrefs(change(readPushPrefs(snapshot.exists() ? snapshot.data()?.prefs : undefined)));
      if (!next) return false;
      const value = { prefs: { mutedCategories: next.mutedCategories, quietHours: next.quietHours }, updatedAt: serverTimestamp() };
      if (snapshot.exists()) transaction.update(ref, value);
      else transaction.set(ref, { fcmTokens: [], ...value });
      return true;
    });
  };

  return { email, loaded, stored, prefs: readPushPrefs(stored?.prefs), update };
}

export type PushPreferences = ReturnType<typeof usePushPreferences>;

/**
 * "Push to my phone" (PR3-2): one switch per category the member may see, on unless they
 * turned it off. Each change is saved at once, like the reminder switches beside it.
 */
export function PushCategorySwitches({ push }: { push: PushPreferences }) {
  const { permissions } = useAuth();
  const { toastError } = useToast();
  const id = useId();
  // Only the switches changed here, each until the stored copy shows it; any other
  // category follows the stored copy (a change from another device shows at once).
  const [pending, setPending] = useState<PendingSwitches>({});
  const [saving, setSaving] = useState(false);
  const stored = push.prefs.mutedCategories;
  useEffect(() => {
    setPending((current) => unsettledSwitches(stored, current));
  }, [stored]);
  const muted = shownMutedCategories(stored, pending);
  const categories = notificationCategories.filter((category) => canSeeCategory(category, (permission) => Boolean(permissions[permission])));

  const toggle = async (category: string, on: boolean) => {
    setPending((current) => ({ ...current, [category]: on }));
    setSaving(true);
    try {
      const saved = await push.update((current) => ({ ...current, mutedCategories: withPushSwitch(current.mutedCategories, category, on) }));
      if (!saved) throw new Error('invalid push preferences');
    } catch (error) {
      setPending((current) => {
        const { [category]: _failed, ...rest } = current;
        void _failed;
        return rest;
      });
      toastError(error, 'Could not save that change');
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset className="space-y-2" data-testid="push-category-switches">
      <legend className="font-semibold">Push to my phone</legend>
      <p className="text-sm text-muted-foreground">Turning one off stops its notifications reaching your devices. They still show in the bell and the Notification Center.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {categories.map((category) => (
          <div key={category} className="flex min-h-[var(--target-min)] items-center justify-between gap-3 rounded-md border px-3">
            <Label htmlFor={`${id}-${category}`} className="text-sm">{notificationCategoryLabels[category]}</Label>
            <Switch
              id={`${id}-${category}`}
              checked={pushSwitchOn(muted, category)}
              disabled={!push.loaded || saving}
              onCheckedChange={(on) => void toggle(category, on)}
            />
          </div>
        ))}
      </div>
    </fieldset>
  );
}

/** Quiet hours (NO-24): the switch saves at once; changed times are saved with their button. */
export function QuietHoursSection({ push }: { push: PushPreferences }) {
  const { toast, toastError } = useToast();
  const id = useId();
  const [quietOn, setQuietOn] = useState<boolean | null>(null);
  const [start, setStart] = useState<string | null>(null);
  const [end, setEnd] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const storedHours = push.prefs.quietHours;
  const quietValue = quietOn ?? Boolean(storedHours);
  const startValue = start ?? storedHours?.start ?? '21:00';
  const endValue = end ?? storedHours?.end ?? '07:00';
  const timesEdited = start !== null || end !== null;
  // Local edits give way once the stored copy matches them (no flicker back while it arrives).
  useEffect(() => {
    if (quietOn !== null && quietOn === Boolean(storedHours)) setQuietOn(null);
    if (start !== null && start === storedHours?.start) setStart(null);
    if (end !== null && end === storedHours?.end) setEnd(null);
  }, [quietOn, start, end, storedHours]);

  const save = async (on: boolean, message: string) => {
    if (on && !validQuietTimes(startValue, endValue)) {
      // Keep the editor open (or open it again) so the times can be corrected; nothing is
      // saved until they are valid.
      setQuietOn(true);
      toast({ variant: 'destructive', title: 'Check the quiet hours', description: 'Use two different times.' });
      return;
    }
    if (!on) {
      // Turning quiet hours off drops unsaved time edits, so turning them on again starts
      // from the saved times (or the defaults), never from a hidden invalid draft.
      setStart(null);
      setEnd(null);
    }
    setQuietOn(on);
    setSaving(true);
    try {
      const saved = await push.update((current) => ({ ...current, quietHours: on ? { start: startValue, end: endValue } : null }));
      if (!saved) throw new Error('invalid quiet hours');
      toast({ title: message });
    } catch (error) {
      setQuietOn(null);
      toastError(error, 'Could not save quiet hours');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby={`${id}-heading`} className="space-y-3">
      <h3 id={`${id}-heading`} className="font-semibold">Quiet hours</h3>
      <div className="flex min-h-12 items-center justify-between gap-3 rounded-lg border p-4">
        <Label htmlFor={`${id}-quiet`} className="text-base">Hold my pushes during quiet hours</Label>
        <Switch
          id={`${id}-quiet`}
          checked={quietValue}
          disabled={!push.loaded || saving}
          onCheckedChange={(on) => void save(on, on ? 'Quiet hours on' : 'Quiet hours off')}
        />
      </div>
      {quietValue && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1">
              <Label htmlFor={`${id}-start`}>From</Label>
              <Input id={`${id}-start`} type="time" value={startValue} onChange={(event) => setStart(event.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-end`}>Until</Label>
              <Input id={`${id}-end`} type="time" value={endValue} onChange={(event) => setEnd(event.target.value)} />
            </div>
          </div>
          <p className="text-sm text-muted-foreground">Pushes wait until quiet hours end, in the household&apos;s time zone. They still show in the bell straight away.</p>
          {timesEdited && (
            <Button onClick={() => void save(true, 'Quiet hours saved')} disabled={saving || !push.loaded} className="w-full">
              {saving && <Loader2 className="animate-spin" aria-hidden />}
              Save quiet hours
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

/** "My devices" (NO-26): every browser getting this member's pushes, with Turn off. */
export function MyDevicesSection({ push }: { push: PushPreferences }) {
  const { toast } = useToast();
  const id = useId();
  const [removing, setRemoving] = useState<string | null>(null);
  // This device's token, re-read whenever its registration changes (a subscribe from
  // the push panel, the silent registration after sign-in, a turn-off), so a device
  // registered after this card opened is still recognised as this one.
  const [thisToken, setThisToken] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setThisToken(readPushDevice(deviceStorage())?.token ?? null);
    read();
    return onPushRegistrationChange(read);
  }, []);
  const devices: MyPushDevice[] = myPushDevices(push.stored?.fcmTokens, push.stored?.devices, thisToken);

  const turnOff = async (device: MyPushDevice) => {
    if (!push.email) return;
    setRemoving(device.key);
    try {
      // Decided at the click, from the device's own record, not from the list.
      const thisDevice = device.thisDevice || readPushDevice(deviceStorage())?.token === device.token;
      let removed = true;
      if (thisDevice) removed = await turnOffPushOnThisDevice(push.email);
      else await removePushDevice(push.email, device.token);
      toast(pushTurnOffMessage(device.label, thisDevice, removed));
    } catch (error) {
      toast({ variant: 'destructive', title: 'Could not turn it off', description: friendlyError(error) });
    } finally {
      setRemoving(null);
    }
  };

  return (
    <section aria-labelledby={`${id}-devices`} className="space-y-2">
      <h3 id={`${id}-devices`} className="font-semibold">My devices</h3>
      {!push.loaded ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : devices.length === 0 ? (
        <p className="text-sm text-muted-foreground">No device gets your push notifications.</p>
      ) : (
        <ul className="space-y-2" data-testid="my-push-devices">
          {devices.map((device) => (
            <li key={device.key} className="flex items-center gap-3 rounded-md border p-3">
              <Smartphone aria-hidden className="h-5 w-5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{device.label}{device.thisDevice ? ' (this device)' : ''}</p>
                <p className="text-xs text-muted-foreground">{device.lastSeenAt ? `Last seen ${formatDistanceToNow(device.lastSeenAt, { addSuffix: true })}` : 'Last seen: unknown'}</p>
              </div>
              <Button variant="outline" size="sm" disabled={removing !== null} onClick={() => void turnOff(device)}>
                {removing === device.key && <Loader2 className="animate-spin" aria-hidden />}
                Turn off
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
