import { useCallback } from "react";
import { hasEscapeOverlay, inTerminal, isEditable, useHotkey, useShortcut } from "@/lib/hotkeys";
import { goBack, goForward } from "@/lib/navigationHistory";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { selectVisibleSessionAt } from "@/lib/sessionNavigation";
import type { ShortcutId } from "@/lib/shortcuts";

const MENU_ITEM_SELECTOR = '[role="menuitem"]:not([aria-disabled="true"]):not([data-disabled]), [role="menuitemcheckbox"]:not([aria-disabled="true"]):not([data-disabled]), [role="menuitemradio"]:not([aria-disabled="true"]):not([data-disabled])';

/**
 * Select the 1-based Nth enabled item in the topmost open menu (PRO-134).
 * Returns false when no menu is open, when focus is in an input (such as a menu
 * search box), or when the menu handles its own digit shortcuts.
 */
export function selectOpenMenuItem(oneBasedIndex: number, target: EventTarget | null): boolean {
  if (isEditable(target)) return false;
  const menus = Array.from(document.querySelectorAll<HTMLElement>('[role="menu"]'));
  const menu = menus.at(-1);
  if (!menu || menu.hasAttribute("data-custom-digit-menu")) return false;
  const items = Array.from(menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
  const item = items[oneBasedIndex - 1];
  if (!item) return false;
  item.click();
  return true;
}

const SESSION_SHORTCUTS: readonly ShortcutId[] = [
  "nav.session1",
  "nav.session2",
  "nav.session3",
  "nav.session4",
  "nav.session5",
  "nav.session6",
  "nav.session7",
  "nav.session8",
  "nav.session9",
];

const MENU_ITEM_SHORTCUTS: readonly ShortcutId[] = [
  "nav.menuItem1",
  "nav.menuItem2",
  "nav.menuItem3",
  "nav.menuItem4",
  "nav.menuItem5",
  "nav.menuItem6",
  "nav.menuItem7",
  "nav.menuItem8",
  "nav.menuItem9",
];

/**
 * Registers PRO-134 navigation shortcuts in AppShell:
 * Back/Forward, Zen mode (⌘. and low-priority Esc), jump to session 1–9, and menu item 1–9.
 */
export function useNavigationShortcuts({
  canLeave,
  closeSettings,
}: {
  canLeave: () => boolean;
  closeSettings: () => void;
}) {
  const { zenMode } = usePrefs();

  const toggleZenMode = useCallback(() => {
    setPrefs({ zenMode: !zenMode });
  }, [zenMode]);

  const exitZenOnEscape = useCallback((e: KeyboardEvent) => {
    if (!zenMode) return false;
    if (hasEscapeOverlay() || inTerminal(e.target) || isEditable(e.target)) return false;
    setPrefs({ zenMode: false });
    return true;
  }, [zenMode]);

  useShortcut("nav.back", () => {
    goBack();
  });
  useShortcut("nav.forward", () => {
    goForward();
  });
  useShortcut("app.zenMode", toggleZenMode);
  // Low priority so modals, dialogs, menus, and active-turn Escape interrupt always claim Esc first.
  useHotkey("escape", exitZenOnEscape, { enabled: zenMode, priority: -10 });

  const jumpToSession = useCallback((index: number) => {
    if (!canLeave()) return;
    closeSettings();
    selectVisibleSessionAt(index);
  }, [canLeave, closeSettings]);

  useShortcut(SESSION_SHORTCUTS[0], () => jumpToSession(0));
  useShortcut(SESSION_SHORTCUTS[1], () => jumpToSession(1));
  useShortcut(SESSION_SHORTCUTS[2], () => jumpToSession(2));
  useShortcut(SESSION_SHORTCUTS[3], () => jumpToSession(3));
  useShortcut(SESSION_SHORTCUTS[4], () => jumpToSession(4));
  useShortcut(SESSION_SHORTCUTS[5], () => jumpToSession(5));
  useShortcut(SESSION_SHORTCUTS[6], () => jumpToSession(6));
  useShortcut(SESSION_SHORTCUTS[7], () => jumpToSession(7));
  useShortcut(SESSION_SHORTCUTS[8], () => jumpToSession(8));

  useShortcut(MENU_ITEM_SHORTCUTS[0], (e) => selectOpenMenuItem(1, e.target));
  useShortcut(MENU_ITEM_SHORTCUTS[1], (e) => selectOpenMenuItem(2, e.target));
  useShortcut(MENU_ITEM_SHORTCUTS[2], (e) => selectOpenMenuItem(3, e.target));
  useShortcut(MENU_ITEM_SHORTCUTS[3], (e) => selectOpenMenuItem(4, e.target));
  useShortcut(MENU_ITEM_SHORTCUTS[4], (e) => selectOpenMenuItem(5, e.target));
  useShortcut(MENU_ITEM_SHORTCUTS[5], (e) => selectOpenMenuItem(6, e.target));
  useShortcut(MENU_ITEM_SHORTCUTS[6], (e) => selectOpenMenuItem(7, e.target));
  useShortcut(MENU_ITEM_SHORTCUTS[7], (e) => selectOpenMenuItem(8, e.target));
  useShortcut(MENU_ITEM_SHORTCUTS[8], (e) => selectOpenMenuItem(9, e.target));
}
