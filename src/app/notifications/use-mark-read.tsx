'use client';

import { useCallback } from 'react';
import { collection, doc, getDocs, writeBatch } from 'firebase/firestore';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { db } from '@/lib/firebase';
import { awaitWriteUnlessOffline } from '@/lib/firestore-offline';
import { createNotificationAction, deduplicateNotifications, parseNotificationDoc } from '@/lib/notifications';
import { unreadNotificationIds } from '@/lib/dashboard/notification-display';
import type { NotificationCategory } from '@/lib/types';
import type { ViewPermission } from '@functions/shared/push-audience';
import { notificationWindowQuery } from './notification-query';

/** Firestore allows 500 writes per batch. */
const BATCH = 400;

/**
 * NO-14: "Mark all read". Writes only the member's own `readBy.<uid>` entry, which
 * `notifications.view` allows (NO-8), so guests can clear their badge too. Offline,
 * the writes queue and sync on reconnect. Resolves how many were marked.
 */
export function useMarkRead() {
  const { currentUser } = useAuth();
  const { toast, toastError } = useToast();
  return useCallback(async (ids: string[]) => {
    if (!currentUser?.householdId || !currentUser.uid || ids.length === 0) return 0;
    const action = createNotificationAction(currentUser);
    try {
      for (let start = 0; start < ids.length; start += BATCH) {
        const batch = writeBatch(db);
        ids.slice(start, start + BATCH).forEach((id) => {
          batch.update(doc(db, 'households', currentUser.householdId!, 'notifications', id), { [`readBy.${currentUser.uid}`]: action });
        });
        await awaitWriteUnlessOffline(batch.commit(), (error) => toastError(error, 'Could not mark notifications read'));
      }
      toast({ title: ids.length === 1 ? 'Marked as read' : `${ids.length} notifications marked as read` });
      return ids.length;
    } catch (error) {
      console.error('Error marking notifications read:', error);
      toastError(error, 'Could not mark notifications read');
      return 0;
    }
  }, [currentUser, toast, toastError]);
}

/**
 * The bell's "Mark all read" (NO-14): the bell lists only the newest notifications, so
 * this reads the member's whole seven-day window (same audience and category filter as
 * the bell, no cap) and marks every active unread one, not just those loaded.
 */
export function useMarkAllRead() {
  const { currentUser } = useAuth();
  const { toastError } = useToast();
  const markRead = useMarkRead();
  return useCallback(async (categories: NotificationCategory[] | null, canView: (permission: ViewPermission) => boolean) => {
    if (!currentUser?.householdId || !currentUser.uid || !currentUser.email) return 0;
    try {
      const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const snapshot = await getDocs(notificationWindowQuery(
        collection(db, 'households', currentUser.householdId, 'notifications'), currentUser.uid, since, categories));
      const all = deduplicateNotifications(snapshot.docs.map(parseNotificationDoc));
      return await markRead(unreadNotificationIds(all, { uid: currentUser.uid, email: currentUser.email, canView }, new Date()));
    } catch (error) {
      console.error('Error loading notifications to mark read:', error);
      toastError(error, 'Could not mark notifications read');
      return 0;
    }
  }, [currentUser, markRead, toastError]);
}
