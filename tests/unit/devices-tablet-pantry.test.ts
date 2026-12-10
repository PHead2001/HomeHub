import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  CARDS_UP_TO,
  PANTRY_LAYOUT_KEY,
  TABLET_SHELVES,
  defaultPantryLayout,
  isRunningLow,
  matchesSearch,
  pantryEditChanged,
  pantryEditChanges,
  pantryEditDraft,
  pantryShelves,
  pantrySummary,
  pantryTargetOf,
  readPantryLayout,
  rememberPantryLayout,
  tabletPantryProducts,
} from '../../src/lib/devices/tablet-pantry';
import { pathOfView, viewOfPath } from '../../src/lib/devices/start-page';
import { DEFAULT_FACE_REMEMBER_SEC, FACE_REMEMBER_OPTIONS, activeFace, rememberFace } from '../../src/lib/devices/face-memory';
import { initialShellState, nextShellDeadline, shellReducer, shellTimersFrom } from '../../src/lib/devices/shell-state';
import { defaultDeviceSettings, readDeviceSettings, validateDevicePatch } from '../../src/lib/devices/settings';
import { DEVICE_ACTION_POLICY, UNDO_OF, UNDO_PROVEN, requiredLevel } from '../../src/lib/devices/action-policy';
import { queueAllowed } from '../../src/lib/devices/offline-queue';
import { PANTRY_PIN_CAPABILITIES, SENDABLE_CAPABILITIES, UNDO_CAPABILITY_OF, choreAnswerMeaning, queuedFollowUp, queuedSendResult } from '../../src/lib/devices/device-action-answers';

// The pantry on a wall tablet (docs/modules/devices/README.md, "The pantry on the tablet";
// SH3-1, SH3-9, HP3-34) and the per-tablet face window with Switch (OD-9a).

const TZ = 'America/Chicago';
const TODAY = '2026-12-08';
const doc = (id: string, fields: Record<string, unknown>) => ({ id, packages: 1, unit: 'items', location: 'Pantry', expiryDate: null, ...fields });

const DOCS = [
  doc('milk-1', { name: 'Milk', location: 'Fridge', packages: 1, expiryDate: '2026-12-09' }),
  doc('milk-2', { name: 'Milk', location: 'Fridge', packages: 2, expiryDate: '2026-12-20' }),
  doc('yogurt', { name: 'Yogurt', location: 'Fridge', packages: 4, expiryDate: '2026-12-07' }),
  doc('peas', { name: 'Peas', location: 'Freezer', packages: 1, expiryDate: null }),
  doc('rice', { name: 'Rice', location: 'Pantry', packages: 3, expiryDate: '2027-06-01' }),
  doc('creme', { name: 'Crème fraîche', location: 'Fridge', packages: 1, expiryDate: '2026-12-30' }),
  doc('gone', { name: 'Beans', location: 'Pantry', packages: 0 }),
];

