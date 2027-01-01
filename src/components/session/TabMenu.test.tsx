import type { ReactNode } from "react";
import type { SessionEntry } from "@/types/session";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import { fileManager } from "@/lib/platform";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";

vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { invoke: backend.invoke, Channel: class {} };
});
vi.mock("@tauri-apps/api/event", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { listen: backend.listen };
});
const native = vi.hoisted(() => ({ ask: vi.fn(async () => true), reveal: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(), open: vi.fn() }));
// "ask" is the app's own confirmation (PRO-400), not the system alert.
vi.mock("@/lib/confirm", () => ({ confirmInApp: native.ask, chooseInApp: vi.fn(async () => "action") }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: native.reveal, openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ isPermissionGranted: async () => true, requestPermission: async () => "granted", sendNotification: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: async () => undefined, label: "main" }) }));
vi.mock("@/lib/terminalWebgl", () => ({ showWebgl: vi.fn(), hideWebgl: vi.fn(), recoverWebgl: vi.fn() }));
// The menu's parts drawn in place, submenus open: what is offered is what is in the document.
vi.mock("@/components/ui/menu", () => {
  const Item = ({ children, onSelect, disabled }: { children: ReactNode; onSelect?: () => void; disabled?: boolean }) => (
    <div role="menuitem" aria-disabled={disabled || undefined} onClick={() => !disabled && onSelect?.()}>{children}</div>
  );
  const Pass = ({ children }: { children: ReactNode }) => <>{children}</>;
  return {
    ContextMenu: Pass,
    ContextMenuTrigger: Pass,
    ContextMenuContent: Pass,
    MenuKbd: () => null,
    ContextMenuItem: Item,
    ContextMenuCheckboxItem: ({ children, checked, onCheckedChange, disabled }: { children: ReactNode; checked?: boolean; onCheckedChange?: (on: boolean) => void; disabled?: boolean }) => (
      <div role="menuitemcheckbox" aria-checked={!!checked} aria-disabled={disabled || undefined} onClick={() => !disabled && onCheckedChange?.(!checked)}>{children}</div>
    ),
    ContextMenuSubTrigger: ({ children, disabled }: { children: ReactNode; disabled?: boolean }) => <div role="menuitem" aria-haspopup="menu" aria-disabled={disabled || undefined}>{children}</div>,
    ContextMenuLabel: ({ children }: { children: ReactNode }) => <div role="note">{children}</div>,
    ContextMenuSeparator: () => <hr />,
    ContextMenuSub: Pass,
    ContextMenuSubContent: Pass,
    MenuShortcut: () => null,
  };
});

const { backend, FEATURE } = await import("@/test/tabsBackend");
const { bootSessions, refreshSessions, selectSession, useSessionStore, getSessionStore } = await import("@/lib/sessions");
const { bootBrowser, isPanelBrowserPage, refreshBrowserPages } = await import("@/lib/browser");
const { dropSessionTerminals, openTerminal, setSelectedAgent, getTerminalState } = await import("@/lib/terminal");
const { getTabState, layoutOf, resetTabLayouts } = await import("@/lib/tabLayouts");
const { useTabRow } = await import("@/lib/sessionTabs");
const { useDialogs, closeAgentHandoff } = await import("@/lib/dialogs");
const { TabMenuItems } = await import("./TabMenu");
const { agent } = await import("@/lib/api");
const { peekInstance, disposeInstance } = await import("@/lib/terminal");
const { resetTabViews, tabViewOf, useTabViews } = await import("@/lib/tabViews");
const { TerminalView } = await import("@/components/terminal/TerminalView");
const { forgetAgentAccounts, takeAgentAccounts } = await import("@/lib/useSessionAgent");

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

/** The menu of one tab of the open session's workspace, and which dialog it asked for. */
function Menu(props: { tab: string; readOnlyReason?: string }) {
  const store = useSessionStore();
  const session = store.sessions.find((candidate) => candidate.id === store.selectedSessionId);
  // Archiving the open session leaves none open.
  return session ? <SessionTabMenu session={session} {...props} /> : null;
}

