'use client';

/**
 * Who may bring a refused live listener back (EH-9). A personal session provides nothing: a
 * listener that settles on `unauthorized` stays stopped until a household, member or
 * permission change recreates it. A registered wall tablet provides its shell's shared
 * session check (`sharedRevalidation` around the device heartbeat), so every listener under
 * the shell (the dashboard, the tablet's own sections and the Pets readers its pet sheet
 * shares with the personal app) resumes only after the server confirms the session, never on
 * a timer alone (`resilientListener` in `live-listener.ts`).
 */
import { createContext, useContext, type ReactNode } from 'react';
import type { Revalidate } from './live-listener';

const LiveRecoveryContext = createContext<Revalidate | null>(null);

export function LiveRecoveryProvider({ revalidate, children }: { revalidate: Revalidate; children: ReactNode }) {
  return <LiveRecoveryContext.Provider value={revalidate}>{children}</LiveRecoveryContext.Provider>;
}

/** The session check for refused listeners here, or null (personal: stay stopped until recreated). */
export function useLiveRecovery(): Revalidate | null {
  return useContext(LiveRecoveryContext);
}