describe('the tablet pantry view (SH3-1)', () => {
  const products = tabletPantryProducts(DOCS, TZ);

  it('one product per name and shelf; used-up batches are hidden', () => {
    assert.deepEqual(products.map((p) => p.name).sort(), ['Crème fraîche', 'Milk', 'Peas', 'Rice', 'Yogurt']);
    assert.equal(products.find((p) => p.name === 'Milk')!.totalPackages, 3);
  });

  it('three shelves, Fridge first; each soonest expiry first, undated last', () => {
    assert.deepEqual(TABLET_SHELVES, ['Fridge', 'Freezer', 'Pantry']);
    const shelves = pantryShelves(products, { today: TODAY, timeZone: TZ });
    assert.deepEqual(shelves.Fridge.map((p) => p.name), ['Yogurt', 'Milk', 'Crème fraîche']);
    assert.deepEqual(shelves.Freezer.map((p) => p.name), ['Peas']);
    assert.deepEqual(shelves.Pantry.map((p) => p.name), ['Rice']);
  });

  it('summary: in stock, use soon (expired or within three days), running low (one package or less)', () => {
    assert.deepEqual(pantrySummary(products, TODAY, TZ), { inStock: 5, useSoon: 2, runningLow: 2 });
    assert.equal(isRunningLow(products.find((p) => p.name === 'Milk')!), false);
    assert.equal(isRunningLow(products.find((p) => p.name === 'Peas')!), true);
  });

  it('the summary chips filter, and search ignores case and accents', () => {
    const soon = pantryShelves(products, { today: TODAY, timeZone: TZ, filter: 'soon' });
    assert.deepEqual([...soon.Fridge, ...soon.Freezer, ...soon.Pantry].map((p) => p.name), ['Yogurt', 'Milk']);
    const low = pantryShelves(products, { today: TODAY, timeZone: TZ, filter: 'low' });
    assert.deepEqual([...low.Fridge, ...low.Freezer, ...low.Pantry].map((p) => p.name), ['Crème fraîche', 'Peas']);
    const found = pantryShelves(products, { today: TODAY, timeZone: TZ, query: 'CREME' });
    assert.deepEqual(found.Fridge.map((p) => p.name), ['Crème fraîche']);
    assert.equal(matchesSearch('Crème fraîche', 'fra cre'), true);
    assert.equal(matchesSearch('Milk', 'oat'), false);
  });

  it('a chip or link names a batch: its product and that batch, or null once it is gone', () => {
    const target = pantryTargetOf(products, 'milk-2');
    assert.equal(target?.product.name, 'Milk');
    assert.equal(target?.batch.id, 'milk-2');
    assert.equal(pantryTargetOf(products, 'gone'), null);
    assert.equal(pantryTargetOf(products, undefined), null);
  });

  it('cards up to 30 products, a compact list above; a choice is kept on this tablet', () => {
    assert.equal(defaultPantryLayout(CARDS_UP_TO), 'cards');
    assert.equal(defaultPantryLayout(CARDS_UP_TO + 1), 'list');
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    assert.equal(readPantryLayout(storage), null);
    rememberPantryLayout(storage, 'list');
    assert.equal(store.get(PANTRY_LAYOUT_KEY), 'list');
    assert.equal(readPantryLayout(storage), 'list');
    store.set(PANTRY_LAYOUT_KEY, 'grid');
    assert.equal(readPantryLayout(storage), null);
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    assert.equal(readPantryLayout(blocked), null);
    assert.doesNotThrow(() => rememberPantryLayout(blocked, 'cards'));
  });
});

