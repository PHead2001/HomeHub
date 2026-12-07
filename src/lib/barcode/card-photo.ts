/**
 * The optional photo on a scan card (SH3-23), scoped to the card it was picked on. Shrinking a
 * picked photo takes a moment; meanwhile the card can be confirmed, skipped or replaced by the
 * next scan's card. So:
 * - every card is a new scope (`next()`, also called when a card closes): a photo still being
 *   shrunk for a card that has closed is dropped, never shown on (or remembered with) the next card;
 * - a card's action waits for the photo still being shrunk for it (`forCard`), so a photo picked
 *   just before the tap goes with it;
 * - a later pick on the same card wins over an earlier one still being shrunk.
 * No React here: the screens give it their state setter (`onChange`). Unit tested in
 * tests/unit/barcode-card-photo.test.ts.
 */
export type CardPhotoState = { file: File | null; error: string | null; processing: boolean };

export const NO_CARD_PHOTO: CardPhotoState = { file: null, error: null, processing: false };

export type ShrinkPhoto = (file: File) => Promise<{ ok: true; file: File } | { ok: false; error: string }>;

export type CardPhoto = {
  /** A card opened or closed: a new scope, with no photo. */
  next(): void;
  /** The scope of the card on screen now (taken when its action starts). */
  current(): number;
  /** A photo picked (or cleared, null) on the card on screen now. */
  pick(picked: File | null, shrink: ShrinkPhoto): Promise<void>;
  /** The photo of card `scope` for its action, waiting for one still being shrunk; null once that card is gone. */
  forCard(scope: number): Promise<File | null>;
};

export function createCardPhoto(onChange: (state: CardPhotoState) => void): CardPhoto {
  let scope = 0;
  let file: File | null = null;
  let job: { scope: number; done: Promise<void> } | null = null;

  return {
    next() {
      scope += 1;
      file = null;
      job = null;
      onChange(NO_CARD_PHOTO);
    },
    current: () => scope,
    async pick(picked, shrink) {
      const mine = scope;
      if (!picked) {
        file = null;
        job = null;
        onChange(NO_CARD_PHOTO);
        return;
      }
      onChange({ file, error: null, processing: true });
      let resolveDone: () => void = () => undefined;
      const done = new Promise<void>((resolve) => { resolveDone = resolve; });
      const entry = { scope: mine, done };
      job = entry;
      try {
        const result = await shrink(picked).catch(() => ({ ok: false as const, error: 'That photo could not be read. Try another.' }));
        // Its card closed, or a later pick replaced it: dropped.
        if (scope !== mine || job !== entry) return;
        job = null;
        if (result.ok) {
          file = result.file;
          onChange({ file, error: null, processing: false });
        } else {
          file = null;
          onChange({ file: null, error: result.error, processing: false });
        }
      } finally {
        resolveDone();
      }
    },
    async forCard(card) {
      while (job && job.scope === card && scope === card) await job.done;
      return scope === card ? file : null;
    },
  };
}
