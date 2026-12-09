'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { usePathname, useSearchParams } from 'next/navigation';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ShoppingListClient } from './shopping-list-client';
import { ListCardsSkeleton } from '@/components/shopping/shopping-skeletons';
import { ClipboardList, Archive } from 'lucide-react';
import { parseShoppingUrlState, shoppingHref, type ShoppingTab } from '@/lib/shopping/url-state';
import { TabActivity } from '@/components/shopping/tab-activity';
import { useAuth } from '@/hooks/use-auth';
import { useLivePantry } from '@/lib/shopping/live';
import { cn } from '@/lib/utils';
import { useLibraryPhotos } from '@/lib/barcode/use-library-photos';
import { LibraryFactsContext } from '@/components/barcode/nutrition-chips';

// The Pantry tab is loaded when it is first opened (or once the page is idle), never in the
// page's first load (audit 3 19.7.4 first-load budgets): it carries the pantry form, the recipe
// card and its offline-queue overlay. The personal offline queue is sent by `ScannerOutbox`
// (mounted by the app shell), so queued pantry changes sync whether or not this tab was opened.
const loadPantryTab = () => import('@/components/pantry-inventory-client');
const PantryInventoryClient = dynamic(() => loadPantryTab().then((module) => module.PantryInventoryClient), {
  ssr: false,
  loading: () => (
    <div role="status" aria-label="Loading pantry" aria-busy="true">
      <ListCardsSkeleton className="mt-2 min-h-[24rem]" />
    </div>
  ),
});

/**
 * The Shopping Center: Shopping Lists and Pantry Inventory tabs. The open tab and
 * list live in the URL (`/shopping?list=weekly-groceries`, `/shopping?tab=pantry`),
 * so refresh keeps your place, Back returns to the overview, and a list can be
 * linked. The screen is derived from `useSearchParams()` on every render (never a
 * one-time read), so Back/Forward, Next.js `<Link>` navigation (the header and tab
 * bar "Shopping" links) and our own shallow `history` updates all stay in sync.
 * Ticking an item never switches tabs; the pantry is offered at the end of a trip
 * or when clearing purchased items.
 */
export function ShoppingCenterClient() {
  const searchParams = useSearchParams();
  const pathname = usePathname() || '/shopping';
  const state = parseShoppingUrlState(searchParams);
  const { currentUser } = useAuth();
  // BL-22: shopping rows show a saved product's allergen and Nutri-Score chips.
  const libraryFacts = useLibraryPhotos(currentUser?.householdId ?? null);
  // One pantry listener for the page: the Pantry tab and the overview's expiring
  // chips (SH-11c) share it.
  const pantryState = useLivePantry(currentUser?.householdId);
  // The pantry item an expiring chip asked to open (consumed by the Pantry tab).
  const [pantryFocus, setPantryFocus] = useState<string | null>(null);

  // The list id this component last pushed onto history, so "Back to all lists"
  // can step back (instead of stacking another entry) when that entry is current.
  const pushedListRef = useRef<string | null>(null);

  // Shallow URL updates: Next.js syncs useSearchParams with history.pushState/replaceState.
  const go = useCallback((next: { tab: ShoppingTab; listId: string | null }, mode: 'push' | 'replace') => {
    const href = shoppingHref(pathname, new URLSearchParams(window.location.search), next);
    if (href === `${window.location.pathname}${window.location.search}`) return;
    if (mode === 'push') window.history.pushState(null, '', href);
    else window.history.replaceState(null, '', href);
  }, [pathname]);

  // Opening a list adds a history entry (Back returns to the overview); leaving one replaces it.
  const handleSelectList = useCallback((listId: string | null) => {
    const current = parseShoppingUrlState(new URLSearchParams(window.location.search));
    if (!listId && current.listId && pushedListRef.current === current.listId) {
      pushedListRef.current = null;
      window.history.back();
      return;
    }
    go({ tab: 'lists', listId }, listId ? 'push' : 'replace');
    pushedListRef.current = listId;
  }, [go]);

  const handleTabChange = useCallback((value: string) => {
    pushedListRef.current = null;
    go(value === 'inventory' ? { tab: 'inventory', listId: null } : { tab: 'lists', listId: null }, 'replace');
  }, [go]);

  const openPantry = useCallback(() => {
    pushedListRef.current = null;
    go({ tab: 'inventory', listId: null }, 'push');
  }, [go]);

  // An expiring chip: the Pantry tab, opened on that item.
  const openPantryItem = useCallback((itemId: string) => {
    setPantryFocus(itemId);
    openPantry();
  }, [openPantry]);
  const clearPantryFocus = useCallback(() => setPantryFocus(null), []);

  // The Pantry tab mounts the first time it is shown (a deep link to `?tab=pantry` included)
  // and then stays mounted like the lists (SH-25b). Its code is fetched once the page is idle,
  // so the first switch is usually instant.
  const [pantryMounted, setPantryMounted] = useState(state.tab === 'inventory');
  if (state.tab === 'inventory' && !pantryMounted) setPantryMounted(true);
  useEffect(() => {
    const idle = window.requestIdleCallback?.(() => void loadPantryTab()) ?? window.setTimeout(() => void loadPantryTab(), 2_000);
    return () => (window.cancelIdleCallback ? window.cancelIdleCallback(idle) : window.clearTimeout(idle));
  }, []);

  // The one-shot `?quickAdd=1` request is consumed by replacing the entry, so Back
  // never reopens the dialog.
  const handleQuickAddHandled = useCallback((listId: string | null) => {
    pushedListRef.current = null;
    go({ tab: 'lists', listId }, 'replace');
  }, [go]);

  return (
    <LibraryFactsContext.Provider value={libraryFacts}>
      <Tabs value={state.tab} onValueChange={handleTabChange} className="w-full">
        {/* Hidden while a list is open (SH-12a): the list's compact header takes the space. */}
        <TabsList className={cn('grid w-full grid-cols-2', state.listId && 'hidden')}>
          <TabsTrigger value="lists"><ClipboardList className="mr-2" aria-hidden /> Shopping Lists</TabsTrigger>
          <TabsTrigger value="inventory"><Archive className="mr-2" aria-hidden /> Pantry Inventory</TabsTrigger>
        </TabsList>
        {/* Both tabs stay mounted (SH-25b): switching keeps their live listeners and
            state instead of re-reading everything; the inactive one is hidden.
            Each tab knows whether it is shown (TabActivity) and closes its portaled
            dialogs, menus and peek cards when it is not, also after browser Back.
            min-h keeps the page height steady while a tab's content loads. */}
        <TabsContent value="lists" forceMount className="min-h-[24rem] data-[state=inactive]:hidden">
          <TabActivity active={state.tab === 'lists'}>
            <ShoppingListClient
              selectedListId={state.listId}
              onSelectList={handleSelectList}
              onOpenPantry={openPantry}
              quickAddRequested={state.quickAdd}
              onQuickAddHandled={handleQuickAddHandled}
              pantryItems={pantryState.value}
              onOpenPantryItem={openPantryItem}
            />
          </TabActivity>
        </TabsContent>
        <TabsContent value="inventory" forceMount className="min-h-[24rem] data-[state=inactive]:hidden">
          <TabActivity active={state.tab === 'inventory'}>
            {pantryMounted && <PantryInventoryClient pantryState={pantryState} focusItemId={pantryFocus} onFocusHandled={clearPantryFocus} />}
          </TabActivity>
        </TabsContent>
      </Tabs>
    </LibraryFactsContext.Provider>
  );
}
