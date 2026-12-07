'use client';

// The scan card (SH3-22, SH3-23, BL3-3; docs/modules/barcode-library/README.md, "The scan card"):
// the product a scan identified, filled in from the library or Open Food Facts (or empty for a
// product nobody knows), checked and sent with one tap. Presentational: the view-model is
// src/lib/barcode/scan-card.ts and the host (the phone's scan station, the wall tablet's scan
// panel) sends the card's intents through its own server operations and offers each Undo.
// Kitchen first: the three action buttons sit right under the name, at least 64 px tall, so the
// common case (scan, check, one tap) never needs a scroll on a 722 px tablet.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Camera, ListPlus, Minus, PackagePlus, Plus, X } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { nutritionChips } from '@/lib/barcode/nutrition';
import {
  CARD_SHELVES,
  cardProblem,
  chipOf,
  expiryChips,
  packageHint,
  withQuantity,
  withShelf,
  type CardAction,
  type ExpiryChoice,
  type ListMatch,
  type ScanCardDraft,
} from '@/lib/barcode/scan-card';
import { cn } from '@/lib/utils';
import { NutritionChips } from './nutrition-chips';

const SOURCE_COPY: Record<ScanCardDraft['source'], string> = {
  library: 'From your library',
  openfoodfacts: 'Found on Open Food Facts: check it',
  unknown: 'New product: give it a name',
};

export type ScanCardPhoto = {
  /** The picked file (not uploaded yet), or null. */
  file: File | null;
  onFile: (file: File | null) => void;
  error?: string | null;
  /** The button's words (default "Add photo (optional)"; the wall tablet says "Take photo"). */
  label?: string;
  /** Which camera a touch device opens (default the rear one; the wall tablet its own camera's side). */
  capture?: 'user' | 'environment';
};

export type ScanCardProps = {
  draft: ScanCardDraft;
  onChange: (draft: ScanCardDraft) => void;
  /** The scan mode's choice, drawn as the primary button (null: none). */
  highlighted: CardAction | null;
  /** The destination list's aisles, in its order. */
  aisles: readonly string[];
  /** What the destination list already holds of the product (the SH3-4 matcher). */
  match: ListMatch;
  /** Where Add to list sends it ("Weekly Groceries"), shown on the button's line. */
  listName: string | null;
  /** An action is being sent: the buttons wait. */
  busy: boolean;
  onPantry: () => void;
  /** Add to list; `choice` answers the matcher's question when it asked. */
  onList: (choice?: 'merge' | 'new') => void;
  onSkip: () => void;
  /** The optional photo for a product without one (phones, computers and the wall tablet, SH3-23). */
  photo?: ScanCardPhoto;
  /** Under the Remember switch. */
  rememberNote?: string;
  /** The Add to list button is not offered (no list could be chosen). */
  listDisabled?: boolean;
};

