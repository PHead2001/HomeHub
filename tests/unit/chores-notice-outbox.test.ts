import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import {
  MAX_ASSIGNMENT_NOTICE_TEMPLATES,
  OUTBOX_KEY,
  assignmentNoticeSources,
  OUTBOX_MAX_AGE_MS,
  dropAssignmentNotice,
  enqueueAssignmentNotice,
  flushAssignmentNotices,
  noticeRequestOutcome,
  readOutbox,
  resetOutboxMemory,
  type SendOutcome,
} from '../../src/lib/chores/notice-outbox';

// Audit 3 HH-06: "New chore assigned" requests outlive the page with an offline save.
const memoryStorage = () => {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, data };
};
const chore = (choreId: string) => ({ kind: 'chore' as const, choreId });

describe('assignment notice outbox', () => {
  beforeEach(resetOutboxMemory);
  test('a request is kept until the server answers it; "not synced yet" keeps it', async () => {
    const storage = memoryStorage();
    enqueueAssignmentNotice('alex', 'h1', chore('c1'), 1_000, storage);
    enqueueAssignmentNotice('alex', 'h1', chore('c1'), 2_000, storage);
    assert.equal(readOutbox(storage).length, 1, 'the same request is kept once');
    const sent: string[] = [];
    const retry = async (): Promise<SendOutcome> => { sent.push('retry'); return 'retry'; };
    assert.equal(await flushAssignmentNotices('alex', retry, 3_000, storage), 1);
    const done = async (householdId: string, source: { kind: string }): Promise<SendOutcome> => { sent.push(`${householdId}:${source.kind}`); return 'done'; };
    assert.equal(await flushAssignmentNotices('alex', done, 4_000, storage), 0);
    assert.deepEqual(sent, ['retry', 'h1:chore']);
  });

  test('only the signed-in person\'s requests are sent; old ones are dropped unsent', async () => {
    const storage = memoryStorage();
    enqueueAssignmentNotice('alex', 'h1', chore('mine'), 0, storage);
    enqueueAssignmentNotice('sam', 'h1', chore('theirs'), 0, storage);
    enqueueAssignmentNotice('alex', 'h1', chore('recent'), OUTBOX_MAX_AGE_MS, storage);
    const sent: string[] = [];
    const send = async (_h: string, source: { kind: string; choreId?: string }): Promise<SendOutcome> => { sent.push(source.choreId!); return 'done'; };
    await flushAssignmentNotices('alex', send, OUTBOX_MAX_AGE_MS + 1, storage);
    assert.deepEqual(sent, ['recent']);
    assert.deepEqual(readOutbox(storage).map((entry) => entry.uid), ['sam']);
  });

  test('a failed save drops its request; a throwing send keeps it; bad storage is ignored', async () => {
    const storage = memoryStorage();
    enqueueAssignmentNotice('alex', 'h1', chore('c1'), 0, storage);
    dropAssignmentNotice('h1', chore('c1'), storage);
    assert.equal(readOutbox(storage).length, 0);
    enqueueAssignmentNotice('alex', 'h1', chore('c2'), 0, storage);
    assert.equal(await flushAssignmentNotices('alex', async () => { throw new Error('network'); }, 1, storage), 1);
    resetOutboxMemory();
    storage.setItem(OUTBOX_KEY, '{not json');
    assert.deepEqual(readOutbox(storage), []);
    storage.setItem(OUTBOX_KEY, JSON.stringify([{ key: 'x' }, null, 3]));
    assert.deepEqual(readOutbox(storage), []);
    assert.equal(await flushAssignmentNotices('alex', async () => 'done', 1, null), 0);
  });

  test('flushes never overlap', async () => {
    const storage = memoryStorage();
    enqueueAssignmentNotice('alex', 'h1', chore('c1'), 0, storage);
    let active = 0;
    let most = 0;
    const send = async (): Promise<SendOutcome> => {
      active += 1; most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return 'retry';
    };
    await Promise.all([flushAssignmentNotices('alex', send, 1, storage), flushAssignmentNotices('alex', send, 1, storage)]);
    assert.equal(most, 1);
  });

  test('without working storage, this page still sends its requests', async () => {
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('quota'); } };
    enqueueAssignmentNotice('alex', 'h9', chore('offline-storage'), 0, broken);
    const sent: string[] = [];
    await flushAssignmentNotices('alex', async (_h, source) => { sent.push((source as { choreId: string }).choreId); return 'done'; }, 1, broken);
    assert.deepEqual(sent, ['offline-storage']);
    assert.equal(await flushAssignmentNotices('alex', async () => 'done', 2, broken), 0, 'sent once');
  });

  test('a large library assignment is split into requests the server accepts', () => {
    const ids = Array.from({ length: MAX_ASSIGNMENT_NOTICE_TEMPLATES * 2 + 1 }, (_, i) => `t${i}`);
    const sources = assignmentNoticeSources(ids, 'sam', 'as1');
    assert.equal(sources.length, 3);
    assert.deepEqual(sources.map((s) => s.kind === 'assignment' && s.templateIds.length), [50, 50, 1]);
    assert.deepEqual(sources.map((s) => s.kind === 'assignment' && s.assignmentId), ['as1-0', 'as1-1', 'as1-2']);
    assert.deepEqual(assignmentNoticeSources(['a', 'b'], 'sam', 'as2'), [{ kind: 'assignment', templateIds: ['a', 'b'], targetUid: 'sam', assignmentId: 'as2' }]);
    // A one-time assignment names one added chore per library chore, in that library chore's request.
    const added = [{ id: 'c0', templateId: 't0' }, { id: 'c1', templateId: 't0' }, { id: 'c99', templateId: 't100' }];
    const withChores = assignmentNoticeSources(ids, 'sam', 'as3', added);
    assert.deepEqual(withChores.map((s) => s.kind === 'assignment' ? s.choreIds : null), [['c0'], undefined, ['c99']]);
    // Every library chore in seven rooms: still at most one chore per library chore a request.
    const rooms = ids.flatMap((templateId) => Array.from({ length: 7 }, (_, room) => ({ id: `${templateId}-r${room}`, templateId })));
    for (const source of assignmentNoticeSources(ids, 'sam', 'as4', rooms)) {
      assert.ok(source.kind === 'assignment' && (source.choreIds?.length ?? 0) <= MAX_ASSIGNMENT_NOTICE_TEMPLATES);
    }
  });

  test('only answers that settle a request drop it; "not synced yet" keeps it', () => {
    const refused = (reason: string) => noticeRequestOutcome({ ok: true, data: { status: 'refused', reason } });
    assert.equal(refused('missing'), 'retry');
    assert.equal(refused('not-assigned'), 'retry', 'a library assignment queued offline has not synced yet');
    assert.equal(refused('not-yours'), 'done');
    assert.equal(noticeRequestOutcome({ ok: true, data: { status: 'created' } }), 'done');
    assert.equal(noticeRequestOutcome({ ok: true, data: { status: 'rate_limited' } }), 'done');
    assert.equal(noticeRequestOutcome({ ok: false, reason: 'offline' }), 'retry');
    assert.equal(noticeRequestOutcome({ ok: false, reason: 'failed' }), 'retry');
    assert.equal(noticeRequestOutcome({ ok: false, reason: 'forbidden' }), 'done');
    assert.equal(noticeRequestOutcome({ ok: false, reason: 'signed-out' }), 'retry', 'kept for the owner\'s next session');
  });
});
