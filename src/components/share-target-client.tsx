'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { collection, doc, query } from 'firebase/firestore';
import { CheckCircle2, CloudOff, Link2, Loader2, Minus, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { LoginDialog } from '@/components/login-dialog';
import { useOwnsPageSignIn } from '@/components/profile/sign-in-presence';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { listTint } from '@/lib/shopping/list-style';
import { cn } from '@/lib/utils';
import { renderListIcon } from '@/components/shopping/list-icons';
import { db } from '@/lib/firebase';
import { getDocOfflineAware, getDocsOfflineAware } from '@/lib/firestore-offline';
import { MAX_ITEM_NAME_LENGTH, MAX_SHARE_QUANTITY, shareQuantity, type SharedContent } from '@/lib/share-target';
import { addEntriesThroughServer } from '@/lib/shopping/personal-item-ops';
import { isPendingState, saveStateLabel, type SaveState } from '@/lib/shopping/save-status';
import { DEFAULT_SHOPPING_CATEGORIES, normalizeStoredCategories } from '@/lib/shopping-items';
import type { ShoppingList } from '@/lib/types';

type SaveResult = { listId: string; listName: string; itemName: string; state: Exclude<SaveState, 'failed'> };

function SharedPreview({ shared }: { shared: SharedContent }) {
  if (!shared.title && !shared.text && !shared.url) {
    return <p className="text-sm text-muted-foreground">Nothing was shared. You can still type an item below.</p>;
  }
  return (
    <div className="rounded-md border bg-secondary/40 p-3 text-sm">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Shared with HomeHub</p>
      {shared.title && <p className="mt-1 break-words font-medium">{shared.title}</p>}
      {shared.text && shared.text !== shared.title && (
        <p className="mt-1 line-clamp-3 break-words text-muted-foreground">{shared.text}</p>
      )}
      {shared.url && (
        <p className="mt-1 flex min-w-0 items-center gap-1 text-muted-foreground">
          <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{shared.url}</span>
        </p>
      )}
    </div>
  );
}

function StateCard({ title, description, children }: { title: string; description: string; children?: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-headline text-xl">{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      {children && <CardContent className="space-y-4">{children}</CardContent>}
    </Card>
  );
}

/**
 * Share-target confirm flow: the signed-in member reviews the shared text, picks
 * one of the household's shopping lists, and explicitly confirms before a single
 * item is written. Uses the same item contract as the Shopping Lists tab.
 */
export function ShareTargetClient({ shared }: { shared: SharedContent }) {
  const { currentUser, currentMember, permissions, loading, householdLoading } = useAuth();
  const { toastError } = useToast();
  const householdId = currentUser?.householdId ?? null;
  const isPending = currentMember?.role === 'newuser';
  const canEdit = Boolean(householdId && currentMember && !isPending && permissions['shopping.view'] && permissions['shopping.edit']);

  const [lists, setLists] = useState<ShoppingList[] | null>(null);
  const [listsFailed, setListsFailed] = useState(false);
  const [selectedListId, setSelectedListId] = useState('');
  const [itemName, setItemName] = useState(shared.itemName);
  const [quantity, setQuantity] = useState(1);
  const [saveLink, setSaveLink] = useState(Boolean(shared.url));
  const [isSaving, setIsSaving] = useState(false);
  const [result, setResult] = useState<SaveResult | null>(null);
  // The household a late AI answer may still touch (none once signed out or switched).
  const activeHouseholdRef = useRef<string | null>(householdId);
  useEffect(() => {
    activeHouseholdRef.current = householdId;
  }, [householdId]);

  useEffect(() => {
    if (!householdId || !canEdit) return;
    let cancelled = false;
    getDocsOfflineAware(query(collection(db, 'households', householdId, 'shopping-lists')))
      .then((snapshot) => {
        if (cancelled) return;
        const loaded = snapshot.docs
          .map((listDoc) => ({ id: listDoc.id, ...listDoc.data() } as ShoppingList))
          .sort((a, b) => a.name.localeCompare(b.name));
        setLists(loaded);
        if (loaded.length === 1) setSelectedListId(loaded[0].id);
      })
      .catch(() => {
        if (!cancelled) setListsFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [householdId, canEdit]);

  const selectedList = useMemo(() => lists?.find((list) => list.id === selectedListId) ?? null, [lists, selectedListId]);
  const trimmedName = itemName.trim();

  const handleConfirm = async () => {
    if (!householdId || !selectedList || !trimmedName || isSaving) return;
    setIsSaving(true);
    try {
      const categoriesSnapshot = await getDocOfflineAware(
        doc(db, 'households', householdId, 'shopping-lists', selectedList.id, 'config', 'categories')
      ).catch(() => null);
      const categories = (categoriesSnapshot?.exists() ? normalizeStoredCategories(categoriesSnapshot.data()) : null)
        ?? DEFAULT_SHOPPING_CATEGORIES;
      const list = selectedList;
      const uid = currentUser?.uid;
      if (!uid) throw new Error('Your sign-in could not be verified. Sign in again.');
      // The Shopping page's own server add (EH-23): one `list.add` intent in the person's offline
      // queue, sent with an idempotent opId, saved with a remembered or local category, then one
      // batched AI call. The share target always creates (`mergeTargetId: null`, `forceNew`) and
      // may carry the link (`sourceUrl`, new items only).
      const { outcomes } = await addEntriesThroughServer({
        session: { uid, householdId },
        listId: list.id,
        entries: [{ name: trimmedName, quantity: shareQuantity(quantity), mergeTargetId: null }],
        categories,
        sourceUrl: saveLink ? shared.url : undefined,
        opId: crypto.randomUUID(),
        active: () => ({ householdId: activeHouseholdRef.current, listId: list.id }),
        onLateError: (name, error) => toastError(error, `Could not sync ${name}`),
      });
      const [outcome] = outcomes;
      if (outcome.state === 'failed') throw outcome.error ?? new Error('save-failed');
      setResult({ listId: list.id, listName: list.name, itemName: trimmedName, state: outcome.state });
      if (isPendingState(outcome.state)) {
        void outcome.settled.then((final) => {
          // A late failure was reported by onLateError; back to the form to retry.
          setResult((current) => current && current.state === outcome.state && current.itemName === trimmedName
            ? (final === 'saved' ? { ...current, state: 'saved' } : null)
            : current);
        });
      }
    } catch (error) {
      toastError(error, 'Could not add the item');
    } finally {
      setIsSaving(false);
    }
  };

  if (loading || (currentUser && householdLoading)) {
    return (
      <div className="space-y-3" aria-busy="true">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  if (!currentUser) {
    return (
      <StateCard title="Sign in to save this" description="Sign in to HomeHub to add what you shared to a household shopping list.">
        <SharedPreview shared={shared} />
        <ShareSignIn />
      </StateCard>
    );
  }

  if (!householdId || !currentMember) {
    return (
      <StateCard title="Join a household first" description="Shopping lists belong to a household. Create or join one, then share again.">
        <SharedPreview shared={shared} />
      </StateCard>
    );
  }

  if (!canEdit) {
    return (
      <StateCard
        title="You can't add shopping items"
        description={isPending
          ? 'Your membership is waiting for approval.'
          : 'Your household role does not allow editing shopping lists. Ask a household admin for access.'}
      >
        <SharedPreview shared={shared} />
      </StateCard>
    );
  }

  if (result) {
    return (
      <StateCard
        title={result.state === 'saved' ? 'Added to your list' : result.state === 'stored-locally' ? 'Saved, will sync' : 'Still sending…'}
        description={result.state === 'saved'
          ? `${result.itemName} was added to ${result.listName}.`
          : result.state === 'stored-locally'
            ? `${result.itemName} is saved on this device and will be added to ${result.listName} when you're back online.`
            : `${result.itemName} has not reached ${result.listName} yet. Keep this page open; it updates once it is confirmed.`}
      >
        <div className="flex items-center gap-2 text-sm" role="status">
          {result.state === 'saved'
            ? <CheckCircle2 className="h-4 w-4 text-primary" aria-hidden="true" />
            : result.state === 'stored-locally'
              ? <CloudOff className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              : <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />}
          <span>{result.state === 'saved' ? 'Saved' : saveStateLabel(result.state)}</span>
        </div>
        <Button asChild className="w-full sm:w-auto">
          <Link href={`/shopping?list=${encodeURIComponent(result.listId)}`}>Open {result.listName}</Link>
        </Button>
      </StateCard>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-headline text-xl">Review and choose a list</CardTitle>
        <CardDescription>Nothing is saved until you tap Add to list.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <SharedPreview shared={shared} />

        <div className="space-y-2">
          <Label htmlFor="share-item-name">Item name</Label>
          <Input
            id="share-item-name"
            value={itemName}
            maxLength={MAX_ITEM_NAME_LENGTH}
            onChange={(event) => setItemName(event.target.value)}
            placeholder="e.g. Olive Oil"
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="share-item-quantity">Quantity</Label>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="icon" className="h-10 w-10" aria-label="Decrease item quantity" disabled={quantity <= 1} onClick={() => setQuantity((value) => Math.max(1, value - 1))}>
              <Minus className="h-4 w-4" />
            </Button>
            <Input
              id="share-item-quantity"
              type="number"
              min={1}
              max={MAX_SHARE_QUANTITY}
              aria-describedby="share-item-quantity-hint"
              className="w-20 text-center"
              value={quantity}
              onChange={(event) => setQuantity(shareQuantity(event.target.value))}
            />
            <Button type="button" variant="outline" size="icon" className="h-10 w-10" aria-label="Increase item quantity" disabled={quantity >= MAX_SHARE_QUANTITY} onClick={() => setQuantity((value) => shareQuantity(value + 1))}>
              <Plus className="h-4 w-4" />
            </Button>
          </div>
          <p id="share-item-quantity-hint" className="text-xs text-muted-foreground">From 1 to {MAX_SHARE_QUANTITY}.</p>
        </div>

        {shared.url && (
          <div className="flex items-start gap-2">
            <Checkbox id="share-save-link" checked={saveLink} onCheckedChange={(checked) => setSaveLink(checked === true)} />
            <Label htmlFor="share-save-link" className="leading-snug">Save the link with the item</Label>
          </div>
        )}

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Shopping list</legend>
          {listsFailed && <p className="text-sm text-destructive">Could not load your shopping lists. Check your connection and try again.</p>}
          {!listsFailed && lists === null && <Skeleton className="h-20 w-full" />}
          {lists && lists.length === 0 && (
            <p className="text-sm text-muted-foreground">
              Your household has no shopping lists yet. <Link href="/shopping" className="underline underline-offset-4">Create one</Link>, then share again.
            </p>
          )}
          {lists && lists.length > 0 && (
            <RadioGroup value={selectedListId} onValueChange={setSelectedListId} className="gap-2">
              {lists.map((list) => (
                <Label
                  key={list.id}
                  htmlFor={`share-list-${list.id}`}
                  className="flex cursor-pointer items-center gap-3 rounded-md border p-3 font-normal has-[[data-state=checked]]:border-primary"
                >
                  <RadioGroupItem id={`share-list-${list.id}`} value={list.id} />
                  <span className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-lg', listTint(list).classes.softChip)}>
                    {renderListIcon(list, { className: 'h-4 w-4' })}
                  </span>
                  <span className="min-w-0 flex-1 break-words">{list.name}</span>
                  <span className="text-xs text-muted-foreground">{list.type}</span>
                </Label>
              ))}
            </RadioGroup>
          )}
        </fieldset>
      </CardContent>
      <CardFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button asChild variant="outline" className="w-full sm:w-auto">
          <Link href="/shopping">Cancel</Link>
        </Button>
        <Button className="w-full sm:w-auto" onClick={handleConfirm} disabled={!selectedList || !trimmedName || isSaving}>
          {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Add to list
        </Button>
      </CardFooter>
    </Card>
  );
}

/** The share page's one sign-in (SL3-2): the header leaves out its Login while it shows. */
function ShareSignIn() {
  useOwnsPageSignIn();
  return (
    <LoginDialog>
      <Button className="w-full sm:w-auto">Sign in</Button>
    </LoginDialog>
  );
}
