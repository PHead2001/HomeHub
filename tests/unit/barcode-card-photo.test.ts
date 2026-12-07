import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createCardPhoto, type CardPhotoState, type ShrinkPhoto } from '../../src/lib/barcode/card-photo';

const photo = (name: string) => ({ name }) as unknown as File;

/** A shrink step the test finishes by hand. */
function manualShrink() {
  const waiting: Array<{ picked: File; finish: (ok: boolean) => void }> = [];
  const shrink: ShrinkPhoto = (picked) => new Promise((resolve) => {
    waiting.push({ picked, finish: (ok) => resolve(ok ? { ok: true, file: photo(`small-${(picked as unknown as { name: string }).name}`) } : { ok: false, error: 'too big' }) });
  });
  return { shrink, waiting };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the scan card photo, scoped to its card (SH3-23)', () => {
  test('an action waits for the photo still being shrunk for its card', async () => {
    const states: CardPhotoState[] = [];
    const cardPhoto = createCardPhoto((state) => states.push(state));
    const { shrink, waiting } = manualShrink();
    cardPhoto.next();
    const card = cardPhoto.current();
    void cardPhoto.pick(photo('a'), shrink);
    let got: File | null | undefined;
    void cardPhoto.forCard(card).then((file) => { got = file; });
    await flush();
    assert.equal(got, undefined, 'the action is still waiting');
    waiting[0].finish(true);
    await flush();
    assert.equal((got as unknown as { name: string }).name, 'small-a');
    assert.equal((states.at(-1)?.file as unknown as { name: string }).name, 'small-a');
  });

  test('a photo finished after its card closed is dropped, never put on the next card', async () => {
    let state: CardPhotoState | null = null;
    const cardPhoto = createCardPhoto((next) => { state = next; });
    const { shrink, waiting } = manualShrink();
    cardPhoto.next();
    const first = cardPhoto.current();
    void cardPhoto.pick(photo('a'), shrink);
    // Skipped (or the next product's card opened) before the shrink finished.
    cardPhoto.next();
    const second = cardPhoto.current();
    waiting[0].finish(true);
    await flush();
    assert.equal(state!.file, null);
    assert.equal(await cardPhoto.forCard(second), null);
    assert.equal(await cardPhoto.forCard(first), null);
  });

  test('an action on a card that closed meanwhile gets no photo', async () => {
    const cardPhoto = createCardPhoto(() => undefined);
    const { shrink, waiting } = manualShrink();
    cardPhoto.next();
    const card = cardPhoto.current();
    void cardPhoto.pick(photo('a'), shrink);
    const pending = cardPhoto.forCard(card);
    cardPhoto.next();
    waiting[0].finish(true);
    assert.equal(await pending, null);
  });

  test('a later pick on the same card wins; a failed shrink shows its error and keeps no photo', async () => {
    let state: CardPhotoState | null = null;
    const cardPhoto = createCardPhoto((next) => { state = next; });
    const { shrink, waiting } = manualShrink();
    cardPhoto.next();
    const card = cardPhoto.current();
    void cardPhoto.pick(photo('a'), shrink);
    void cardPhoto.pick(photo('b'), shrink);
    waiting[1].finish(true);
    waiting[0].finish(true);
    await flush();
    assert.equal((await cardPhoto.forCard(card) as unknown as { name: string }).name, 'small-b');
    void cardPhoto.pick(photo('c'), shrink);
    waiting[2].finish(false);
    await flush();
    assert.deepEqual(state, { file: null, error: 'too big', processing: false });
    assert.equal(await cardPhoto.forCard(card), null);
  });

  test('clearing the photo drops it, and a shrink that throws reads as an error', async () => {
    let state: CardPhotoState | null = null;
    const cardPhoto = createCardPhoto((next) => { state = next; });
    cardPhoto.next();
    const card = cardPhoto.current();
    await cardPhoto.pick(photo('a'), async (picked) => ({ ok: true, file: picked }));
    assert.ok(await cardPhoto.forCard(card));
    await cardPhoto.pick(null, async (picked) => ({ ok: true, file: picked }));
    assert.equal(await cardPhoto.forCard(card), null);
    await cardPhoto.pick(photo('x'), async () => { throw new Error('decode'); });
    assert.equal(state!.file, null);
    assert.ok(state!.error);
  });
});
