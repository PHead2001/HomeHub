import 'server-only';

import { adminDb } from '@/lib/server/firebase-admin';
import { withoutEmails } from '@/lib/devices/without-emails';
import { authorizeDeviceAction } from '@/lib/server/device-gate';
import { DeviceActionError, asDeviceError as asOperationDeviceError } from '@/lib/server/device-errors';
import { deviceOperationContext, deviceUndoContext } from '@/lib/server/operation-context';
import { tickChoreStepAs, undoTickChoreStepAs, type StepTickResult, type StepUndoResult } from '@/lib/server/chore-steps';
import { allowedChoreDays, createOneTimeChoreAs, undoCreateOneTimeChoreAs, type ChoreCreateResult, type ChoreCreateUndoResult } from '@/lib/server/chore-create';
import { notifyChoreAssignmentAs } from '@/lib/server/chore-assignment-notice';
import { householdToday } from '@/lib/household-zone';
import {
  ChoreCompletionError,
  completeChoresAs,
  takeChoreAs,
  undoChoreCompletionAs,
  undoTakeChoreAs,
  type DeviceUndoOutcome,
  type TakeOutcome,
} from '@/lib/server/chore-completion';
import type { DeviceCapability } from '@/lib/devices/action-policy';
import type { ChoreCompletionOutcome, UndoOutcome } from '@/lib/chores/completion';

// Chore actions from a registered wall tablet (docs/modules/devices/README.md, "Device
// actions"; design 9, 10; WT-22, CH-12b). Each passes the device action gate
// (`authorizeDeviceAction`: the tablet, its household and generation, the selected
// person, their permission from the same constants the personal actions use, the section,
// the level including the household points-PIN setting), then runs the Chores operation
// with the gate's hooks inside the operation's own transaction (precheck first, finalize
// last: op ledger, PIN-session slide, activity for PIN-level actions).

export type DeviceChoreRequest = {
  idToken: unknown;
  householdId: unknown;
  actorUid: unknown;
  pinSessionId?: unknown;
  opId: unknown;
  queued?: { createdAt: string; generation?: unknown };
};

/** `clock`: the server clock (the real time unless a test injects one); read again at every precheck. */
export type DeviceChoreOptions = { clock?: () => Date; clientAddress?: string };

const authorize = (capability: DeviceCapability, input: DeviceChoreRequest, options: DeviceChoreOptions) => authorizeDeviceAction({
  idToken: input.idToken as string,
  householdId: input.householdId as string,
  capability,
  actorUid: typeof input.actorUid === 'string' ? input.actorUid : undefined,
  pinSessionId: typeof input.pinSessionId === 'string' ? input.pinSessionId : undefined,
  opId: input.opId as string,
  // The gate refuses a queued entry whose generation is missing or not the token's.
  ...(input.queued && typeof input.queued.createdAt === 'string' ? { queued: { createdAt: input.queued.createdAt, generation: input.queued.generation as number } } : {}),
}, { clientAddress: options.clientAddress, clock: options.clock });

/**
 * What a tablet receives never carries an email (WT-10e): every `…Email` field is removed
 * and names are public names (`src/lib/devices/without-emails.ts`; the op ledger's stored
 * summaries go through it too, in the gate's finalize).
 */
export { withoutEmails };

/** Chores module errors as device refusals (a missing chore or bad id is invalid input). */
const asDeviceError = (error: unknown): never => {
  if (error instanceof ChoreCompletionError) throw new DeviceActionError('invalid_input');
  throw error;
};

export type DeviceCompleteResult = { outcome: ChoreCompletionOutcome; level: 'face' | 'pin' };

/** `chores.complete`: one chore, credited to the selected person (CH-12b), `completionId == opId`. */
export async function completeChoreFromTablet(input: DeviceChoreRequest & { choreId: unknown }, options: DeviceChoreOptions = {}): Promise<DeviceCompleteResult> {
  const authority = await authorize('chores.complete', input, options);
  const ctx = deviceOperationContext(authority);
  const [outcome] = await completeChoresAs(adminDb, authority.householdId, { choreIds: [input.choreId], completeSubTasks: true }, ctx).catch(asDeviceError);
  return { outcome: withoutEmails(outcome), level: authority.level === 'pin' ? 'pin' : 'face' };
}

/** `chores.complete.undo`: by the original's opId only. */
export async function undoChoreCompletionFromTablet(input: DeviceChoreRequest, options: DeviceChoreOptions = {}): Promise<UndoOutcome | DeviceUndoOutcome> {
  const authority = await authorize('chores.complete.undo', input, options);
  return withoutEmails(await undoChoreCompletionAs(adminDb, authority.householdId, {}, { ...deviceOperationContext(authority), authority }).catch(asDeviceError));
}

