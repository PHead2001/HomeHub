'use client';

import { useEffect, useRef, useState } from 'react';
import { ScanLine } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { matchByBarcode, scanTickDecision, type ScanTickDecision } from '@/lib/shopping/scan-tick';
import type { ShoppingListItem } from '@/lib/types';
import { BarcodeScanner, preloadScannerProps } from '../barcode-scanner';
import { useListScanCard } from '../barcode/use-list-scan-card';
import { useOnTabDeactivate } from './tab-activity';
import { useAuth } from '@/hooks/use-auth';
import { scannedLibraryId, type LocalLibraryEntry } from '@/lib/barcode/library-fill';
import { countLibraryScan } from '@/lib/barcode/library-save';

/**
 * "Scan to tick" on an open list (SH-33f). A scanned product that matches a
 * needed item (same scanned barcode, or the looked-up name) is ticked through the
 * list's own tick (`onTick`, which shows its 10 s Undo) and the scanner closes. A
 * product that is not on the list, or one nobody knows, opens the scan card under
 * the camera with Add to list highlighted (SH3-22, SH3-23; `useListScanCard`):
 * the scanner stays open and returns to scanning after the card's tap. The scanner
 * closes when the Shopping tab is hidden (releasing the camera).
 */
export function ScanToTick({
  householdId,
  listId,
  listName,
  items,
  itemsReady = true,
  aisles = [],
  onTick,
  open: openProp,
  onOpenChange,
  showTrigger = true,
  onCloseAutoFocus,
  library = null,
}: {
  householdId: string;
  /** The open list `items` and `onTick` belong to. */
  listId: string;
  listName: string;
  items: readonly ShoppingListItem[];
  /**
   * False while `items` is still loading (or its listener has not answered): the card's Add to list
   * then reads the list's items before it sends, so a similar item is asked about, never merged by name.
   */
  itemsReady?: boolean;
  /** The open list's aisles, for the card. */
  aisles?: readonly string[];
  onTick: (item: ShoppingListItem) => void | Promise<void>;
  /** Controlled open state (the open list's overflow menu opens it, S8b). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Draws the "Scan to tick" button (off when a menu item opens the scanner instead). */
  showTrigger?: boolean;
  /** Where focus goes when the dialog closes (opened from a menu, it has no trigger to return to). */
  onCloseAutoFocus?: (event: Event) => void;
  /** The household library on this device (BL-19): a saved product answers without the server. */
  library?: ReadonlyMap<string, LocalLibraryEntry> | null;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpen = (next: boolean) => (onOpenChange ? onOpenChange(next) : setOwnOpen(next));
  // The latest items and tick: a lookup takes a moment and someone may tick meanwhile.
  const latest = useRef<{ items: readonly ShoppingListItem[]; onTick: typeof onTick }>({ items, onTick });
  useEffect(() => {
    latest.current = { items, onTick };
  }, [items, onTick]);
  useOnTabDeactivate(() => setOpen(false));
  const { toast } = useToast();
  const { currentUser, household } = useAuth();

  // A tick or "already in the cart" is handled here (the scanner closes); anything else opens the card.
  const act = (decision: ScanTickDecision<ShoppingListItem>): boolean => {
    if (decision.kind === 'tick') {
      setOpen(false);
      void latest.current.onTick(decision.item);
      return true;
    }
    if (decision.kind === 'in-cart') {
      setOpen(false);
      toast({ title: 'Already in the cart', description: `${decision.item.name} is already ticked on this list.` });
      return true;
    }
    return false;
  };

  const flow = useListScanCard({
    householdId,
    uid: currentUser?.uid ?? null,
    timeZone: household?.timeZone ?? null,
    list: { id: listId, name: listName },
    items,
    itemsReady,
    aisles,
    library,
    // An item added by scanning this code ticks without a lookup (works offline).
    beforeLookup: (barcode) => {
      const local = matchByBarcode(latest.current.items, barcode);
      if (!local) return false;
      // BL-23: a saved product counts here too (from the library on this device, no lookup).
      const savedId = scannedLibraryId(library, barcode);
      if (savedId) countLibraryScan(householdId, savedId);
      return act(local);
    },
    // Decided against the items as they are NOW (not as they were before the lookup).
    afterLookup: (barcode, result) => {
      const decision = scanTickDecision(latest.current.items, barcode, result);
      if (decision.kind !== 'tick' && decision.kind !== 'in-cart') return false;
      const savedId = scannedLibraryId(library, barcode, result);
      if (savedId) countLibraryScan(householdId, savedId);
      return act(decision);
    },
  });
  const { reset } = flow;
  // Closed (or another list opened): nothing is left on the card.
  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);
  useEffect(() => reset, [listId, reset]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {showTrigger && (
        <Button type="button" variant="outline" className="w-full sm:w-auto [@media(pointer:coarse)]:min-h-12" onClick={() => setOpen(true)} {...preloadScannerProps}>
          <ScanLine className="mr-2" aria-hidden /> Scan to tick
        </Button>
      )}
      <DialogContent phoneSheet onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Scan to tick</DialogTitle>
          <DialogDescription>Scan a product to tick it off this list.</DialogDescription>
        </DialogHeader>
        {open && <BarcodeScanner onScan={flow.onScan} continuous feedbackOnRead={false} />}
        {open && flow.panel}
      </DialogContent>
    </Dialog>
  );
}
