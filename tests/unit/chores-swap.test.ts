import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { SWAP_REFUSED, isUpForGrabs, maySwapAsMember, maySwapAway, openSwapOffers, readSwapOffer, swapAssignee, swapTargets } from '../../src/lib/chores/swap';
import type { ChoreRecord } from '../../src/lib/chores/dates';
import { earnsPoints } from '../../functions/src/shared/chore-points';

const chore = (id: string, fields: Partial<ChoreRecord> = {}) => ({ id, task: id, dueDate: '', originalDueDate: '2026-11-27', isCompleted: false, ...fields } as ChoreRecord);

describe('up for grabs and swaps (CH-31)', () => {
  it('a chore with no assignee is up for grabs', () => {
    assert.equal(isUpForGrabs(chore('a', { assignedToUid: '' })), true);
    assert.equal(isUpForGrabs(chore('a', {})), true);
    assert.equal(isUpForGrabs(chore('a', { assignedToUid: 'u1' })), false);
    assert.equal(isUpForGrabs(chore('a', { assignedToEmail: 'old@example.test' })), false);
  });

  it('offers only your own open chores, for housemates\' open chores (no kid profiles), soonest first', () => {
    assert.equal(maySwapAway(chore('a', { assignedToUid: 'me' }), 'me'), true);
    assert.equal(maySwapAway(chore('a', { assignedToUid: 'me', isCompleted: true }), 'me'), false);
    assert.equal(maySwapAway(chore('a', { assignedToUid: 'you' }), 'me'), false);
    const targets = swapTargets([
      chore('later', { assignedToUid: 'you', originalDueDate: '2026-11-29' }),
      chore('soon', { assignedToUid: 'you', originalDueDate: '2026-11-28' }),
      chore('mine', { assignedToUid: 'me' }),
      chore('kid', { assignedToUid: 'kid_abcdefghijklmnopqrst' }),
      chore('grabs', { assignedToUid: '' }),
      chore('done', { assignedToUid: 'you', isCompleted: true }),
    ], 'me');
    assert.deepEqual(targets.map(target => target.id), ['soon', 'later']);
  });

  it('an Anyone chore earns points for whoever does it, except the person who added it (CH-20)', () => {
    const grabs = { sourceType: 'temporary', createdByUid: 'me', assignedToUid: '' };
    assert.equal(earnsPoints(grabs as never, 'you'), true);
    assert.equal(earnsPoints(grabs as never, 'me'), false);
  });

  it('reads a stored offer and explains every refusal', () => {
    const stored = { fromUid: 'a', toUid: 'b', fromChoreId: 'x', toChoreId: 'y', status: 'pending', createdAt: '2026-11-27T00:00:00.000Z', expiresAt: '2026-11-30T00:00:00.000Z', fromTask: 'Dishes', toTask: 'Bins' };
    assert.equal(readSwapOffer(stored)?.status, 'pending');
    assert.equal(readSwapOffer({ ...stored, status: 'weird' }), null);
    assert.equal(readSwapOffer({ ...stored, toUid: undefined }), null);
    for (const reason of ['missing', 'not-yours', 'not-theirs', 'same-person', 'kid-profile', 'done', 'not-member', 'too-many', 'not-for-you', 'answered', 'expired', 'changed']) {
      assert.ok(SWAP_REFUSED[reason], reason);
    }
  });

  it('keeps the swap rules server-only and the deep link a plain link', () => {
    const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.match(rules, /match \/chore-swaps\/\{offerId\} \{[\s\S]*?allow write: if false;/);
    const server = readFileSync(resolve(process.cwd(), 'src/lib/server/chore-swap.ts'), 'utf8');
    assert.match(server, /deepLink: `\/chores\?swap=\$\{offerId\}`/);
  });

  it('who may take part: approved accounts that may tick chores, guests while their pass runs (same clock as the caller)', () => {
    const now = Date.parse('2026-11-27T18:00:00Z');
    const until = new Date(now + 60 * 60 * 1000).toISOString();
    assert.equal(maySwapAsMember({ role: 'member', status: 'active' }, now), true);
    assert.equal(maySwapAsMember({ role: 'child', status: 'active' }, now), true);
    assert.equal(maySwapAsMember({ role: 'guest', status: 'active', accessUntil: until, permissions: { 'chores.complete': true } }, now), true);
    assert.equal(maySwapAsMember({ role: 'guest', status: 'active', accessUntil: until, permissions: { 'chores.complete': true } }, now + 2 * 60 * 60 * 1000), false, 'pass ended');
    assert.equal(maySwapAsMember({ role: 'guest', status: 'active', accessUntil: until }, now), false, 'a guest cannot tick chores by default');
    assert.equal(maySwapAsMember({ role: 'member', status: 'active', permissions: { 'chores.complete': false } }, now), false);
    assert.equal(maySwapAsMember({ role: 'child', status: 'active', kind: 'identity' }, now), false, 'kid profile');
    assert.equal(maySwapAsMember({ role: 'newuser', status: 'pending' }, now), false);
    assert.equal(maySwapAsMember({ role: 'member', status: 'deleting' }, now), false);
    assert.equal(maySwapAsMember(null, now), false);
  });

  it('whose a chore is follows the shared assignee rule: email-only records count, a contradicted uid does not', () => {
    const people = [{ uid: 'sam', email: 'sam@example.test' }, { uid: 'ada', email: 'ada@example.test' }, { uid: 'max', email: null }];
    assert.equal(swapAssignee({ assignedToUid: 'sam' }, people), 'sam');
    assert.equal(swapAssignee({ assignedToEmail: 'SAM@example.test' }, people), 'sam');
    assert.equal(swapAssignee({ assignedToUid: 'sam', assignedToEmail: 'ada@example.test' }, people), 'ada');
    assert.equal(swapAssignee({ assignedToUid: 'sam', assignedToEmail: 'gone@example.test' }, people), null);
    assert.equal(swapAssignee({ assignedToUid: 'max', assignedToEmail: 'max@example.test' }, people), 'max', 'email unknown to the reader: the uid decides');
    assert.equal(swapAssignee({ assignedToUid: 'left' }, people), null);
    assert.equal(swapAssignee({ assignedToUid: '' }, people), null);
  });

  it('open offers are pending and not expired', () => {
    const offers = [
      { id: 'a', status: 'pending' as const, expiresAt: '2026-11-30T00:00:00.000Z' },
      { id: 'b', status: 'pending' as const, expiresAt: '2026-11-26T00:00:00.000Z' },
      { id: 'c', status: 'declined' as const, expiresAt: '2026-11-30T00:00:00.000Z' },
    ];
    assert.deepEqual(openSwapOffers(offers, '2026-11-27T00:00:00.000Z').map(offer => offer.id), ['a']);
  });

  it('the page lists your open offers so a sent one can be withdrawn, and only accepting needs chores.complete', () => {
    const page = readFileSync(resolve(process.cwd(), 'src/components/chore-chart-client.tsx'), 'utf8');
    assert.match(page, /<SwapOffersList offers=\{swapOffers\}/);
    assert.match(page, /listSwapsOnServer\(/);
    const actions = readFileSync(resolve(process.cwd(), 'src/app/chores/actions.ts'), 'utf8');
    assert.match(actions, /input\?\.answer === 'accept' \? 'chores\.complete' : undefined/);
    assert.match(actions, /export async function listChoreSwaps/);
  });
});