/** `chores.take`: an unassigned chore (or one already the person's, a no-op). */
export async function takeChoreFromTablet(input: DeviceChoreRequest & { choreId: unknown }, options: DeviceChoreOptions = {}): Promise<TakeOutcome> {
  const authority = await authorize('chores.take', input, options);
  return withoutEmails(await takeChoreAs(adminDb, authority.householdId, { choreId: input.choreId }, deviceOperationContext(authority)).catch(asDeviceError));
}

/**
 * `chores.steps.tick` (CH3-1): one step of an open chore ticked or unticked for the selected
 * person, the write a phone's step toggle makes. It never completes the chore (the tablet sends
 * `chores.complete` for the last open step, as the Chores page does, CH-33) and earns nothing.
 */
export async function tickChoreStepFromTablet(input: DeviceChoreRequest & { choreId: unknown; step: unknown; done: unknown }, options: DeviceChoreOptions = {}): Promise<{ result: StepTickResult; level: 'face' | 'pin' }> {
  const authority = await authorize('chores.steps.tick', input, options);
  const result = await tickChoreStepAs(adminDb, authority.householdId, { choreId: input.choreId, step: input.step, done: input.done }, deviceOperationContext(authority)).catch(asOperationDeviceError);
  return { result: withoutEmails(result), level: authority.level === 'pin' ? 'pin' : 'face' };
}

/** `chores.steps.tick.undo`: by the original's opId only; `changed_since` once the step or the chore changed since. */
export async function undoTickChoreStepFromTablet(input: DeviceChoreRequest, options: DeviceChoreOptions = {}): Promise<StepUndoResult> {
  const authority = await authorize('chores.steps.tick.undo', input, options);
  return withoutEmails(await undoTickChoreStepAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asOperationDeviceError));
}

/**
 * `chores.create` (CH3-7, OD-9 c): one one-time chore (a name, one room, today or tomorrow, and
 * nobody, the person adding it, or, with `chores.assign`, someone else), the chore a phone's
 * Add Chore (one time) writes. Never points, steps or a repeat; a chore its creator completes
 * earns them nothing (CH-20). For someone else, their "New chore assigned" notice is created by
 * the server as on a phone (HH-06; deduplicated by id, so a replay never sends a second).
 */
export async function createChoreFromTablet(input: DeviceChoreRequest & { chore: unknown }, options: DeviceChoreOptions = {}): Promise<{ result: ChoreCreateResult; level: 'face' | 'pin' }> {
  const authority = await authorize('chores.create', input, options);
  const today = householdToday(authority.timeZone, authority.now);
  const result = await createOneTimeChoreAs(adminDb, authority.householdId, input.chore as never, deviceOperationContext(authority), {
    days: allowedChoreDays(today, authority.queued),
    timeZone: authority.timeZone,
  }).catch(asOperationDeviceError);
  const actor = authority.actor!;
  if (result.status === 'created' && result.assigneeUid && result.assigneeUid !== actor.uid) {
    // Best effort, after the chore is saved (a failure never undoes the chore).
    await notifyChoreAssignmentAs(adminDb, authority.householdId, { uid: actor.uid, permissions: actor.permissions }, { kind: 'chore', choreId: result.choreId })
      .catch((error: unknown) => console.error('Tablet chore assignment notice failed', error instanceof Error ? error.message : String(error)));
  }
  return { result: withoutEmails(result), level: authority.level === 'pin' ? 'pin' : 'face' };
}

/** `chores.create.undo`: by the original's opId only; removes the chore while nobody has touched it. */
export async function undoCreateChoreFromTablet(input: DeviceChoreRequest, options: DeviceChoreOptions = {}): Promise<ChoreCreateUndoResult> {
  const authority = await authorize('chores.create.undo', input, options);
  return withoutEmails(await undoCreateOneTimeChoreAs(adminDb, authority.householdId, deviceUndoContext(authority)).catch(asOperationDeviceError));
}

/** `chores.take.undo`: by the original's opId only; puts the previous assignment back. */
export async function undoTakeChoreFromTablet(input: DeviceChoreRequest, options: DeviceChoreOptions = {}): Promise<TakeOutcome> {
  const authority = await authorize('chores.take.undo', input, options);
  return withoutEmails(await undoTakeChoreAs(adminDb, authority.householdId, { ...deviceOperationContext(authority), authority }).catch(asDeviceError));
}
