'use client';

import { createContext } from 'react';
import type { RoomDevices } from '@/lib/automation/home-status';

/**
 * AU3-6: the house marks (Home Assistant devices placed in chore rooms) a registered wall tablet
 * shows on its Home view, read through its own device action when its Room controls section is
 * on. Null everywhere else: personal accounts get theirs from `useHomeStatus`.
 */
export const TabletHouseDevicesContext = createContext<Record<string, RoomDevices> | null>(null);