describe('Correct on the tablet sends only what was changed, on the batch it opened (Codex #349)', () => {
  it('compares with the values the form opened with, never the live batch', () => {
    const base = pantryEditDraft('Milk', { packages: 2, expiryDate: '2026-12-10' });
    assert.deepEqual(base, { name: 'Milk', packages: '2', expiry: '2026-12-10' });
    // Another member used one meanwhile (the batch now holds 1); only the expiry was edited.
    assert.deepEqual(pantryEditChanges(base, { ...base, expiry: '2026-12-20' }), { expiryDate: '2026-12-20' });
    assert.deepEqual(pantryEditChanges(base, { ...base, expiry: '' }), { expiryDate: null });
    assert.deepEqual(pantryEditChanges(base, { ...base, name: ' Oat milk ', packages: '5' }), { name: 'Oat milk', packages: 5 });
    assert.deepEqual(pantryEditChanges(base, { ...base, name: 'Milk ' }), {});
    assert.equal(pantryEditChanged(base, base), false);
    assert.equal(pantryEditChanged(base, { ...base, packages: '3' }), true);
  });

  it('the form keeps the batch id it opened with and shows "used up or removed" instead of another batch', () => {
    const view = readFileSync('src/components/devices/tablet-pantry.tsx', 'utf8');
    assert.match(view, /setEditOf\(\{ key: targetKey, batchId: found\.batch\.id, base \}\)/);
    assert.match(view, /const editTarget = editBase \? pantryTargetOf\(products, editBase\.batchId\) : null;/);
    assert.match(view, /const changes = pantryEditChanges\(editBase\.base, draft\);/);
    assert.match(view, /data-testid="tablet-pantry-edit-gone"/);
  });

  it('Restock one in the sheet adds to the batch the sheet shows; the card\'s +1 keeps the soonest batch', () => {
    const view = readFileSync('src/components/devices/tablet-pantry.tsx', 'utf8');
    assert.match(view, /faceThen\(\(\) => actions\.addOne\(product, batch\)\)/);
    assert.match(view, /const batch = shown \?\? \(plan \? /);
    assert.match(view, /onClick=\{\(\) => void actions\.addOne\(product\)\}/);
  });
});

describe('the pantry address on a tablet (HP3-34)', () => {
  it('the dashboard link opens the pantry view; an item link round-trips', () => {
    assert.deepEqual(viewOfPath('/shopping?tab=pantry'), { kind: 'section', section: 'shopping', pantry: true });
    assert.deepEqual(viewOfPath('/shopping?tab=pantry&item=milk-2'), { kind: 'section', section: 'shopping', pantry: true, itemId: 'milk-2' });
    assert.equal(pathOfView({ kind: 'section', section: 'shopping', pantry: true }), '/shopping?tab=pantry');
    assert.equal(pathOfView({ kind: 'section', section: 'shopping', pantry: true, itemId: 'a b' }), '/shopping?tab=pantry&item=a%20b');
    assert.deepEqual(viewOfPath(pathOfView({ kind: 'section', section: 'shopping', pantry: true, itemId: 'milk-2' })), { kind: 'section', section: 'shopping', pantry: true, itemId: 'milk-2' });
    // A list address is unchanged.
    assert.deepEqual(viewOfPath('/shopping?list=weekly'), { kind: 'section', section: 'shopping', listId: 'weekly' });
  });
});

describe('the per-tablet face window and Switch (OD-9a)', () => {
  const T0 = Date.parse('2026-12-08T15:00:00Z');

  it('options: every action, 30 s, 1, 2 (default) or 5 minutes', () => {
    assert.deepEqual([...FACE_REMEMBER_OPTIONS], [0, 30, 60, 120, 300]);
    assert.equal(DEFAULT_FACE_REMEMBER_SEC, 120);
    assert.equal(defaultDeviceSettings('Kitchen tablet', 'Kitchen').idle.faceRememberSec, 120);
  });

  it('a window of 0 never reuses a face, busy or not; others expire on their own window', () => {
    const face = rememberFace('mia', T0);
    assert.equal(activeFace(face, T0, false, 0), null);
    assert.equal(activeFace(face, T0, true, 0), null);
    assert.equal(activeFace(face, T0 + 29_999, false, 30_000), face);
    assert.equal(activeFace(face, T0 + 30_000, false, 30_000), null);
    assert.equal(activeFace(face, T0 + 299_999, false, 300_000), face);
  });

  it('the shell forgets the face on its own window and sets its deadline from it', () => {
    const timers = shellTimersFrom({ homeAfterSec: 600, ambientAfterSec: 1200, faceRememberSec: 30 });
    assert.equal(timers.faceMemoryMs, 30_000);
    let { state } = shellReducer(initialShellState(T0), { type: 'pick', memberUid: 'mia', now: T0 }, timers);
    assert.equal(nextShellDeadline(state, timers), T0 + 30_000);
    ({ state } = shellReducer(state, { type: 'tick', now: T0 + 30_000, busy: false }, timers));
    assert.equal(state.face, null);
    assert.equal(shellTimersFrom({ homeAfterSec: 120, ambientAfterSec: 600 }).faceMemoryMs, 120_000);
  });

  it('entering the ambient screen forgets the person and ends a PIN unlock', () => {
    const timers = shellTimersFrom({ homeAfterSec: 120, ambientAfterSec: 600, faceRememberSec: 300 });
    let state = initialShellState(T0);
    ({ state } = shellReducer(state, { type: 'tick', now: T0 + 120_000, busy: false }, timers));
    // Someone was picked on the start page after the idle return, then nobody touched the tablet.
    ({ state } = shellReducer(state, { type: 'pick', memberUid: 'mia', now: T0 + 400_000 }, timers));
    ({ state } = shellReducer(state, { type: 'pin-verified', memberUid: 'mia', sessionId: 's1', now: T0 + 400_000 }, timers));
    const result = shellReducer({ ...state, lastInputAt: T0 }, { type: 'tick', now: T0 + 600_000, busy: false }, timers);
    assert.equal(result.state.ambient, true);
    assert.equal(result.state.face, null);
    assert.equal(result.state.pin, null);
  });

  it('settings: a stored window is read, anything else is the default; an edit must be an option', () => {
    assert.equal(readDeviceSettings({ idle: { homeAfterSec: 120, ambientAfterSec: 600, faceRememberSec: 0 } }).idle.faceRememberSec, 0);
    assert.equal(readDeviceSettings({ idle: { homeAfterSec: 120, ambientAfterSec: 600, faceRememberSec: 45 } }).idle.faceRememberSec, 120);
    assert.equal(readDeviceSettings({}).idle.faceRememberSec, 120);
    const current = defaultDeviceSettings('Kitchen tablet', 'Kitchen');
    const ok = validateDevicePatch({ idle: { faceRememberSec: 300 } }, current, 'admin');
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.next.idle.faceRememberSec, 300);
    for (const bad of [45, -1, '60', null]) {
      const refused = validateDevicePatch({ idle: { faceRememberSec: bad } }, current, 'admin');
      assert.equal(refused.ok, false, String(bad));
      if (!refused.ok) assert.equal(refused.field, 'idle.faceRememberSec');
    }
  });

  it('Switch sits beside Done on the acting pill and asks "Who\'s here?" again', () => {
    const bar = readFileSync('src/components/devices/tablet-top-bar.tsx', 'utf8');
    assert.match(bar, /data-testid="tablet-switch"/);
    const shell = readFileSync('src/components/devices/tablet-shell.tsx', 'utf8');
    assert.match(shell, /activeFace\(shellRef\.current\.face, Date\.now\(\), isShellBusy\(\), timers\.faceMemoryMs\)/);
    assert.match(shell, /switchPerson/);
  });
});

