'use client';

/**
 * Who the dashboard is drawn for. A signed-in person by default (from `useAuth`); a
 * registered wall tablet provides its own scope (docs/modules/devices/README.md,
 * "Tablet shell"): the household it belongs to, no viewer of its own (so the brief and
 * tiles use household totals, HP-3b/HP-21), view permissions from the tablet's sections
 * only (no write permission, so no one-tap or quick-add control appears: a tablet is
 * read-only until its device actions exist), and `kind: 'device'`, which hides the
 * desktop-only affordances (Home Wrapped download, keyboard hints; D-T15). The brief's AI
 * rewrite on a tablet is its own (SH3-24: household facts, run as the person chosen there).
 */
import { createContext, useContext, type ReactNode } from 'react';
import { useAuth } from '@/hooks/use-auth';
import type { HouseholdPermission } from '@/lib/types';
import { readWeekStartsOn } from '@/lib/chores/week-start';
import { greetingNameFor } from '@/lib/profile/names';

export type DashboardScope = {
  kind: 'personal' | 'device';
  householdId: string | null;
  householdName: string | null;
  timeZone: string | null;
  /** The household's first weekday (CA-16; absent: Monday), for "this week" in the streaks. */
  weekStartsOn?: 0 | 1;
  /** The reader ('' on a tablet: nothing is "yours"). */
  uid: string;
  email: string;
  /** First name for the greeting (never on a tablet). */
  greetingName: string | null;
  permissions: Record<HouseholdPermission, boolean>;
  /**
   * Wall tablets: the house's seasonal touches from the device record (the house's own
   * toggle is hidden). Absent for a person: their own choice on this device applies.
   */
  seasonal?: boolean;
};

const DashboardScopeContext = createContext<DashboardScope | null>(null);

export function DashboardScopeProvider({ value, children }: { value: DashboardScope; children: ReactNode }) {
  return <DashboardScopeContext.Provider value={value}>{children}</DashboardScopeContext.Provider>;
}

export function useDashboardScope(): DashboardScope {
  const provided = useContext(DashboardScopeContext);
  const { currentUser, household, permissions } = useAuth();
  if (provided) return provided;
  return {
    kind: 'personal',
    householdId: currentUser?.householdId ?? null,
    householdName: household?.name ?? null,
    timeZone: household?.timeZone ?? null,
    weekStartsOn: readWeekStartsOn(household?.weekStartsOn),
    uid: currentUser?.uid ?? '',
    email: currentUser?.email ?? '',
    // PR-3: the name the person chose in Profile, never Google's first name first.
    greetingName: greetingNameFor(currentUser),
    permissions,
  };
}