function SessionTabMenu({ session, tab, readOnlyReason }: { session: SessionEntry; tab: string; readOnlyReason?: string }) {
  const row = useTabRow(session);
  const dialogs = useDialogs();
  const target = row.tabs.find((candidate) => candidate.key === tab);
  const selected = getTerminalState().selected[session.id] ?? null;
  return (
    <>
      {target ? <TabMenuItems row={row} tab={target} selected={selected} readOnlyReason={readOnlyReason} /> : null}
      <output data-testid="asked">{JSON.stringify({ rename: dialogs.renameTab, close: dialogs.closeTabs, handoff: dialogs.agentHandoff })}</output>
      <output data-testid="row">{row.tabs.map((item) => item.key).join(",")}</output>
    </>
  );
}

const items = () => screen.getAllByRole("menuitem").map((item) => item.textContent?.trim() ?? "");
const item = (name: string) => screen.getAllByRole("menuitem").find((candidate) => candidate.textContent?.trim() === name)!;
const offered = (name: string) => items().includes(name);
const choose = async (name: string) => {
  fireEvent.click(item(name));
  await flush();
};
const order = () => screen.getByTestId("row").textContent!.split(",");
const asked = () => JSON.parse(screen.getByTestId("asked").textContent!);
const layout = () => layoutOf(getTabState(), FEATURE);

let shell = "";

beforeEach(async () => {
  closeAgentHandoff();
  backend.reset();
  await bootSessions();
  await refreshSessions();
  dropSessionTerminals(["a", "b", "other"]);
  await bootBrowser();
  await refreshBrowserPages();
  resetTabLayouts();
  shell = (await openTerminal("a", FEATURE)).id;
  selectSession("a");
  setSelectedAgent("a", "a1");
  backend.calls = [];
  native.ask.mockClear();
  native.reveal.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => undefined) } });
});

afterEach(() => {
  cleanup();
  disposeInstance("tab:b1");
  resetTabViews();
  resetExperimentalSettingsForTests();
  vi.restoreAllMocks();
});

