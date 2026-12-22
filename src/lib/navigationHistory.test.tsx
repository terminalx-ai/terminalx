import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { NavigationButtons } from "@/components/layout/NavigationButtons";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ZenModeBar } from "@/components/layout/ZenModeHint";
import { registerHotkey, registerShortcut } from "@/lib/hotkeys";
import {
  bootNavigationHistory,
  canGoBack,
  canGoForward,
  getNavigationHistory,
  goBack,
  goForward,
  recordSettingsClosed,
  recordSettingsNavigation,
  registerSettingsNavigation,
  resetNavigationHistory,
} from "@/lib/navigationHistory";
import { getPrefs, setPrefs } from "@/lib/prefs";
import {
  getSessionStore,
  openAgents,
  openIssues,
  openWelcome,
  patchSession,
  removeSessions,
  selectSession,
  upsertSession,
} from "@/lib/sessions";
import { selectVisibleSessionAt } from "@/lib/sessionNavigation";
import { saveShortcut } from "@/lib/shortcuts";
import { selectOpenMenuItem, useNavigationShortcuts } from "@/lib/useNavigationShortcuts";
import type { SessionEntry } from "@/types/session";

vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
}));

function makeSession(id: string, title: string, modified: string, overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id,
    projectPath: "/repo/a",
    cwd: "/repo/a",
    title,
    branch: "main",
    created: modified,
    modified,
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs: [],
    activeTab: null,
    ...overrides,
  };
}

const cleanups: (() => void)[] = [];

beforeEach(() => {
  localStorage.clear();
  setPrefs({ shortcuts: {}, zenMode: false, sidebarOpen: true, panelOpen: false });
  resetNavigationHistory();
  openWelcome();
});

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  cleanup();
  resetNavigationHistory();
  // Remove any sessions created in tests.
  const ids = getSessionStore().sessions.map((s) => s.id);
  if (ids.length) removeSessions(ids);
});

describe("PRO-134 navigation history stack", () => {
  it("retraces sessions, dashboard and Settings visits in order with Back and Forward", () => {
    const s1 = makeSession("s-1", "First", "2026-11-28T10:00:00Z");
    const s2 = makeSession("s-2", "Second", "2026-11-28T11:00:00Z");
    upsertSession(s1);
    upsertSession(s2);

    let settingsState: { open: boolean; tab: string | null } = { open: false, tab: null };
    const unregister = registerSettingsNavigation({
      open: (tab) => {
        settingsState = { open: true, tab };
      },
      close: () => {
        settingsState = { open: false, tab: null };
      },
      canLeave: () => true,
    });
    cleanups.push(unregister);

    bootNavigationHistory();
    selectSession("s-1");
    openAgents();
    settingsState = { open: true, tab: "shortcuts" };
    recordSettingsNavigation("shortcuts");
    settingsState = { open: false, tab: null };
    selectSession("s-2");

    expect(canGoBack()).toBe(true);
    expect(canGoForward()).toBe(false);

    // Back -> Settings
    expect(goBack()).toBe(true);
    expect(settingsState).toEqual({ open: true, tab: "shortcuts" });
    expect(canGoForward()).toBe(true);

    // Back -> Overview (agents dashboard)
    expect(goBack()).toBe(true);
    expect(settingsState.open).toBe(false);
    expect(getSessionStore().view).toBe("agents");
    expect(getSessionStore().selectedSessionId).toBeNull();

    // Back -> Session s-1
    expect(goBack()).toBe(true);
    expect(getSessionStore().selectedSessionId).toBe("s-1");

    // Forward -> Overview -> Settings -> Session s-2
    expect(goForward()).toBe(true);
    expect(getSessionStore().view).toBe("agents");
    expect(goForward()).toBe(true);
    expect(settingsState).toEqual({ open: true, tab: "shortcuts" });
    expect(goForward()).toBe(true);
    expect(settingsState.open).toBe(false);
    expect(getSessionStore().selectedSessionId).toBe("s-2");
    expect(canGoForward()).toBe(false);
  });

  it("truncates forward history when navigating to a new destination after going Back", () => {
    upsertSession(makeSession("s-1", "First", "2026-11-28T10:00:00Z"));
    bootNavigationHistory();
    selectSession("s-1");
    openAgents();
    expect(goBack()).toBe(true);
    expect(canGoForward()).toBe(true);
    openIssues();
    expect(canGoForward()).toBe(false);
    expect(getNavigationHistory().entries.at(-1)).toEqual({ kind: "view", view: "issues" });
  });

  it("skips archived or deleted sessions when stepping Back", () => {
    upsertSession(makeSession("s-1", "First", "2026-11-28T10:00:00Z"));
    upsertSession(makeSession("s-2", "Second", "2026-11-28T11:00:00Z"));
    bootNavigationHistory();
    selectSession("s-1");
    selectSession("s-2");
    openIssues();
    patchSession("s-2", { archived: true });
    expect(goBack()).toBe(true);
    expect(getSessionStore().selectedSessionId).toBe("s-1");
  });

  it("records returning to the workspace when Settings closes manually", () => {
    let settingsOpen = false;
    cleanups.push(
      registerSettingsNavigation({
        open: () => {
          settingsOpen = true;
        },
        close: () => {
          settingsOpen = false;
        },
        canLeave: () => true,
      }),
    );
    upsertSession(makeSession("s-1", "First", "2026-11-28T10:00:00Z"));
    bootNavigationHistory();
    selectSession("s-1");
    settingsOpen = true;
    recordSettingsNavigation("general");
    settingsOpen = false;
    recordSettingsClosed();
    expect(goBack()).toBe(true);
    expect(settingsOpen).toBe(true);
  });

  it("renders title bar Back and Forward buttons reflecting history state", () => {
    bootNavigationHistory();
    render(<TooltipProvider><NavigationButtons /></TooltipProvider>);
    const back = screen.getByTestId("nav-back");
    const forward = screen.getByTestId("nav-forward");
    expect(back.hasAttribute("disabled")).toBe(true);
    expect(forward.hasAttribute("disabled")).toBe(true);

    act(() => openAgents());
    expect(back.hasAttribute("disabled")).toBe(false);
    expect(forward.hasAttribute("disabled")).toBe(true);

    fireEvent.click(back);
    expect(getSessionStore().view).toBe("welcome");
    expect(forward.hasAttribute("disabled")).toBe(false);

    fireEvent.click(forward);
    expect(getSessionStore().view).toBe("agents");
  });
});

