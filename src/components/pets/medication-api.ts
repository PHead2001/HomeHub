'use client';

import { useEffect, useState } from 'react';
import { collection, onSnapshot, query, where, type DocumentData, type QuerySnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { petListenerKey, petSnapshotListener } from '@/lib/pets/live-listener';
import { useLiveRecovery } from '@/lib/live/live-recovery';
import { useSettledPetAccess } from './pet-access';
import type { MedicationDue } from '@/lib/pets/care';
import { medicationDues, pendingLegacyGroups, readCourse, takenLegacyKeys, withOfflineDoses, type CourseView, type LegacyGroup } from '@/lib/pets/medication-course';
import type { PetMedicationLog } from '@/lib/pets/types';
import type { LiveFailure } from '@/lib/pets/live-listener';
import { useMedicationCountdownLogs } from './pet-log-api';

type LiveCourses = { courses: CourseView[]; loading: boolean; error: unknown; failure?: LiveFailure };


/**
 * A pet's medication courses, live (P3). A Pets snapshot listener (PE-8g,
 * `petSnapshotListener`): a failed read resubscribes with bounded backoff and on
 * `online` / visibility, and is reported as unavailable (`error`, with why in
 * `failure`), never as "no courses".
 */
export function useMedicationCourses(householdId: string | null | undefined, petId: string): LiveCourses {
  const access = useSettledPetAccess();
  const key = access ? petListenerKey(householdId ? `${householdId}/${petId}` : null, access) : null;
  const [state, setState] = useState<{ key: string | null; courses: CourseView[]; error: unknown; failure?: LiveFailure }>({ key: null, courses: [], error: null });

  const revalidate = useLiveRecovery();
  useEffect(() => {
    if (!key || !householdId) return;
    const handle = petSnapshotListener<QuerySnapshot>(
      (next, error) => onSnapshot(collection(db, 'households', householdId, 'pets', petId, 'medication-courses'), { includeMetadataChanges: true }, next, error),
      {
        revalidate,
        next: (snapshot) => {
          const courses = snapshot.docs.flatMap((entry) => {
            // A pending server time (just finished or created here) reads as its local estimate.
            const course = readCourse(entry.id, entry.data({ serverTimestamps: 'estimate' }));
            return course ? [course] : [];
          });
          setState({ key, courses, error: null });
        },
        status: (status) => {
          if (status.kind === 'live') return;
          console.error('Error loading medication courses:', status.error);
          setState({ key, courses: [], error: status.error ?? new Error('unavailable'), failure: status.kind });
        },
      },
    );
    return () => handle.stop();
  }, [key, householdId, petId, revalidate]);

  if (householdId && !access) return { courses: [], loading: true, error: null };
  if (!key) return { courses: [], loading: false, error: null };
  if (state.key !== key) return { courses: [], loading: true, error: null };
  return { courses: state.courses, loading: false, error: state.error, failure: state.failure };
}

/**
 * A pet's doses recorded offline (`repeat: 'offline'`), live: they are not in
 * their course's `lastDose`, so readers combine them (`withOfflineDoses`).
 */
export function useOfflineDoses(householdId: string | null | undefined, petId: string): { logs: DocumentData[]; loading: boolean; error: unknown; failure?: LiveFailure } {
  const access = useSettledPetAccess();
  const key = access ? petListenerKey(householdId ? `${householdId}/${petId}` : null, access) : null;
  const [state, setState] = useState<{ key: string | null; logs: DocumentData[]; error: unknown; failure?: LiveFailure }>({ key: null, logs: [], error: null });

  const revalidate = useLiveRecovery();
  useEffect(() => {
    if (!key || !householdId) return;
    const handle = petSnapshotListener<QuerySnapshot>(
      (next, error) => onSnapshot(query(collection(db, 'households', householdId, 'pets', petId, 'medication-logs'), where('repeat', '==', 'offline')), { includeMetadataChanges: true }, next, error),
      {
        revalidate,
        next: (snapshot) => setState({ key, logs: snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() })), error: null }),
        status: (status) => {
          if (status.kind === 'live') return;
          console.error('Error loading offline doses:', status.error);
          setState({ key, logs: [], error: status.error ?? new Error('unavailable'), failure: status.kind });
        },
      },
    );
    return () => handle.stop();
  }, [key, householdId, petId, revalidate]);

  if (householdId && !access) return { logs: [], loading: true, error: null };
  if (!key) return { logs: [], loading: false, error: null };
  if (state.key !== key) return { logs: [], loading: true, error: null };
  return { logs: state.logs, loading: false, error: state.error, failure: state.failure };
}

const NO_PENDING: readonly DocumentData[] = [];

export type MedicationState = {
  courses: CourseView[];
  /** Every current countdown (courses and legacy), most urgent first; empty while loading or unavailable. */
  dues: MedicationDue[];
  /** Legacy medications waiting for a member to confirm a schedule or finish them (D-P8). */
  legacy: LegacyGroup[];
  legacyLogs: PetMedicationLog[];
  loading: boolean;
  error: unknown;
  /** Why `error` is set (`retrying` or `unauthorized`), for the unavailable copy. */
  failure?: LiveFailure;
};

/** Courses plus the legacy countdown entries, combined into one countdown list for a pet. */
export function useMedicationState(
  householdId: string | null | undefined,
  petId: string,
  now: Date,
  timeZone: string | null,
  /** This device's doses still waiting (the personal queue, audit 3 EH-23): combined as offline doses. */
  pendingDoses: readonly DocumentData[] = NO_PENDING,
): MedicationState {
  const loaded = useMedicationCourses(householdId, petId);
  const legacy = useMedicationCountdownLogs(householdId, petId);
  const offline = useOfflineDoses(householdId, petId);
  // This device's pending doses join the stored offline ones; the server's copy wins once it arrives (same id).
  const offlineLogs = pendingDoses.length === 0 ? offline.logs : [...offline.logs, ...pendingDoses.filter((dose) => !offline.logs.some((log) => log.id === dose.id))];
  const loading = loaded.loading || legacy.loading || offline.loading;
  const error = loaded.error || legacy.error || offline.error;
  const failures = [loaded.failure, legacy.failure, offline.failure];
  const failure: LiveFailure = failures.includes('unauthorized') ? 'unauthorized' : failures.includes('retrying') ? 'retrying' : false;
  if (loading || error) return { courses: loaded.courses, dues: [], legacy: [], legacyLogs: [], loading, error, failure };
  // A dose recorded offline covers its occurrence like the course's latest dose.
  const courses = { courses: loaded.courses.map((course) => withOfflineDoses(course, offlineLogs)) };
  return {
    courses: courses.courses,
    dues: medicationDues(courses.courses, legacy.logs, now, timeZone),
    legacy: pendingLegacyGroups(legacy.logs, takenLegacyKeys(courses.courses), timeZone ?? ''),
    legacyLogs: legacy.logs,
    loading: false,
    error: null,
  };
}
