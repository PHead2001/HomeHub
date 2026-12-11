"use client";

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useRef, useState } from 'react';
import {
  Bot,
  CalendarDays,
  CheckSquare,
  Home,
  LayoutGrid,
  PawPrint,
  Plus,
  ScanBarcode,
  ShoppingCart,
  User,
  Users,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { cn } from '@/lib/utils';
import { isActiveRoute } from '@/lib/navigation';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from './ui/sheet';
import { openCommandPalette } from './command/events';
import { startVoiceSession } from './command/voice-session';
import styles from './dashboard/dashboard.module.css';
import type { HouseholdPermission } from '@/lib/types';

type NavItem = { href: string; label: string; icon: LucideIcon; permission?: HouseholdPermission };

// Primary tabs on phones. Anything the member can't view is left out, never shown disabled.
const PRIMARY: NavItem[] = [
  { href: '/', label: 'Home', icon: Home },
  { href: '/chores', label: 'Chores', icon: CheckSquare, permission: 'chores.view' },
  { href: '/shopping', label: 'Shopping', icon: ShoppingCart, permission: 'shopping.view' },
  { href: '/pets', label: 'Pets', icon: PawPrint, permission: 'pets.view' },
];

const MORE: NavItem[] = [
  { href: '/maintenance', label: 'Maintenance', icon: Wrench, permission: 'maintenance.view' },
  // Gated like Chores (the calendar shows chores).
  { href: '/calendar', label: 'Calendar', icon: CalendarDays, permission: 'chores.view' },
  { href: '/automation', label: 'Automation', icon: Bot, permission: 'automation.view' },
  { href: '/household', label: 'Household', icon: Users, permission: 'household.view' },
  { href: '/library', label: 'Barcode Library', icon: ScanBarcode },
  { href: '/profile', label: 'Profile', icon: User },
];

/**
 * The permissions behind the quick-add sheet's actions (SL3-1): the "+" shows when the
 * member may use at least one of them.
 */
const QUICK_ADD_PERMISSIONS: HouseholdPermission[] = ['chores.create', 'shopping.edit', 'pets.addLogs', 'maintenance.createLogs'];

const LONG_PRESS_MS = 500;

const isActive = isActiveRoute;

/**
 * The raised "+" (SL3-1). A tap opens the quick-add palette as a bottom sheet: large
 * labelled actions (at least 48 px tall) above the search field, so the frequent adds
 * stay one tap away and searching or typing a sentence is right below them. A
 * long-press opens voice add (H14).
 */
function QuickAddButton() {
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);

  // Long-press opens voice add (H14); the palette hides the mic where unsupported.
  const startPress = () => {
    longPressed.current = false;
    pressTimer.current = window.setTimeout(() => {
      longPressed.current = true;
      openCommandPalette({ voice: true });
    }, LONG_PRESS_MS);
  };
  const endPress = () => {
    if (pressTimer.current !== null) window.clearTimeout(pressTimer.current);
    pressTimer.current = null;
  };

  return (
    // data-quick-add-slot: hidden while a shopping list is open (SH-12d), whose own quick add is at the thumb.
    <li data-quick-add-slot className="relative flex w-16 shrink-0 items-start justify-center">
      <button
        type="button"
        aria-label="Quick add"
        aria-haspopup="dialog"
        data-testid="tabbar-quick-add"
        onPointerDown={startPress}
        onPointerUp={endPress}
        onPointerLeave={endPress}
        onPointerCancel={endPress}
        onContextMenu={(event) => event.preventDefault()}
        onClick={() => {
          if (longPressed.current) {
            longPressed.current = false;
            // Listening starts on the release, inside the gesture (iOS refuses it from
            // the long-press timer); the palette opened by the timer takes it over (QA-16).
            startVoiceSession();
            return;
          }
          openCommandPalette({ sheet: true });
        }}
        className="relative z-50 -mt-5 flex h-14 w-14 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-overlay ring-4 ring-background"
      >
        <Plus aria-hidden className="h-6 w-6" />
      </button>
    </li>
  );
}

export function MobileTabBar() {
  const pathname = usePathname() || '/';
  const { currentUser, currentMember, permissions } = useAuth();
  const [moreOpen, setMoreOpen] = useState(false);

  // Only approved members of a household get module navigation.
  if (!currentUser?.householdId || !currentMember || currentMember.role === 'newuser') return null;

  const allowed = (item: { permission?: HouseholdPermission }) => !item.permission || permissions[item.permission];
  const primary = PRIMARY.filter(allowed);
  const more = MORE.filter(allowed);
  const canQuickAdd = QUICK_ADD_PERMISSIONS.some((permission) => permissions[permission]);
  const moreActive = more.some((item) => isActive(pathname, item.href));

  const tabClass = (active: boolean) => cn(
    'flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[0.6875rem] font-medium transition-colors',
    active ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
  );

  const items = primary.map((item) => {
    const active = isActive(pathname, item.href);
    const Icon = item.icon;
    return (
      <li key={item.href} className="flex min-w-0 flex-1">
        {/* PF-4: prefetched in idle moments once the first screen is ready (IdleRoutePrefetch). */}
        <Link href={item.href} prefetch={false} aria-current={active ? 'page' : undefined} className={tabClass(active)}>
          {/* Active icons fill and bounce once (static under reduced motion). */}
          <span key={active ? `${item.href}-active` : item.href} className={cn('flex', active && styles.pop)}>
            <Icon className="h-5 w-5" fill={active ? 'currentColor' : 'none'} fillOpacity={active ? 0.2 : 0} strokeWidth={active ? 2.5 : 2} aria-hidden />
          </span>
          <span className="truncate">{item.label}</span>
        </Link>
      </li>
    );
  });

  if (more.length > 0) {
    items.push(
      <li key="more" className="flex min-w-0 flex-1">
        <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
          <SheetTrigger asChild>
            <button type="button" className={tabClass(moreActive)} aria-current={moreActive ? 'page' : undefined}>
              <LayoutGrid className="h-5 w-5" strokeWidth={moreActive ? 2.5 : 2} aria-hidden />
              <span>More</span>
            </button>
          </SheetTrigger>
          <SheetContent side="bottom" className="rounded-t-2xl pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
            <SheetHeader className="text-left">
              <SheetTitle>More</SheetTitle>
              <SheetDescription>Everything else in HomeHub.</SheetDescription>
            </SheetHeader>
            {/* At least 6rem per tile: three across on phones at 100%, two at 130%. */}
            <ul className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(6rem,1fr))] gap-2">
              {more.map((item) => {
                const active = isActive(pathname, item.href);
                const Icon = item.icon;
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      onClick={() => setMoreOpen(false)}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'flex min-h-20 flex-col items-center justify-center gap-1.5 rounded-xl border py-2 text-center text-xs font-medium transition-colors',
                        active ? 'border-primary bg-primary/10 text-primary' : 'bg-card shadow-raised hover:bg-accent',
                      )}
                    >
                      <Icon className="h-5 w-5" aria-hidden />
                      <span className="px-1 leading-tight">{item.label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </SheetContent>
        </Sheet>
      </li>,
    );
  }

  if (canQuickAdd) {
    // The raised quick-add sits in the middle of the bar.
    items.splice(Math.floor(items.length / 2), 0, <QuickAddButton key="quick-add" />);
  }

  return (
    <nav
      aria-label="Primary"
      data-shell-nav
      className="surface-glass fixed inset-x-0 bottom-0 z-50 border-t border-border-subtle md:hidden"
      style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      <ul className="mx-auto flex h-16 max-w-lg items-stretch gap-1 px-2">
        {items}
      </ul>
    </nav>
  );
}