describe("PRO-134 zen mode and navigation shortcuts", () => {
  function NavHarness() {
    useNavigationShortcuts({ canLeave: () => true, closeSettings: () => {} });
    return <ZenModeBar />;
  }

  it("toggles zen mode with mod+., persists across session switches, and restores on Esc when unclaimed", () => {
    upsertSession(makeSession("s-1", "One", "2026-11-28T10:00:00Z"));
    upsertSession(makeSession("s-2", "Two", "2026-11-28T11:00:00Z"));
    render(<NavHarness />);

    expect(getPrefs().zenMode).toBe(false);
    fireEvent.keyDown(document.body, { key: ".", code: "Period", ctrlKey: true });
    expect(getPrefs().zenMode).toBe(true);
    expect(screen.getByTestId("zen-mode-hint").textContent).toContain("Zen mode");

    // Stays on across session switches.
    act(() => selectSession("s-1"));
    act(() => selectSession("s-2"));
    expect(getPrefs().zenMode).toBe(true);

    // Higher-priority Escape (such as active turn interrupt) wins over exiting zen mode.
    const interrupt = vi.fn(() => true);
    const unbind = registerShortcut("session.interrupt", interrupt);
    fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(getPrefs().zenMode).toBe(true);
    unbind();

    // When no turn or overlay claims Escape, Escape leaves zen mode.
    fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
    expect(getPrefs().zenMode).toBe(false);
  });

  it("jumps to sessions 1-9 in sidebar order", () => {
    upsertSession(makeSession("s-old", "Older", "2026-11-28T09:00:00Z"));
    upsertSession(makeSession("s-new", "Newer", "2026-11-28T12:00:00Z"));
    upsertSession(makeSession("s-arch", "Archived", "2026-11-28T13:00:00Z", { archived: true }));

    expect(selectVisibleSessionAt(0)).toBe("s-new");
    expect(getSessionStore().selectedSessionId).toBe("s-new");
    expect(selectVisibleSessionAt(1)).toBe("s-old");
    expect(getSessionStore().selectedSessionId).toBe("s-old");
    expect(selectVisibleSessionAt(5)).toBeNull();
  });

  it("triggers the Nth enabled item in an open menu and ignores editable targets", () => {
    const first = vi.fn();
    const second = vi.fn();
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const item1 = document.createElement("button");
    item1.setAttribute("role", "menuitem");
    item1.addEventListener("click", first);
    const disabled = document.createElement("button");
    disabled.setAttribute("role", "menuitem");
    disabled.setAttribute("aria-disabled", "true");
    const item2 = document.createElement("button");
    item2.setAttribute("role", "menuitem");
    item2.addEventListener("click", second);
    menu.append(item1, disabled, item2);
    document.body.append(menu);
    cleanups.push(() => menu.remove());

    expect(selectOpenMenuItem(1, document.body)).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(selectOpenMenuItem(2, document.body)).toBe(true);
    expect(second).toHaveBeenCalledTimes(1);

    // Editable target (e.g. search field inside a menu) is never intercepted.
    const input = document.createElement("input");
    menu.append(input);
    expect(selectOpenMenuItem(1, input)).toBe(false);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("confirms ConfirmDialog on mod+enter and on a custom nav.confirmDialog binding", () => {
    const onAction = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog open title="Delete?" action="Delete" onAction={onAction} onCancel={onCancel}>
        This removes the item.
      </ConfirmDialog>,
    );
    fireEvent.keyDown(document.body, { key: "Enter", code: "Enter", ctrlKey: true });
    expect(onAction).toHaveBeenCalledTimes(1);

    saveShortcut("nav.confirmDialog", ["mod+alt+y"]);
    fireEvent.keyDown(document.body, { key: "y", code: "KeyY", ctrlKey: true, altKey: true });
    expect(onAction).toHaveBeenCalledTimes(2);
    expect(onCancel).not.toHaveBeenCalled();

    // Ensure fixed hotkey still cleans up cleanly.
    const spy = vi.fn();
    cleanups.push(registerHotkey("mod+alt+y", spy));
  });
});