const BIG = 'inline-flex min-h-16 flex-1 items-center justify-center gap-2 rounded-xl border-2 px-3 text-lg font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60';
const primary = (on: boolean) => (on ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card text-foreground');

/** The scan card. */
export function ScanCard(props: ScanCardProps) {
  const { draft, onChange, highlighted, aisles, match, listName, busy, onPantry, onList, onSkip, photo, rememberNote, listDisabled } = props;
  const id = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const [touched, setTouched] = useState(false);
  const problem = cardProblem(draft);
  // The last action's own problem (a use-by day or a package count only Put in pantry checks), shown
  // until the card is edited.
  const [actionProblem, setActionProblem] = useState<string | null>(null);
  const shownProblem = problem ?? actionProblem;
  const chips = expiryChips(draft.shelf);
  const facts = nutritionChips({ allergens: draft.allergens ?? [], nutriScore: draft.nutriScore });
  const hint = packageHint(draft);
  const [pickingDate, setPickingDate] = useState(false);
  // A new card is brought on screen (on a phone it opens below the camera; on a wide screen it is
  // already in view and nothing moves). A product nobody knows: the name is the one thing to type
  // (the keyboard's mic works there).
  useEffect(() => {
    sectionRef.current?.scrollIntoView?.({ block: 'nearest' });
    if (draft.source === 'unknown') nameRef.current?.focus({ preventScroll: true });
  }, [draft.barcode, draft.source]);
  const pickedFile = photo?.file ?? null;
  const preview = useMemo(() => (pickedFile ? URL.createObjectURL(pickedFile) : null), [pickedFile]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const shownPhoto = preview ?? draft.photo;

  const act = (run: () => void, action: CardAction) => {
    if (busy) return;
    const blocked = cardProblem(draft, action);
    setActionProblem(blocked);
    if (blocked) {
      setTouched(true);
      // The name is what is missing: type it there. Otherwise the line says what to check.
      if (blocked === problem) nameRef.current?.focus();
      return;
    }
    run();
  };
  // While its action is being prepared and sent (a photo shrinking or uploading, the list being
  // resolved) the card is read-only: the host has taken the card as it was at the tap, so an edit
  // now would show on screen and never be sent.
  const edit = (next: ScanCardDraft) => {
    if (busy) return;
    setActionProblem(null);
    onChange(next);
  };
  const setExpiry = (expiry: ExpiryChoice) => edit({ ...draft, expiry });
  const asking = match.kind === 'ask';

  return (
    <section ref={sectionRef} aria-label={`Scanned product ${draft.name || draft.barcode}`} className="space-y-3 rounded-xl border-2 border-primary/40 bg-card p-3" data-testid="scan-card">
      <div className="flex items-start gap-3">
        <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border bg-muted">
          {shownPhoto ? (
            // eslint-disable-next-line @next/next/no-img-element -- a stored or Open Food Facts URL, or a local preview
            <img src={shownPhoto} alt="" className="h-full w-full object-cover" />
          ) : (
            <span aria-hidden className="flex h-full w-full items-center justify-center text-2xl font-semibold text-muted-foreground">{(draft.name.trim()[0] ?? '?').toUpperCase()}</span>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm text-muted-foreground" data-testid="scan-card-source">{SOURCE_COPY[draft.source]} · {draft.barcode}</p>
          <label htmlFor={`${id}-name`} className="sr-only">Product name</label>
          <Input
            id={`${id}-name`}
            ref={nameRef}
            value={draft.name}
            onChange={(event) => edit({ ...draft, name: event.target.value })}
            readOnly={busy}
            aria-readonly={busy || undefined}
            onBlur={() => setTouched(true)}
            placeholder="Product name (say it or type it)"
            aria-invalid={touched && Boolean(problem)}
            aria-describedby={touched && shownProblem ? `${id}-name-problem` : undefined}
            maxLength={120}
            enterKeyHint="done"
            className="min-h-12 text-lg font-medium"
            data-testid="scan-card-name"
          />
          {touched && shownProblem && <p id={`${id}-name-problem`} role="alert" className="text-sm text-destructive" data-testid="scan-card-problem">{shownProblem}</p>}
          {(draft.brand || facts.length > 0) && (
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
              {draft.brand && <span>{draft.brand}</span>}
              <NutritionChips chips={facts} />
            </div>
          )}
        </div>
      </div>

      {asking ? (
        <div className="space-y-2 rounded-lg border border-warning/60 p-2" data-testid="scan-card-match">
          <p className="font-medium">{match.line}</p>
          <div className="flex gap-2">
            <button type="button" className={cn(BIG, primary(true))} disabled={busy} onClick={() => act(() => onList('merge'), 'list')}>
              +{draft.quantity} to {match.name}
            </button>
            <button type="button" className={cn(BIG, primary(false))} disabled={busy} onClick={() => act(() => onList('new'), 'list')}>
              Add as a new item
            </button>
          </div>
        </div>
      ) : match.kind === 'same' ? (
        <p className="text-sm font-medium" data-testid="scan-card-match">{match.line}</p>
      ) : null}

      <div className="flex gap-2" role="group" aria-label="What to do with it">
        <button type="button" className={cn(BIG, primary(highlighted === 'pantry'))} disabled={busy} onClick={() => act(onPantry, 'pantry')} data-testid="scan-card-pantry">
          <PackagePlus aria-hidden className="h-6 w-6" /> Put in pantry
        </button>
        {!asking && (
          <button type="button" className={cn(BIG, primary(highlighted === 'list'))} disabled={busy || listDisabled} onClick={() => act(() => onList(), 'list')} data-testid="scan-card-list">
            <ListPlus aria-hidden className="h-6 w-6" /> Add to list
          </button>
        )}
        <button type="button" className={cn(BIG, 'max-w-32 border-border bg-background text-foreground')} disabled={busy} onClick={onSkip} data-testid="scan-card-skip">
          <X aria-hidden className="h-6 w-6" /> Skip
        </button>
      </div>
      {listName && <p className="text-sm text-muted-foreground">Add to list puts it on <span className="font-medium text-foreground">{listName}</span>.</p>}

      <div role="radiogroup" aria-label="Where it goes" className="grid grid-cols-3 gap-2">
        {CARD_SHELVES.map((shelf) => (
          <button
            key={shelf}
            type="button"
            role="radio"
            aria-checked={draft.shelf === shelf}
            disabled={busy}
            onClick={() => { setPickingDate(false); edit(withShelf(draft, shelf)); }}
            className={cn('min-h-12 rounded-xl border-2 px-2 text-base font-medium', draft.shelf === shelf ? 'border-primary bg-primary/10' : 'border-border bg-background')}
            data-testid={`scan-card-shelf-${shelf.toLowerCase()}`}
          >
            {shelf}
          </button>
        ))}
      </div>

      {chips.length > 0 && (
        <div className="space-y-2" data-testid="scan-card-expiry">
          <div role="radiogroup" aria-label="Use by" className="flex flex-wrap gap-2">
            {chips.map((chip) => {
              const selected = pickingDate ? chip.id === 'date' : chipOf(draft.expiry) === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busy}
                  onClick={() => {
                    setPickingDate(chip.id === 'date');
                    if (chip.id === 'd3') setExpiry({ kind: 'days', days: 3 });
                    else if (chip.id === 'w1') setExpiry({ kind: 'days', days: 7 });
                    else if (chip.id === 'm1') setExpiry({ kind: 'month' });
                    else if (chip.id === 'none') setExpiry({ kind: 'none' });
                  }}
                  className={cn('min-h-12 rounded-full border-2 px-4 text-base', selected ? 'border-primary bg-primary/10 font-medium' : 'border-border bg-background')}
                >
                  {chip.label}
                </button>
              );
            })}
          </div>
          {pickingDate && (
            <Input
              type="date"
              aria-label="Use-by date"
              value={draft.expiry.kind === 'date' ? draft.expiry.date : ''}
              onChange={(event) => setExpiry(event.target.value ? { kind: 'date', date: event.target.value } : { kind: 'none' })}
              disabled={busy}
              className="min-h-12 max-w-56 text-base"
            />
          )}
        </div>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <span className="block text-sm text-muted-foreground" id={`${id}-qty`}>How many</span>
          <div className="flex items-center gap-1" role="group" aria-labelledby={`${id}-qty`}>
            <button type="button" aria-label="One fewer" className="inline-flex h-12 w-12 items-center justify-center rounded-xl border-2 border-border disabled:opacity-50" disabled={busy || draft.quantity <= 1} onClick={() => edit(withQuantity(draft, draft.quantity - 1))}>
              <Minus aria-hidden className="h-5 w-5" />
            </button>
            <output aria-live="polite" className="w-10 text-center text-xl font-semibold" data-testid="scan-card-quantity">{draft.quantity}</output>
            <button type="button" aria-label="One more" className="inline-flex h-12 w-12 items-center justify-center rounded-xl border-2 border-border disabled:opacity-50" disabled={busy} onClick={() => edit(withQuantity(draft, draft.quantity + 1))}>
              <Plus aria-hidden className="h-5 w-5" />
            </button>
          </div>
        </div>
        <div className="min-w-40 flex-1 space-y-1">
          <label htmlFor={`${id}-package`} className="block text-sm text-muted-foreground">Package (one of them)</label>
          <Input
            id={`${id}-package`}
            value={draft.packageText}
            onChange={(event) => edit({ ...draft, packageText: event.target.value })}
            disabled={busy}
            placeholder="e.g. 1 gal, 6 x 330 ml"
            maxLength={80}
            className="min-h-12 text-base"
            data-testid="scan-card-package"
          />
          {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        </div>
        {aisles.length > 0 && (
          <div className="min-w-36 space-y-1">
            <label htmlFor={`${id}-aisle`} className="block text-sm text-muted-foreground">Aisle</label>
            <select
              id={`${id}-aisle`}
              value={draft.aisle ?? ''}
              onChange={(event) => edit({ ...draft, aisle: event.target.value || null })}
              disabled={busy}
              className="min-h-12 w-full rounded-md border border-input bg-background px-3 text-base"
              data-testid="scan-card-aisle"
            >
              <option value="">Not set</option>
              {draft.aisle && !aisles.includes(draft.aisle) && <option value={draft.aisle}>{draft.aisle}</option>}
              {aisles.map((aisle) => <option key={aisle} value={aisle}>{aisle}</option>)}
            </select>
          </div>
        )}
      </div>

      {draft.source !== 'library' && (
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-12 flex-1 items-center gap-3 text-base">
            <Switch checked={draft.remember} disabled={busy} onCheckedChange={(remember) => edit({ ...draft, remember })} aria-label="Remember this barcode" data-testid="scan-card-remember" />
            <span>
              Remember this barcode
              {rememberNote && <span className="block text-xs text-muted-foreground">{rememberNote}</span>}
            </span>
          </label>
          {photo && draft.remember && !draft.photo && <PhotoPicker photo={photo} disabled={busy} />}
        </div>
      )}
    </section>
  );
}

/**
 * "Add photo" on phones and computers ("Take photo" on the wall tablet): a camera on touch
 * devices (the rear one unless the host says otherwise), a file elsewhere. The picked photo shows
 * in the card's picture at once (a preview of the file on this device).
 */
function PhotoPicker({ photo, disabled }: { photo: ScanCardPhoto; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        ref={input}
        type="file"
        accept="image/*"
        capture={photo.capture ?? 'environment'}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        disabled={disabled}
        onChange={(event) => { photo.onFile(event.target.files?.[0] ?? null); event.target.value = ''; }}
        data-testid="scan-card-photo-input"
      />
      {photo.file ? (
        <button type="button" className="inline-flex min-h-12 items-center gap-2 rounded-xl border-2 border-border px-3 disabled:opacity-60" disabled={disabled} onClick={() => photo.onFile(null)} data-testid="scan-card-photo-remove">
          <X aria-hidden className="h-5 w-5" /> Remove photo
        </button>
      ) : (
        <button type="button" className="inline-flex min-h-12 items-center gap-2 rounded-xl border-2 border-border px-3 disabled:opacity-60" disabled={disabled} onClick={() => input.current?.click()} data-testid="scan-card-photo-take">
          <Camera aria-hidden className="h-5 w-5" /> {photo.label ?? 'Add photo (optional)'}
        </button>
      )}
      {photo.error && <p className="text-sm text-destructive">{photo.error}</p>}
    </div>
  );
}
