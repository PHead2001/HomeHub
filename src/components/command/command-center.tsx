'use client';

/**
 * Global command center mounted once in the root layout: the command palette
 * (H13/H14), keyboard shortcuts (H28) and the "?" cheat sheet. Active only for
 * approved household members; shortcuts never fire while typing and only for
 * modules the member can use.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useAuth } from '@/hooks/use-auth';
import { isComposingKey, isTypingTarget, matchShortcut, SHORTCUTS } from '@/lib/dashboard/shortcuts';
import type { HouseholdPermission } from '@/lib/types';
import type { PaletteMode } from '@/lib/dashboard/palette-mode';
import dynamic from 'next/dynamic';
import { ShortcutKeys } from '@/components/ui/shortcut-keys';

// The palette searches and writes household data (Firestore); it is its own chunk,
// loaded only once a signed-in member can use it (`enabled`).
const CommandPalette = dynamic(() => import('./command-palette').then((mod) => mod.CommandPalette), { ssr: false });
import { PALETTE_EVENT, SHORTCUT_HELP_EVENT, type PaletteRequest } from './events';

const GO_TIMEOUT_MS = 1200;

// An overlay counts only while it is actually shown. Some menus stay in the DOM while
// closed (the whole tab bar is display:none on desktop), so a bare role query would
// block every shortcut all the time.
function hasOpenOverlay(): boolean {
  const overlays = document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [role="menu"]');
  for (const element of overlays) {
    if (element.closest('[aria-hidden="true"]')) continue;
    const visible = typeof element.checkVisibility === 'function'
      ? element.checkVisibility({ checkVisibilityCSS: true } as CheckVisibilityOptions)
      : element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
    if (visible) return true;
  }
  return false;
}

export function CommandCenter() {
  const router = useRouter();
  const { currentUser, currentMember, permissions } = useAuth();
  const enabled = Boolean(currentUser?.householdId && currentMember && currentMember.role !== 'newuser');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMode, setPaletteMode] = useState<PaletteMode | null>(null);
  const [paletteVoice, setPaletteVoice] = useState(false);
  const [paletteSheet, setPaletteSheet] = useState(false);
  const [paletteKey, setPaletteKey] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const [returnFocus, setReturnFocus] = useState<HTMLElement | null>(null);
  const paletteOpenRef = useRef(false);
  useEffect(() => {
    paletteOpenRef.current = paletteOpen;
  }, [paletteOpen]);
  const pendingGo = useRef(false);
  const goTimer = useRef<number | null>(null);

  const allowed = useCallback((permission?: HouseholdPermission) => !permission || Boolean(permissions[permission]), [permissions]);

  const openPalette = useCallback((request: PaletteRequest = {}) => {
    const active = document.activeElement;
    setReturnFocus(active instanceof HTMLElement && active !== document.body ? active : null);
    setPaletteMode(request.mode ?? null);
    setPaletteVoice(Boolean(request.voice));
    setPaletteSheet(Boolean(request.sheet));
    setHelpOpen(false);
    setPaletteKey((key) => key + 1);
    setPaletteOpen(true);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const onPalette = (event: Event) => openPalette((event as CustomEvent<PaletteRequest>).detail ?? {});
    const onHelp = () => {
      setPaletteOpen(false);
      setHelpOpen(true);
    };
    window.addEventListener(PALETTE_EVENT, onPalette);
    window.addEventListener(SHORTCUT_HELP_EVENT, onHelp);
    return () => {
      window.removeEventListener(PALETTE_EVENT, onPalette);
      window.removeEventListener(SHORTCUT_HELP_EVENT, onHelp);
    };
  }, [enabled, openPalette]);

  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingKey(event) || event.repeat) return;
      const commandKey = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k';
      // Ctrl/Cmd+K inside the open palette does nothing: reopening would wipe the text,
      // the preview or a save in flight (QA-5).
      if (commandKey && paletteOpenRef.current) {
        event.preventDefault();
        return;
      }
      // Letters never fire while typing or while another dialog is open; Ctrl/Cmd+K always works.
      if (!commandKey && (isTypingTarget(event.target) || hasOpenOverlay())) return;
      const result = matchShortcut(event, pendingGo.current, allowed);
      pendingGo.current = result.pendingGo;
      if (goTimer.current !== null) window.clearTimeout(goTimer.current);
      if (result.pendingGo) {
        goTimer.current = window.setTimeout(() => {
          pendingGo.current = false;
        }, GO_TIMEOUT_MS);
      }
      const action = result.action;
      if (!action) return;
      event.preventDefault();
      if (action.type === 'palette') openPalette();
      else if (action.type === 'quick-add') openPalette({ mode: action.mode });
      else if (action.type === 'help') setHelpOpen(true);
      else if (action.type === 'go') router.push(action.href);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, allowed, openPalette, router]);

  if (!enabled) return null;

  const visible = SHORTCUTS.filter((shortcut) => allowed(shortcut.permission));

  return (
    <>
      <CommandPalette key={paletteKey} open={paletteOpen} onOpenChange={setPaletteOpen} initialMode={paletteMode} startVoice={paletteVoice} sheet={paletteSheet} returnFocus={returnFocus} />
      <Dialog open={helpOpen} onOpenChange={setHelpOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="font-headline">Keyboard shortcuts</DialogTitle>
            <DialogDescription>Shortcuts never fire while you are typing.</DialogDescription>
          </DialogHeader>
          <ul className="max-h-[60vh] space-y-1 overflow-y-auto" data-testid="shortcut-list">
            {visible.map((shortcut) => (
              <li key={shortcut.id} className="flex items-center justify-between gap-3 py-1 text-sm">
                <span>{shortcut.label}</span>
                <ShortcutKeys shortcut={shortcut.id} />
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  );
}
