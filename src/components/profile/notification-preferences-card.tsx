'use client';

import { useEffect, useId, useState } from 'react';
import { doc, onSnapshot, runTransaction, serverTimestamp } from 'firebase/firestore';
import { Loader2, Smartphone } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { db } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { notificationCategories, notificationCategoryLabels } from '@/lib/notifications';
import { canSeeCategory } from '@functions/shared/push-audience';
import { readPushPrefs, validatePushPrefs } from '@functions/shared/push-prefs';
import { myPushDevices, pushTurnOffMessage, readPushDevice, type MyPushDevice } from '@/lib/push-tokens';
import { onPushRegistrationChange } from '@/lib/push-changes';
import { deviceStorage } from '@/lib/dashboard/house-snapshot';
import { removePushDevice, turnOffPushOnThisDevice } from '@/lib/push-registration';
import { friendlyError } from '@/lib/friendly-error';

/**
 * NO-24 and NO-26: the member's own push preferences (categories never pushed, quiet
 * hours in the household's time zone) and "My devices" (every browser getting their
 * pushes, with Turn off). Stored in the owner-only users/{email}/private/push document,
 * which the push function already reads; the bell is unaffected.
 */
export function NotificationPreferencesCard() {
  const { currentUser, permissions } = useAuth();
  const { toast, toastError } = useToast();
  const id = useId();
  const email = currentUser?.email ?? null;
  const [loaded, setLoaded] = useState(false);
  const [stored, setStored] = useState<Record<string, unknown> | null>(null);
  const [muted, setMuted] = useState<string[] | null>(null);
  const [quietOn, setQuietOn] = useState<boolean | null>(null);
  const [start, setStart] = useState<string | null>(null);
  const [end, setEnd] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => {
    if (!email) return;
    return onSnapshot(doc(db, 'users', email, 'private', 'push'), (snapshot) => {
      setStored(snapshot.exists() ? snapshot.data() : null);
      setLoaded(true);
    }, () => setLoaded(true));
  }, [email]);

  const prefs = readPushPrefs(stored?.prefs);
  const mutedValue = muted ?? prefs.mutedCategories;
  const quietValue = quietOn ?? Boolean(prefs.quietHours);
  const startValue = start ?? prefs.quietHours?.start ?? '21:00';
  const endValue = end ?? prefs.quietHours?.end ?? '07:00';
  const categories = notificationCategories.filter((category) => canSeeCategory(category, (permission) => Boolean(permissions[permission])));
  // This device's token, re-read whenever its registration changes (a subscribe from
  // the push panel, the silent registration after sign-in, a turn-off), so a device
  // registered after this card opened is still recognised as this one.
  const [thisToken, setThisToken] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setThisToken(readPushDevice(deviceStorage())?.token ?? null);
    read();
    return onPushRegistrationChange(read);
  }, []);
  const devices: MyPushDevice[] = myPushDevices(stored?.fcmTokens, stored?.devices, thisToken);

  const save = async () => {
    if (!email) return;
    const next = validatePushPrefs({ mutedCategories: mutedValue, quietHours: quietValue ? { start: startValue, end: endValue } : null });
    if (!next) {
      toast({ variant: 'destructive', title: 'Check the quiet hours', description: 'Use two different times.' });
      return;
    }
    setSaving(true);
    try {
      const ref = doc(db, 'users', email, 'private', 'push');
      const value = { prefs: { mutedCategories: next.mutedCategories, quietHours: next.quietHours }, updatedAt: serverTimestamp() };
      // A transaction, so a registration that creates the document in between is
      // kept: only a still-missing document starts with an empty token list.
      await runTransaction(db, async (transaction) => {
        if ((await transaction.get(ref)).exists()) transaction.update(ref, value);
        else transaction.set(ref, { fcmTokens: [], ...value });
      });
      setMuted(null);
      setQuietOn(null);
      setStart(null);
      setEnd(null);
      toast({ title: 'Notification settings saved' });
    } catch (error) {
      toastError(error, 'Could not save notification settings');
    } finally {
      setSaving(false);
    }
  };

  const turnOff = async (device: MyPushDevice) => {
    if (!email) return;
    setRemoving(device.key);
    try {
      // Decided at the click, from the device's own record, not from the list.
      const thisDevice = device.thisDevice || readPushDevice(deviceStorage())?.token === device.token;
      let removed = true;
      if (thisDevice) removed = await turnOffPushOnThisDevice(email);
      else await removePushDevice(email, device.token);
      toast(pushTurnOffMessage(device.label, thisDevice, removed));
    } catch (error) {
      toast({ variant: 'destructive', title: 'Could not turn it off', description: friendlyError(error) });
    } finally {
      setRemoving(null);
    }
  };

  return (
    <Card data-testid="notification-preferences">
      <CardHeader>
        <CardTitle className="font-headline">Notification settings</CardTitle>
        <CardDescription>What reaches your phone. Everything still shows in the bell. Times use the household&apos;s time zone.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Don&apos;t push these</legend>
          <div className="grid grid-cols-2 gap-2">
            {categories.map((category) => (
              <label key={category} className="flex min-h-[var(--target-min)] items-center gap-3 rounded-md border px-3">
                <Checkbox
                  checked={mutedValue.includes(category)}
                  onCheckedChange={(checked) => setMuted(checked ? [...mutedValue, category] : mutedValue.filter((c) => c !== category))}
                />
                <span className="text-sm">{notificationCategoryLabels[category]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="space-y-3">
          <div className="flex min-h-[var(--target-min)] items-center justify-between gap-4">
            <Label htmlFor={`${id}-quiet`}>Quiet hours (pushes wait until they end)</Label>
            <Switch id={`${id}-quiet`} checked={quietValue} onCheckedChange={setQuietOn} />
          </div>
          {quietValue && (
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
          )}
        </div>
        <Button onClick={save} disabled={saving || !loaded} className="w-full">
          {saving && <Loader2 className="animate-spin" aria-hidden />}
          Save notification settings
        </Button>
        <section aria-labelledby={`${id}-devices`} className="space-y-2">
          <h3 id={`${id}-devices`} className="text-sm font-medium">My devices</h3>
          {!loaded ? (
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
      </CardContent>
    </Card>
  );
}