describe('the pantry device actions (SH3-1, SH3-9)', () => {
  it('Out of this and Log as discarded are face actions with a proven Undo; they queue', () => {
    for (const capability of ['pantry.outOf', 'pantry.outOf.undo', 'pantry.discard', 'pantry.discard.undo'] as const) {
      assert.ok(UNDO_PROVEN.has(capability), capability);
      assert.ok(SENDABLE_CAPABILITIES.has(capability), capability);
      assert.equal(DEVICE_ACTION_POLICY[capability].section, 'shopping', capability);
      assert.deepEqual(DEVICE_ACTION_POLICY[capability].permissions, ['shopping.edit'], capability);
    }
    for (const actorRole of ['member', 'child'] as const) {
      assert.equal(requiredLevel('pantry.outOf', { pointsPin: 'everyone', actorRole }), 'face');
      assert.equal(queueAllowed('pantry.discard', { pointsPin: 'off', actorRole }), true);
    }
    assert.equal(UNDO_CAPABILITY_OF['pantry.outOf'], 'pantry.outOf.undo');
    assert.equal(UNDO_CAPABILITY_OF['pantry.discard'], 'pantry.discard.undo');
    assert.deepEqual(UNDO_OF['pantry.outOf.undo'], ['pantry.outOf']);
    assert.deepEqual(UNDO_OF['pantry.discard.undo'], ['pantry.discard']);
  });

  it('correct, move and delete need a PIN, have no Undo and never queue; delete needs shopping.delete', () => {
    for (const capability of PANTRY_PIN_CAPABILITIES) {
      assert.ok(SENDABLE_CAPABILITIES.has(capability), capability);
      assert.equal(requiredLevel(capability, { pointsPin: 'off', actorRole: 'member' }), 'pin', capability);
      assert.equal(queueAllowed(capability, { pointsPin: 'off', actorRole: 'member' }), false, capability);
      assert.equal(UNDO_CAPABILITY_OF[capability], undefined, capability);
    }
    assert.deepEqual(DEVICE_ACTION_POLICY['pantry.delete'].permissions, ['shopping.delete']);
    assert.deepEqual(DEVICE_ACTION_POLICY['pantry.edit'].permissions, ['shopping.edit']);
  });

  it('answers: Out of, thrown away, the PIN saves, and the no-ops in plain words', () => {
    const emptied = { result: { status: 'emptied', reason: 'used', name: 'Milk', batches: [], askAddToList: true } };
    assert.deepEqual(choreAnswerMeaning('pantry.outOf', emptied, 'Out of Milk'), { undoable: true, message: 'Out of Milk.' });
    assert.deepEqual(choreAnswerMeaning('pantry.discard', emptied, 'Tossed Milk'), { undoable: true, message: 'Logged Milk as thrown away.' });
    assert.deepEqual(choreAnswerMeaning('pantry.outOf', { result: { status: 'not_stocked', name: 'Milk' } }, 'x'), { undoable: false, notice: true, message: 'Milk is not in the pantry.' });
    assert.deepEqual(choreAnswerMeaning('pantry.edit', { result: { status: 'saved', itemId: 'a', name: 'Milk' } }, 'Saved Milk'), { undoable: false, message: 'Saved Milk.' });
    assert.deepEqual(choreAnswerMeaning('pantry.delete', { result: { status: 'gone' } }, 'Deleted Milk'), { undoable: false, notice: true, message: 'That was removed meanwhile.' });
    assert.deepEqual(choreAnswerMeaning('pantry.useUp', { result: { status: 'needs_phone', name: 'Rice' } }, 'Rice'), { undoable: false, notice: true, message: 'Rice needs a phone first: open it in the pantry there.' });
  });

  it('a queued Out of this: applied or dropped with a reason; it tells (never adds) when it was the last', () => {
    const emptied = { result: { status: 'emptied', reason: 'used', name: 'Milk', batches: [], askAddToList: true } };
    assert.deepEqual(queuedSendResult('pantry.outOf', { ok: true, data: emptied }), { ok: true });
    assert.equal(queuedSendResult('pantry.discard', { ok: true, data: { result: { status: 'not_stocked', name: 'Milk' } } }).ok, false);
    assert.deepEqual(queuedSendResult('pantry.outOf.undo', { ok: true, data: { status: 'undone' } }), { ok: true });
    assert.deepEqual(queuedSendResult('pantry.discard.undo', { ok: true, data: { status: 'changed_since' } }), { ok: false, code: 'changed_since' });
    assert.match(queuedFollowUp('pantry.outOf', { ok: true, data: emptied }) ?? '', /last Milk/);
    assert.equal(queuedFollowUp('pantry.discard', { ok: true, data: emptied }), null);
  });

  it('the pantry view writes only through device actions and reads through the caller\'s tablet listener', () => {
    const view = readFileSync('src/components/devices/tablet-pantry.tsx', 'utf8');
    assert.doesNotMatch(view, /\b(setDoc|updateDoc|addDoc|deleteDoc|runTransaction|writeBatch|onSnapshot|getDocs?)\b/);
    assert.doesNotMatch(view, /from 'firebase\/firestore'/);
    assert.doesNotMatch(view, /@\/app\//);
    for (const capability of ['pantry.useUp', 'pantry.restock', 'pantry.outOf', 'pantry.discard', 'shopping.add', 'pantry.edit', 'pantry.move', 'pantry.delete']) {
      assert.match(view, new RegExp(`runAction\\(\\{ capability: '${capability.replace('.', '\\.')}'`), capability);
    }
    // "What can I cook?" (SH3-24, OD-5) only opens the recipe dialog: the view itself sends no AI request.
    assert.match(view, /What can I cook\?/);
    assert.doesNotMatch(view, /capability: 'ai\./);
    assert.equal(DEVICE_ACTION_POLICY['ai.recipe'].levelClass, 'face');
    const recipe = readFileSync('src/components/devices/tablet-recipe.tsx', 'utf8');
    assert.doesNotMatch(recipe, /\b(setDoc|updateDoc|addDoc|deleteDoc|runTransaction|writeBatch|onSnapshot|getDocs?)\b/);
    assert.match(recipe, /capability: 'ai\.recipe'/);
    assert.match(recipe, /runAction\(\{ capability: 'shopping\.add'/);
  });
});
