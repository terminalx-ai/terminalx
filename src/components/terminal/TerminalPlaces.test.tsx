import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pty = vi.hoisted(() => ({
  spawn: vi.fn().mockResolvedValue(undefined),
  kill: vi.fn().mockResolvedValue(undefined),
  setDocked: vi.fn(),
  detachAll: vi.fn().mockResolvedValue(undefined),
  busy: vi.fn().mockResolvedValue([]),
}));
const confirmInApp = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock("@/lib/confirm", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/confirm")>()), confirmInApp }));
vi.mock("@/lib/api", () => ({ pty, errorMessage: (e: unknown) => String(e) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./TerminalView", () => ({
  TerminalView: ({ id, visible }: { id: string; visible: boolean }) => <div data-testid="terminal-view" data-id={id} data-visible={visible} tabIndex={-1} />,
}));

import { TerminalDock } from "./TerminalDock";
import { TooltipProvider } from "@/components/ui/tooltip";
import { setPrefs } from "@/lib/prefs";
import { resetDockPlaces } from "@/lib/dockPlaces";
import { dropSessionTerminals, getInstance, openTerminal, type TerminalInstance } from "@/lib/terminal";
import { registerShortcut, runShortcut } from "@/lib/hotkeys";

const drawer = (open: boolean) => ({ open, maximized: false, onToggleMaximize: () => {}, onClose: () => {} });
const Both = ({ drawerOpen = true, panel = true }: { drawerOpen?: boolean; panel?: boolean }) => (
  <TooltipProvider>
    <div data-testid="under-chat"><TerminalDock sessionId="s1" cwd="/repo" drawer={drawer(drawerOpen)} /></div>
    {panel && <div data-testid="in-panel"><TerminalDock sessionId="s1" cwd="/repo" /></div>}
  </TooltipProvider>
);
const views = (place: "under-chat" | "in-panel") => within(screen.getByTestId(place)).queryAllByTestId("terminal-view");
const live = (place: "under-chat" | "in-panel") => views(place).filter((view) => view.dataset.visible === "true").map((view) => view.dataset.id);
/** Every shell has one screen in the window: drawn in two places, the second would take it from the first. */
const drawnOnce = () => {
  const ids = screen.queryAllByTestId("terminal-view").map((view) => view.dataset.id);
  expect(new Set(ids).size).toBe(ids.length);
};
const shell = (n: number) => openTerminal("s1", "/repo", 80, 12, { id: `s1:dock-${n}`, title: `Terminal ${n}`, docked: true });

beforeEach(() => {
  dropSessionTerminals(["s1"]);
  resetDockPlaces();
  vi.clearAllMocks();
  setPrefs({ panelTerminalOpen: false, terminalDrawerOpen: false });
});
afterEach(cleanup);

describe("a session's terminals in the right panel and in the drawer", () => {
  it("has the same tabs in both places", async () => {
    await shell(1);
    await shell(2);
    render(<Both />);
    for (const place of ["under-chat", "in-panel"] as const) {
      expect(within(screen.getByTestId(place)).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Setup", "Run", "Terminal 1", "Terminal 2", "Device"]);
    }
  });

  it("keeps a shell where it is shown, and says so in the other place instead of a blank", async () => {
    await shell(1);
    render(<Both />);
    expect(live("under-chat")).toEqual(["s1:dock-1"]);
    act(() => setPrefs({ panelTerminalOpen: true }));
    drawnOnce();
    expect(live("under-chat")).toEqual(["s1:dock-1"]);
    expect(live("in-panel")).toEqual([]);
    expect(within(screen.getByTestId("in-panel")).getByTestId("terminal-elsewhere").textContent).toContain("under the chat");
    // Show here moves the same shell, still running.
    fireEvent.click(within(screen.getByTestId("in-panel")).getByRole("button", { name: "Show here" }));
    drawnOnce();
    expect(live("in-panel")).toEqual(["s1:dock-1"]);
    expect(live("under-chat")).toEqual([]);
    expect(within(screen.getByTestId("under-chat")).getByTestId("terminal-elsewhere").textContent).toContain("right panel");
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it("moves a shell to the place whose tab is clicked, and shows two shells side by side in the two places", async () => {
    await shell(1);
    await shell(2);
    render(<Both />);
    act(() => setPrefs({ panelTerminalOpen: true }));
    fireEvent.click(within(screen.getByTestId("under-chat")).getByRole("tab", { name: "Terminal 1" }));
    fireEvent.click(within(screen.getByTestId("in-panel")).getByRole("tab", { name: "Terminal 2" }));
    drawnOnce();
    expect(live("under-chat")).toEqual(["s1:dock-1"]);
    expect(live("in-panel")).toEqual(["s1:dock-2"]);
    fireEvent.click(within(screen.getByTestId("in-panel")).getByRole("tab", { name: "Terminal 1" }));
    drawnOnce();
    expect(live("in-panel")).toEqual(["s1:dock-1"]);
  });

  it("opens a new shell where its + was pressed, leaving the other place on its own", async () => {
    await shell(1);
    render(<Both />);
    act(() => setPrefs({ panelTerminalOpen: true }));
    await act(async () => fireEvent.click(within(screen.getByTestId("in-panel")).getByRole("button", { name: "New terminal" })));
    drawnOnce();
    expect(live("under-chat")).toEqual(["s1:dock-1"]);
    expect(live("in-panel")).toHaveLength(1);
    expect(live("in-panel")).not.toEqual(["s1:dock-1"]);
  });

  it("hands every shell to the place that is still open", async () => {
    await shell(1);
    const { rerender } = render(<Both />);
    act(() => setPrefs({ panelTerminalOpen: true }));
    rerender(<Both drawerOpen={false} />);
    drawnOnce();
    expect(live("in-panel")).toEqual(["s1:dock-1"]);
    rerender(<Both drawerOpen panel={false} />);
    drawnOnce();
    expect(live("under-chat")).toEqual(["s1:dock-1"]);
    expect(screen.queryByTestId("terminal-elsewhere")).toBeNull();
  });
});

describe("closing and clearing a docked shell", () => {
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const view = (id: string) => screen.getAllByTestId("terminal-view").find((node) => node.dataset.id === id)!;
  const split = async () => {
    await shell(1);
    await shell(2);
    render(<Both panel={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Terminal 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Split terminal" }));
    expect(live("under-chat")).toEqual(["s1:dock-1", "s1:dock-2"]);
  };

  it.each([["the tab's ×", "Close Terminal 1"], ["Close active terminal", "Close active terminal"]])("asks before %s ends a running command", async (_, button) => {
    await shell(2);
    await shell(1);
    act(() => setPrefs({ panelTerminalOpen: true }));
    render(<TooltipProvider><TerminalDock sessionId="s1" cwd="/repo" /></TooltipProvider>);
    fireEvent.click(screen.getByRole("tab", { name: "Terminal 1" }));
    pty.busy.mockResolvedValue(["s1:dock-1"]);
    confirmInApp.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: button }));
    await settle();
    expect(confirmInApp).toHaveBeenCalledWith(expect.objectContaining({ title: "Close “Terminal 1” while its command runs?" }));
    expect(pty.kill).not.toHaveBeenCalled();
    // An idle shell closes at once.
    pty.busy.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: button }));
    await settle();
    expect(confirmInApp).toHaveBeenCalledTimes(1);
    expect(pty.kill).toHaveBeenCalledWith("s1:dock-1");
  });

  it("clears and closes the shell in use in a split, not the first one", async () => {
    await split();
    const terms = [1, 2].map((n) => {
      const term = { clear: vi.fn(), focus: vi.fn(), dispose: vi.fn(), options: {}, buffer: { normal: { length: 0 }, alternate: { length: 0 } } };
      getInstance(`s1:dock-${n}`, () => ({ el: document.createElement("div"), term, fit: {} }) as unknown as TerminalInstance);
      return term;
    });
    act(() => view("s1:dock-2").focus());
    fireEvent.click(screen.getByRole("button", { name: "Clear terminal" }));
    expect(terms[1].clear).toHaveBeenCalledTimes(1);
    expect(terms[0].clear).not.toHaveBeenCalled();
    act(() => view("s1:dock-1").focus());
    fireEvent.click(screen.getByRole("button", { name: "Clear terminal" }));
    expect(terms[0].clear).toHaveBeenCalledTimes(1);
  });

  it("takes Close Tab for its own shell while the focus is in it, and leaves the chat's alone", async () => {
    await split();
    const chat = vi.fn();
    const stop = registerShortcut("session.closeTab", chat);
    try {
      act(() => view("s1:dock-2").focus());
      runShortcut("session.closeTab");
      await settle();
      expect(pty.kill).toHaveBeenCalledWith("s1:dock-2");
      expect(chat).not.toHaveBeenCalled();
      // The focus stays in the dock, so one press too many still does not reach the chat.
      expect(screen.getByTestId("under-chat").contains(document.activeElement)).toBe(true);
      act(() => (document.activeElement as HTMLElement).blur());
      runShortcut("session.closeTab");
      expect(chat).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });
});
