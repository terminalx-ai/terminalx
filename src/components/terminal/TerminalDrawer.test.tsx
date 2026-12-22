import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pty = vi.hoisted(() => ({
  spawn: vi.fn().mockResolvedValue(undefined),
  kill: vi.fn().mockResolvedValue(undefined),
  setDocked: vi.fn(),
  detachAll: vi.fn().mockResolvedValue(undefined),
}));
const xterm = vi.hoisted(() => ({ clear: vi.fn(), focus: vi.fn() }));
const setups = vi.hoisted(() => ({ runs: [] as import("@/lib/workspaceSetup").WorkspaceSetup[], shown: null, times: {} }));
vi.mock("@/lib/workspaceSetup", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/workspaceSetup")>()), useWorkspaceSetups: () => setups, rerunSetup: vi.fn(), setupLog: vi.fn() }));
const store = vi.hoisted(() => ({ sessions: [] as unknown[], projects: [] as unknown[] }));
vi.mock("@/lib/sessions", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/sessions")>()), useSessionStore: () => store }));
vi.mock("@/components/session/RunMenu", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/components/session/RunMenu")>()), startAction: vi.fn(), useActionRuns: () => new Map() }));
vi.mock("@/lib/api", () => ({ pty, errorMessage: (e: unknown) => String(e) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/terminal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/terminal")>()),
  peekInstance: (id: string) => (id ? { term: xterm } : undefined),
}));
vi.mock("./TerminalView", () => ({
  TerminalView: ({ id, visible }: { id: string; visible: boolean }) => <div data-testid="terminal-view" data-id={id} data-visible={visible} />,
}));

import { TerminalDrawer, clampDrawerHeight, DRAWER_MIN_HEIGHT } from "./TerminalDrawer";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { dropSessionTerminals } from "@/lib/terminal";

const COLUMN = 800;
const drawer = () => screen.getByTestId("terminal-drawer");
const renderDrawer = () =>
  render(
    <TooltipProvider>
      <div data-testid="column">
        <TerminalDrawer sessionId="s1" cwd="/repo" />
      </div>
    </TooltipProvider>,
  );
const pressToggle = () => fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true });

beforeEach(() => {
  dropSessionTerminals(["s1"]);
  vi.clearAllMocks();
  setPrefs({ terminalDrawerOpen: false, terminalDrawerHeight: 260, panelTerminalOpen: false, shortcuts: {} });
  setups.runs = [];
  store.sessions = [];
  store.projects = [];
  // The chat column is 800px tall, so the drawer may grow to 600px.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const height = this.dataset.testid === "column" ? COLUMN : 0;
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, width: 0, height, toJSON: () => ({}) } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the bottom terminal drawer", () => {
  it("lives under the chat in the middle column, and the right panel no longer has a dock", () => {
    const sessionView = readFileSync(resolve(process.cwd(), "src/components/session/SessionView.tsx"), "utf8");
    const rightPanel = readFileSync(resolve(process.cwd(), "src/components/layout/RightPanel.tsx"), "utf8");
    const chat = sessionView.indexOf("Center column is strictly dedicated");
    const drawerAt = sessionView.indexOf("<TerminalDrawer");
    expect(chat).toBeGreaterThan(-1);
    expect(drawerAt).toBeGreaterThan(chat);
    expect(drawerAt).toBeLessThan(sessionView.indexOf("<PanelPresence side=\"right\""));
    expect(rightPanel).not.toMatch(/<TerminalDock\b/);
  });

  it("opens and closes with Ctrl+` and keeps its terminals mounted while closed", async () => {
    renderDrawer();
    expect(drawer().getAttribute("data-state")).toBe("closed");
    expect(drawer().hasAttribute("inert")).toBe(true);

    await act(async () => pressToggle());
    expect(getPrefs().terminalDrawerOpen).toBe(true);
    expect(drawer().getAttribute("data-state")).toBe("open");
    expect(drawer().hasAttribute("inert")).toBe(false);
    // Opening an empty drawer starts a shell in the session's folder.
    expect(pty.spawn).toHaveBeenCalledWith(expect.stringMatching(/^s1:dock-/), "/repo", 80, 12, undefined, "Terminal 1");
    const view = screen.getByTestId("terminal-view");
    expect(view.dataset.visible).toBe("true");

    await act(async () => pressToggle());
    expect(getPrefs().terminalDrawerOpen).toBe(false);
    expect(drawer().getAttribute("data-state")).toBe("closed");
    // Same element, still mounted, just hidden: nothing remounts or flashes on the way back.
    expect(screen.getByTestId("terminal-view")).toBe(view);
    expect(view.dataset.visible).toBe("false");
    expect(pty.kill).not.toHaveBeenCalled();

    await act(async () => pressToggle());
    expect(screen.getByTestId("terminal-view")).toBe(view);
    expect(pty.spawn).toHaveBeenCalledTimes(1);
  });

  it("closes from its own ×, and a remote dock unfolding leaves it alone", () => {
    renderDrawer();
    act(() => setPrefs({ panelTerminalOpen: true }));
    expect(getPrefs().terminalDrawerOpen).toBe(false);
    act(() => setPrefs({ terminalDrawerOpen: true }));
    fireEvent.click(screen.getByRole("button", { name: "Close terminal drawer" }));
    expect(getPrefs().terminalDrawerOpen).toBe(false);
  });

  it("hands focus to the composer when it closes from inside the terminal", async () => {
    setPrefs({ terminalDrawerOpen: true });
    const composer = document.createElement("textarea");
    composer.setAttribute("data-composer", "");
    document.body.appendChild(composer);
    try {
      renderDrawer();
      const close = screen.getByRole("button", { name: "Close terminal drawer" });
      close.focus();
      expect(document.activeElement).toBe(close);
      await act(async () => pressToggle());
      expect(getPrefs().terminalDrawerOpen).toBe(false);
      expect(document.activeElement).toBe(composer);
    } finally {
      composer.remove();
    }
  });

  it("leaves focus where it is when it closes from outside", async () => {
    setPrefs({ terminalDrawerOpen: true });
    const composer = document.createElement("textarea");
    composer.setAttribute("data-composer", "");
    const other = document.createElement("button");
    document.body.append(composer, other);
    try {
      renderDrawer();
      other.focus();
      await act(async () => pressToggle());
      expect(document.activeElement).toBe(other);
    } finally {
      composer.remove();
      other.remove();
    }
  });

  it("slides unless the system asks for less motion, whether or not the raccoon is hidden", () => {
    setPrefs({ terminalDrawerOpen: true, animations: true });
    const view = renderDrawer();
    expect(drawer().className).toContain("duration-(--duration-panel)");
    act(() => setPrefs({ animations: false }));
    expect(drawer().className).toContain("duration-(--duration-panel)");
    view.unmount();
    setPrefs({ animations: true });
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      renderDrawer();
      expect(drawer().className).not.toContain("duration-(--duration-panel)");
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it("maximizes to 75% of the column and restores, without saving the maximized height", () => {
    setPrefs({ terminalDrawerOpen: true });
    renderDrawer();
    expect(drawer().style.height).toBe("260px");
    const max = screen.getByRole("button", { name: "Maximize terminal height" });
    expect(max.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(max);
    expect(drawer().style.height).toBe(`${COLUMN * 0.75}px`);
    const restore = screen.getByRole("button", { name: "Restore terminal height" });
    expect(restore.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(restore);
    expect(drawer().style.height).toBe("260px");
    expect(getPrefs().terminalDrawerHeight).toBe(260);
  });

  it("clears the active terminal", async () => {
    setPrefs({ terminalDrawerOpen: true });
    renderDrawer();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "New terminal" })));
    fireEvent.click(screen.getByRole("button", { name: "Clear terminal" }));
    expect(xterm.clear).toHaveBeenCalledTimes(1);
  });

  it("resizes from its top edge between 120px and 75% of the column, saving only when the drag ends", () => {
    setPrefs({ terminalDrawerOpen: true });
    renderDrawer();
    const grip = screen.getByRole("separator", { name: "Resize terminal drawer" });
    expect(grip.getAttribute("aria-orientation")).toBe("horizontal");
    expect(grip.getAttribute("aria-valuemin")).toBe(String(DRAWER_MIN_HEIGHT));
    expect(grip.getAttribute("aria-valuemax")).toBe(String(COLUMN * 0.75));

    fireEvent.pointerDown(grip, { clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(grip, { clientY: 100, pointerId: 1 });
    expect(drawer().style.height).toBe("600px");
    expect(getPrefs().terminalDrawerHeight).toBe(260);
    fireEvent.pointerMove(grip, { clientY: 900, pointerId: 1 });
    expect(drawer().style.height).toBe("120px");
    expect(getPrefs().terminalDrawerHeight).toBe(260);
    fireEvent.pointerUp(grip, { clientY: 900, pointerId: 1 });
    expect(getPrefs().terminalDrawerHeight).toBe(120);

    fireEvent.keyDown(grip, { key: "End" });
    expect(grip.getAttribute("aria-valuenow")).toBe("600");
    fireEvent.keyDown(grip, { key: "ArrowDown" });
    expect(grip.getAttribute("aria-valuenow")).toBe("576");
    fireEvent.keyDown(grip, { key: "Home" });
    expect(grip.getAttribute("aria-valuenow")).toBe("120");
  });

  it("clamps any height into 120px … 75% of the column", () => {
    expect(clampDrawerHeight(50, 800)).toBe(120);
    expect(clampDrawerHeight(700, 800)).toBe(600);
    expect(clampDrawerHeight(300, 800)).toBe(300);
    // A column too short for the range still leaves the drawer its minimum.
    expect(clampDrawerHeight(300, 100)).toBe(120);
  });
});
