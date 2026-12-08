// Face memory on a registered wall tablet (docs/modules/devices/README.md, "Tablet
// shell"; design 6.3, D-T3, WT-8c/d, owner decision OD-9a). Pure client state: who was last
// chosen in "Who's here?" and when an action was last credited to them. It carries NO
// authority: every action sends `actorUid` and the server re-checks the person each
// time; a remembered face never grants PIN level. Expiry only means the tablet asks
// "Who's here?" again.

/** The default window: the choice is remembered for 2 minutes, sliding from the last credited action (D-T3, OD-9a). */
export const FACE_MEMORY_MS = 2 * 60 * 1000;

/**
 * The windows an owner or admin can choose per tablet (OD-9a), in seconds: 0 asks "Who's
 * here?" for every action; 30 s, 1 min, 2 min (the default) or 5 min otherwise.
 */
export const FACE_REMEMBER_OPTIONS = [0, 30, 60, 120, 300] as const;
export type FaceRememberSec = (typeof FACE_REMEMBER_OPTIONS)[number];
export const DEFAULT_FACE_REMEMBER_SEC: FaceRememberSec = 120;

export const isFaceRememberSec = (value: unknown): value is FaceRememberSec =>
  (FACE_REMEMBER_OPTIONS as readonly unknown[]).includes(value);

export type FaceMemory = {
  memberUid: string;
  /** Device clock (ms) of the pick or of the last action credited to this person. */
  lastActionAt: number;
};

/** A person was chosen in "Who's here?". */
export const rememberFace = (memberUid: string, now: number): FaceMemory => ({ memberUid, lastActionAt: now });

/** An action was credited to the remembered person: the window starts again. */
export const creditFace = (face: FaceMemory | null, memberUid: string, now: number): FaceMemory =>
  face && face.memberUid === memberUid ? { memberUid, lastActionAt: Math.max(face.lastActionAt, now) } : rememberFace(memberUid, now);

export const faceExpiresAt = (face: FaceMemory, windowMs: number = FACE_MEMORY_MS): number => face.lastActionAt + windowMs;

export const faceExpired = (face: FaceMemory | null, now: number, windowMs: number = FACE_MEMORY_MS): boolean =>
  Boolean(face) && now >= faceExpiresAt(face!, windowMs);

/**
 * The remembered person to use for a new action right now. An expired memory is
 * forgotten only while the shell is idle: during a save, an open Undo or unsaved input
 * it is kept (the expiry is pending and fires when the shell becomes idle), so expiry
 * never interrupts anything (WT-8d). With "every action" (a window of 0, OD-9a) nobody is
 * reused, busy or not: each action asks.
 */
export const activeFace = (face: FaceMemory | null, now: number, busy: boolean, windowMs: number = FACE_MEMORY_MS): FaceMemory | null => {
  if (!face || windowMs <= 0) return null;
  if (busy) return face;
  return faceExpired(face, now, windowMs) ? null : face;
};