describe("a tab's right-click menu", () => {
  it.each([["a1", "codex", "Codex"], ["a2", "claude", "Claude Code"], ["b1", "claude", "Claude Code"]])("hands off the clicked tab %s in its own workspace", async (id, harness, name) => {
    const session = id === "b1" ? "b" : "a";
    selectSession(session);
    if (session === "b") setSelectedAgent("b", "b1");
    render(<Menu tab={`agent:${id}`} />);
    await choose(`Hand off to ${name}`);
    const request = asked().handoff;
    expect(request).toMatchObject({ harness, source: { id }, session: { id: session, cwd: FEATURE } });
    expect(backend.callsOf("add_tab")).toEqual([]);
    expect(getTerminalState().selected.a).toEqual({ kind: "agent", id: "a1" });
    await choose(`Hand off to ${name}`);
    expect(asked().handoff).toEqual(request);
  });
  it("hides handoff when the counterpart is not installed", () => {
    const store = getSessionStore();
    const codex = store.harnesses.find((harness) => harness.id === "codex")!;
    const available = codex.available;
    codex.available = false;
    try {
      render(<Menu tab="agent:a1" />);
      expect(offered("Hand off to Codex")).toBe(false);
    } finally { codex.available = available; }
  });
  it.each([
    { name: "PTY Codex", harness: "codex", transport: "pty" },
    { name: "native Codex", harness: "codex", transport: "experimentalCodexStdio" },
    { name: "Claude", harness: "claude", transport: "pty" },
  ] as const)("switches an unmounted $name tab and reuses its attachment when opened", async ({ harness, transport }) => {
    noteExperimentalSettings({ nativeCodex: false, experimentalChatTerminalHandoff: true });
    // Draw the actual menu, but no SessionView or TerminalView for the tab.
    const target = backend.sessions.find((entry) => entry.id === "b")!;
    Object.assign(target.tabs[0], { harness, transport });
    await refreshSessions();
    const tab = getSessionStore().sessions.find((entry) => entry.id === "b")!.tabs[0];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() =>
      new Proxy({}, { get: () => () => ({ width: 8, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }), set: () => true })) as never);
    window.matchMedia ??= (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })) as never;
    vi.spyOn(agent, "tabPane").mockResolvedValue({ sessionId: "b", tabId: "b1", paneId: "tab:b1", command: harness, harness });
    const handoff = vi.spyOn(agent, "tabToTerminal").mockResolvedValue(true);
    expect(peekInstance("tab:b1")).toBeUndefined();
    selectSession("b");
    render(<Menu tab="agent:b1" />);
    const view = renderHook(useTabViews);

    await choose("Switch to terminal view");
    await waitFor(() => {
      expect(view.result.current.errors.b1).toBeNull();
      expect(tabViewOf(tab)).toBe("terminal");
    });
    expect(getSessionStore().selectedSessionId).toBe("b");
    expect(handoff).toHaveBeenCalledTimes(transport === "experimentalCodexStdio" ? 1 : 0);
    expect(backend.callsOf("pty_attach_sized")).toHaveLength(1);
    expect(backend.callsOf("pty_attach_sized")[0].id).toBe("tab:b1");
    const attached = peekInstance("tab:b1")!;
    expect(attached.el.isConnected).toBe(false);

    // Opening the destination later uses the already attached terminal.
    render(<TerminalView id="tab:b1" visible />);
    expect(peekInstance("tab:b1")).toBe(attached);
    expect(attached.el.isConnected).toBe(true);
    await flush();
    expect(backend.callsOf("pty_attach_sized")).toHaveLength(1);
  });

  it("hides Switch to terminal view by default when Experimental Chat↔Terminal handoff is off", () => {
    noteExperimentalSettings({ nativeCodex: false, experimentalChatTerminalHandoff: false });
    render(<Menu tab="agent:a3" />);
    expect(offered("Switch to terminal view")).toBe(false);
    expect(offered("Switch to chat view")).toBe(false);
  });

  it("offers an agent tab everything that applies to one, and nothing that does not", () => {
    noteExperimentalSettings({ nativeCodex: false, experimentalChatTerminalHandoff: true });
    render(<Menu tab="agent:a3" />);
    // The design's four groups (PRO-381, 03.14), then More › with everything else, then closing.
    expect(items()).toEqual([
      "Rename chat…",
      "Mark as unread",
      "Pin tab",
      "Mute notifications for this tab",
      "Move to the right pane",
      "Switch to terminal view",
      "Fork to new tab",
      "Copy concise transcript",
      "Copy full transcript",
      "Copy link to this tab",
      "Restart agent",
      "More",
      "Duplicate tab",
      "Fork conversation to new session",
      "Hand off to Codex",
      "Open in floating window",
      "Copy",
      "Tab title",
      "Working directory",
      "Conversation id",
      `Reveal working directory in ${fileManager}`,
      "Skills for this agent…",
      "Session “Session a”",
      "Archive",
      "Share…",
      "Link to issue…",
      "Link pull request…",
      "Delete…",
      "Move tab",
      "Move tab left",
      "Move tab right",
      "Move to start",
      "Move to end",
      "Close tabs to the right…",
      "Close tabs to the left…",
      "Close idle tabs…",
      "Close all tabs…",
      "New agent tab",
      "Claude Code",
      "Codex",
      "Gemininot installed",
      "New terminal",
      "New browser tab",
      "Close tab",
      "Close other tabs",
    ]);
    // An agent that is not installed cannot be opened.
    expect(item("Gemininot installed").getAttribute("aria-disabled")).toBe("true");
  });

  it("offers a terminal and a browser page their own actions", () => {
    const { unmount } = render(<Menu tab={`terminal:${shell}`} />);
    for (const absent of ["Switch to terminal view", "Fork conversation to new session", "Open in floating window", "Restart agent", "Restart shell", "Reload", "Conversation id", "Page address", "Skills for this agent…", "Mute notifications for this tab"]) {
      expect(offered(absent)).toBe(false);
    }
    for (const present of ["Rename tab…", "Duplicate tab", "Working directory", `Reveal working directory in ${fileManager}`, "Session “Session a”", "Pin tab", "Close tab"]) expect(offered(present)).toBe(true);
    // An exited shell can be started again.
    act(() => backend.emit("pty_exit", { id: shell, code: 1 }));
    expect(offered("Restart shell")).toBe(true);
    unmount();

    render(<Menu tab="browser:page-feature" />);
    for (const present of ["Reload", "Page address", "Tab title", "Duplicate tab", "Pin tab"]) expect(offered(present)).toBe(true);
    // A page belongs to the workspace, not to a session or a folder of its own.
    for (const absent of ["Working directory", `Reveal working directory in ${fileManager}`, "Session “Session a”", "Restart agent", "Mute notifications for this tab", "Fork conversation to new session"]) {
      expect(offered(absent)).toBe(false);
    }
  });

  it("offers a tab what applies to what runs in its terminal now", async () => {
    const entry = (id: string) => backend.sessions.find((session) => session.id === "a")!.tabs.find((candidate) => candidate.id === id)!;
    // a2's agent left its terminal: the tab is a terminal. a3's agent was started by hand in its terminal.
    Object.assign(entry("a2"), { front: "terminal", terminalTitle: "Terminal 4" });
    Object.assign(entry("a3"), { front: "by_hand" });
    await refreshSessions();
    const terminal = render(<Menu tab="agent:a2" />);
    // There is no agent in it to fork from, restart or give skills to.
    for (const absent of ["Fork conversation to new session", "Restart agent", "Skills for this agent…", "Switch to terminal view"]) expect(offered(absent)).toBe(false);
    // It is the session's tab all the same: its last conversation is one switch away, and it floats and mutes like one.
    for (const present of ["Rename tab…", "Switch to chat view", "Duplicate tab", "Open in floating window", "Mute notifications for this tab", "Pin tab", "Close tab"]) expect(offered(present)).toBe(true);
    terminal.unmount();

    render(<Menu tab="agent:a3" />);
    // The reader started it, so the reader restarts it; everything else of an agent's applies.
    expect(offered("Restart agent")).toBe(false);
    for (const present of ["Switch to chat view", "Fork conversation to new session", "Conversation id", "Skills for this agent…"]) expect(offered(present)).toBe(true);
  });

  it("leaves out what does not apply at the ends of the row, and turns off a move that goes nowhere", () => {
    const first = render(<Menu tab="agent:a1" />);
    expect(offered("Close tabs to the left…")).toBe(false);
    expect(offered("Close tabs to the right…")).toBe(true);
    expect(item("Move tab left").getAttribute("aria-disabled")).toBe("true");
    expect(item("Move to start").getAttribute("aria-disabled")).toBe("true");
    expect(item("Move tab right").getAttribute("aria-disabled")).toBeNull();
    // Nothing has been closed, so there is nothing to reopen; no title of the reader's to reset.
    expect(offered("Reopen closed tab")).toBe(false);
    expect(offered("Reset title")).toBe(false);
    first.unmount();
    render(<Menu tab={`terminal:${shell}`} />);
    expect(offered("Close tabs to the right…")).toBe(false);
    expect(item("Move to end").getAttribute("aria-disabled")).toBe("true");
  });

  it("names the session a tab belongs to, and acts on that session", async () => {
    selectSession("b");
    render(<Menu tab="agent:b1" />);
    expect(offered("Session “Session b”")).toBe(true);
    await choose("Archive");
    expect(backend.calls.find((call) => call.command === "set_session_archived")?.args).toEqual({ sessionId: "b", archived: true });
  });

  it("acts on the tab that was clicked, not the one on screen", async () => {
    render(<Menu tab="agent:a2" />);
    await choose("Pin tab");
    expect(layout().pinned).toEqual(["agent:a2"]);
    expect(order()[0]).toBe("agent:a2");
    expect(offered("Unpin tab")).toBe(true);
    await choose("Mute notifications for this tab");
    expect(layout().muted).toEqual(["agent:a2"]);
    expect(offered("Unmute notifications for this tab")).toBe(true);
    await choose("Unpin tab");
    expect(layout().pinned).toEqual([]);

    await choose("Move to end");
    expect(order().at(-1)).toBe("agent:a2");
    await choose("Move tab left");
    expect(order().at(-2)).toBe("agent:a2");

    await choose("Tab title");
    // Copied through the system clipboard: the webview's refuses a write from a menu.
    const copied = () => backend.callsOf("copy_text").at(-1);
    expect(copied()).toEqual({ text: "Fix flaky test" });
    await choose("Working directory");
    expect(copied()).toEqual({ text: FEATURE });
    await choose(`Reveal working directory in ${fileManager}`);
    expect(native.reveal).toHaveBeenCalledWith(FEATURE);

    await choose("Fork conversation to new session");
    expect(backend.calls.find((call) => call.command === "fork_session")?.args).toEqual({ sessionId: "a", tabId: "a2" });
    // The open tab was never touched.
    expect(getTerminalState().selected.a).toEqual({ kind: "agent", id: "a1" });

    await choose("Fork to new tab");
    expect(backend.calls.find((call) => call.command === "fork_tab")?.args).toEqual({ sessionId: "a", tabId: "a2" });
  });

  it.each([
    { status: "idle", markedUnread: true, readOnly: false, disabled: true },
    { status: "idle", markedUnread: false, readOnly: false, disabled: false },
    { status: "completed", markedUnread: false, readOnly: false, disabled: true },
    { status: "completed", markedUnread: true, readOnly: false, disabled: true },
    { status: "idle", markedUnread: false, readOnly: true, disabled: true },
    { status: "idle", markedUnread: true, readOnly: true, disabled: true },
  ] as const)("Mark as unread: $status, markedUnread=$markedUnread, readOnly=$readOnly", async ({ status, markedUnread, readOnly, disabled }) => {
    Object.assign(backend.sessions.find((entry) => entry.id === "a")!.tabs[0], { status, markedUnread });
    await refreshSessions();
    render(<Menu tab="agent:a1" readOnlyReason={readOnly ? "View only" : undefined} />);

    expect(item("Mark as unread").getAttribute("aria-disabled")).toBe(disabled ? "true" : null);
    await choose("Mark as unread");
    expect(backend.callsOf("set_tab_unread")).toEqual(disabled ? [] : [{ sessionId: "a", tabId: "a1", unread: true }]);
  });

  it("does what the design's new items say (PRO-381)", async () => {
    const at = (seq: number, payload: object) => ({ id: `e${seq}`, sessionId: "a", tabId: "a2", harness: "codex", seq, ts: "2026-11-16T10:00:00Z", payload });
    backend.events["a/a2"] = [
      at(1, { type: "user_message", text: "Why is the test flaky?", queued: false }),
      at(2, { type: "turn_started" }),
      at(3, { type: "turn_completed", status: "ok", finalText: "It races the clock.", authFailed: false }),
    ];
    render(<Menu tab="agent:a2" />);
    const copied = () => backend.callsOf("copy_text").at(-1);

    await choose("Mark as unread");
    expect(backend.callsOf("set_tab_unread")).toEqual([{ sessionId: "a", tabId: "a2", unread: true }]);

    await choose("Copy link to this tab");
    expect(copied()).toEqual({ text: "terminalx://tab/a/a2" });

    await choose("Copy concise transcript");
    await waitFor(() => expect(copied()).toEqual({ text: "## You\n\nWhy is the test flaky?\n\n## Codex\n\nIt races the clock." }));
    await choose("Copy full transcript");
    await waitFor(() => expect(copied()).toEqual({ text: "## You\n\nWhy is the test flaky?\n\n## Codex\n\nIt races the clock." }));

    // One pane: the tab splits off to the right; from there it goes back to the left.
    await choose("Move to the right pane");
    expect(layout().panes?.find((pane) => pane.id === "right")?.tabs).toEqual(["agent:a2"]);
    expect(offered("Move to the left pane")).toBe(true);
    // Closing keeps the menu's own colour: it is no destructive act.
    expect(item("Close tab").className ?? "").not.toContain("destructive");
  });

  it("opens a third pane at the right and then names each pane by its place", async () => {
    const first = render(<Menu tab="agent:a2" />);
    await choose("Move to the right pane");
    first.unmount();
    render(<Menu tab="agent:a3" />);
    // Two panes: the other one by its side, and a new one.
    expect(offered("Move to the right pane")).toBe(true);
    await choose("Move to a new pane");
    expect(layout().panes?.map((pane) => pane.id)).toEqual(["left", "right", "third"]);
    expect(layout().panes?.[2].tabs).toEqual(["agent:a3"]);
    // Three panes: the others by their place. The tab is its pane's only one,
    // so a new pane would only close this one: none is offered.
    expect(offered("Move to pane 1")).toBe(true);
    expect(offered("Move to pane 2")).toBe(true);
    expect(offered("Move to pane 3")).toBe(false);
    expect(offered("Move to a new pane")).toBe(false);
    await choose("Move to pane 1");
    expect(layout().panes?.map((pane) => pane.id)).toEqual(["left", "right"]);
  });

  it("shows an empty-chat toast when copying transcript from a tab with no messages (PRO-232)", async () => {
    const { getErrorToasts, dismissError } = await import("@/lib/errorToasts");
    for (const toast of [...getErrorToasts()]) dismissError(toast.id);
    backend.events["a/a1"] = [];
    render(<Menu tab="agent:a1" />);
    await choose("Copy concise transcript");
    await waitFor(() => {
      const toast = getErrorToasts().find((entry) => entry.key === "copy-transcript:a:a1");
      expect(toast?.title).toBe("Nothing to copy — this chat has no messages yet");
      expect(toast?.tone).toBe("warning");
    });
  });

  it("says so when a copy or a restart from the menu fails", async () => {
    const { getErrorToasts, dismissError } = await import("@/lib/errorToasts");
    const clipboard = await import("@/lib/clipboard");
    vi.spyOn(clipboard, "copyText").mockRejectedValue(new Error("the clipboard is in use"));
    render(<Menu tab="agent:a1" />);
    await choose("Working directory");
    await waitFor(() => expect(getErrorToasts().map(({ action, cause }) => [action, cause])).toContainEqual(["Couldn't copy", "the clipboard is in use"]));
    native.reveal.mockRejectedValueOnce(new Error("no such folder"));
    await choose(`Reveal working directory in ${fileManager}`);
    await waitFor(() => expect(getErrorToasts().map(({ action, cause }) => [action, cause])).toContainEqual([`Opening the folder in ${fileManager} failed`, "no such folder"]));
    for (const toast of [...getErrorToasts()]) dismissError(toast.id);
  });

  it("opens the rename dialog, and offers to reset a title the reader gave", async () => {
    render(<Menu tab="browser:page-feature" />);
    await choose("Rename tab…");
    expect(asked().rename).toEqual({ sessionId: "a", tab: "browser:page-feature" });
    const { renamePeer, workspaceRow } = await import("@/lib/tabActions");
    const row = workspaceRow(getSessionStore().sessions.find((session) => session.id === "a")!);
    await act(async () => void (await renamePeer(row, row.tabs.find((tab) => tab.key === "browser:page-feature")!, "Preview")));
    expect(offered("Reset title")).toBe(true);
    await choose("Reset title");
    expect(layout().titles).toEqual({});
    expect(offered("Reset title")).toBe(false);
  });

  it("asks before a bulk close rather than closing", async () => {
    render(<Menu tab="agent:a2" />);
    await choose("Close other tabs");
    expect(asked().close).toEqual({ sessionId: "a", action: "others", tab: "agent:a2" });
    expect(backend.callsOf("remove_tab")).toEqual([]);
  });

  it("closes the tab, then offers to reopen it", async () => {
    render(<Menu tab="agent:a3" />);
    await choose("Close tab");
    expect(backend.callsOf("remove_tab")).toEqual([{ sessionId: "a", tabId: "a3" }]);
    cleanup();
    render(<Menu tab="agent:a1" />);
    expect(offered("Reopen closed tab")).toBe(true);
    await choose("Reopen closed tab");
    expect(backend.callsOf("reopen_tab")).toEqual([{ sessionId: "a", tabId: "a3" }]);
    expect(order()).toContain("agent:a3");
  });

  it("opens a new tab directly after the one clicked", async () => {
    render(<Menu tab="agent:a1" />);
    await choose("New terminal");
    expect(order()[1]).toMatch(/^terminal:a:/);
    await choose("Codex");
    expect(order()[1]).toMatch(/^agent:new-/);
    expect(backend.callsOf("add_tab").at(-1)).toMatchObject({ sessionId: "a", tab: { harness: "codex" } });
    // A page opens in the right panel, so the row stays as it was.
    const before = order();
    await choose("New browser tab");
    expect(backend.callsOf("browser_open_tab")).toHaveLength(1);
    expect(isPanelBrowserPage(backend.pages.at(-1)!.id)).toBe(true);
    expect(order()).toEqual(before);
    // A duplicate sits next to its original.
    cleanup();
    render(<Menu tab="agent:a2" />);
    const at = order().indexOf("agent:a2");
    await choose("Duplicate tab");
    expect(order()[at + 1]).toMatch(/^agent:new-/);
  });

  it("asks before restarting an agent that is working", async () => {
    render(<Menu tab="agent:a2" />);
    native.ask.mockResolvedValueOnce(false);
    await choose("Restart agent");
    expect(native.ask).toHaveBeenCalledTimes(1);
    expect((native.ask.mock.calls as unknown[][])[0][0]).toMatchObject({ title: "Restart the agent?", action: "Restart", destructive: true });
    expect(backend.callsOf("stop_tab")).toEqual([]);
    await choose("Restart agent");
    expect(backend.callsOf("stop_tab")).toEqual([{ sessionId: "a", tabId: "a2" }]);
    // An idle one is restarted without a question.
    cleanup();
    native.ask.mockClear();
    render(<Menu tab="agent:a1" />);
    await choose("Restart agent");
    expect(native.ask).not.toHaveBeenCalled();
    expect(backend.callsOf("stop_tab").at(-1)).toEqual({ sessionId: "a", tabId: "a1" });
  });

  it("shows what a viewer may not use, off, with the reason", async () => {
    const reason = "View only: this session is shared with you to watch.";
    render(<Menu tab="agent:a2" readOnlyReason={reason} />);
    expect(screen.getByRole("note").textContent).toBe(reason);
    const off = ["Rename chat…", "Mark as unread", "Duplicate tab", "Fork conversation to new session", "Hand off to Claude Code", "Restart agent", "Pin tab", "Mute notifications for this tab", "Archive", "Delete…", "Move tab right", "Close tab", "Close other tabs", "Close all tabs…", "New agent tab", "New terminal", "New browser tab"];
    for (const name of off) expect(item(name).getAttribute("aria-disabled")).toBe("true");
    // Looking is still allowed.
    for (const name of ["Tab title", "Working directory", `Reveal working directory in ${fileManager}`, "Skills for this agent…"]) expect(item(name).getAttribute("aria-disabled")).toBeNull();
    for (const name of ["Close tab", "Pin tab", "New terminal", "Duplicate tab"]) await choose(name);
    expect(backend.calls.filter((call) => ["remove_tab", "set_tab_layout", "pty_spawn", "add_tab"].includes(call.command))).toEqual([]);
  });
});

// #980: Switch account restarts the tab's agent on another account and resumes the conversation.
describe("Switch account", () => {
  const WORK = "0123456789abcdef";
  const account = (id: string, label: string) => ({ id, agent: "claude" as const, kind: "subscription" as const, label, email: null, plan: null, organization: null, local: id === "local", isDefault: id === "local", missing: false, addedAt: null });
  const claude = (accounts: ReturnType<typeof account>[]) => act(() => takeAgentAccounts({ agent: "claude", accounts, defaultAccount: "local", projectDefaults: {} }));
  afterEach(() => forgetAgentAccounts());

  it("is not offered with one account", async () => {
    claude([account("local", "This Mac's login")]);
    render(<Menu tab="agent:a3" />);
    await flush();
    expect(offered("Switch account")).toBe(false);
  });

  it("lists the agent's other accounts and switches the tab to the one chosen", async () => {
    claude([account("local", "This Mac's login"), account(WORK, "Work · Max")]);
    // Its turn has ended: nothing is cut off by the restart.
    backend.sessions[0].tabs[2].status = "idle";
    await refreshSessions();
    render(<Menu tab="agent:a3" />);
    await flush();
    expect(item("Switch account").getAttribute("aria-disabled")).toBeNull();
    // The tab runs on This Mac's login: only the other is offered.
    expect(offered("This Mac's login")).toBe(false);
    await choose("Work · Max");
    expect(backend.callsOf("tab_resume_conversation")).toEqual([{ sessionId: "a", tabId: "a3", harness: "claude", providerSessionId: "conversation-a3", account: WORK }]);
  });

  it("is off before there is a conversation to continue, and while a turn waits or runs", async () => {
    claude([account("local", "This Mac's login"), account(WORK, "Work · Max")]);
    const { unmount } = render(<Menu tab="agent:a1" />);
    await flush();
    expect(item("Switch account").getAttribute("aria-disabled")).toBe("true");
    unmount();
    // a3 waits for an answer: its turn is open.
    render(<Menu tab="agent:a3" />);
    await flush();
    expect(item("Switch account").getAttribute("aria-disabled")).toBe("true");
  });
});
