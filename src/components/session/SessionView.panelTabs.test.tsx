import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionChrome } from "./SessionView";

// Everything a session opens beside its chat is a tab of the right panel. 3a43c2eda took the center's tabs away and left
// diffs, logs and shells selected but drawn nowhere; tests that drew the old strip could not see it. So these mount the
// real SessionView, with the real WorkspacePanes and RightPanel.
const confirm = vi.hoisted(() => ({ answer: true, asked: [] as string[], bodies: [] as (string | undefined)[], busyFails: false }));
vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return {
    Channel: class {},
    convertFileSrc: (path: string) => path,
    invoke: async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "read_text_file") return { content: "text", binary: false, truncated: false, mtimeMs: 1, size: 4 };
      if (command === "file_mtime") return 1;
      if (command === "pty_set_docked") {
        const { id, docked } = args as { id: string; docked: boolean };
        return { id, sessionId: id.split(":")[0], title: "Dev server", cwd: "/repo", exited: false, docked };
      }
      if (command === "pty_busy" && confirm.busyFails) throw new Error("the backend did not answer");
      return backend.invoke(command, args);
    },
  };
});
vi.mock("@tauri-apps/api/event", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { listen: backend.listen };
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(), open: vi.fn() }));
vi.mock("@/lib/confirm", () => ({
  confirmInApp: vi.fn(async ({ title, body }: { title: string; body?: string }) => { confirm.asked.push(title); confirm.bodies.push(body); return confirm.answer; }),
  chooseInApp: vi.fn(async () => "action"),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => undefined), openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ isPermissionGranted: async () => true, requestPermission: async () => "granted", sendNotification: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: async () => undefined, label: "main" }) }));
vi.mock("@/lib/account", () => {
  const account = { status: { state: "signed-out", identity: null, expiresAt: null, lastError: null, organizations: [] } };
  return { useAccount: () => account, getAccount: () => account, subscribeAccount: () => () => undefined, refreshAccount: vi.fn() };
});
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: "dark" }) }));
vi.mock("@/lib/mobileDriver", () => ({ useMobileDrivenTabs: () => new Set<string>() }));
vi.mock("@/lib/models", async (original) => ({ ...(await original<typeof import("@/lib/models")>()), useModels: () => [], loadModels: vi.fn() }));
// Only what draws the content is stubbed: the session view, its panes, the right panel and the stores are the real ones.
vi.mock("@/components/terminal/TerminalView", () => ({
  TerminalView: ({ id, visible, moveToDock }: { id: string; visible: boolean; moveToDock?: boolean }) => <div data-testid={`xterm-${id}`} data-visible={String(visible)} data-dockable={String(!!moveToDock)} />,
  createTerminal: () => undefined,
}));
vi.mock("@/components/browser/BrowserView", () => ({ BrowserView: ({ page }: { page: { id: string } }) => <div data-testid={`browser-${page.id}`} /> }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonRunner: () => null, RaccoonScene: () => null }));
vi.mock("@/components/chat/Composer", () => ({ Composer: () => <textarea data-testid="composer" aria-label="Message" /> }));
vi.mock("@/components/editor/DiffEditorPane", () => ({ DiffEditorPane: ({ entry }: { entry: { name: string } }) => <div data-testid="shown-content">{entry.name}</div> }));
vi.mock("@/components/changes/ConflictView", () => ({ ConflictView: ({ entry }: { entry: { name: string } }) => <div data-testid="shown-content">{entry.name}</div> }));
vi.mock("@/components/changes/CheckLogTab", () => ({ CheckLogTab: ({ entry }: { entry: { name: string } }) => <div data-testid="shown-content">{entry.name}</div> }));
vi.mock("@/components/artifacts/LocalArtifactViewer", () => ({ LocalArtifactViewer: ({ entry }: { entry: { name: string } }) => <div data-testid="shown-content">{entry.name}</div> }));
vi.mock("@/components/changes/PrPanel", () => ({ PrPanel: ({ selectedPr }: { selectedPr?: { number: number } }) => <div data-testid="shown-content">PR #{selectedPr?.number}</div> }));
vi.mock("@/components/editor/EditorPane", () => ({ EditorPane: ({ entry }: { entry: { name: string } }) => <div data-testid="shown-content">{entry.name}</div> }));

const { backend, MAIN, session: sessionEntry, tab } = await import("@/test/tabsBackend");
const { bootSessions, refreshEverything, selectSession, useSessionStore } = await import("@/lib/sessions");
const { getPrefs, setPrefs } = await import("@/lib/prefs");
const { resetTabLayouts } = await import("@/lib/tabLayouts");
const editors = await import("@/lib/editors");
const terminal = await import("@/lib/terminal");
const { resetPanelTabs } = await import("@/lib/panelTab");
const { resetRightPanelDockInit } = await import("@/components/layout/RightPanel");
const { SessionView } = await import("./SessionView");
const { TooltipProvider } = await import("@/components/ui/tooltip");

const S = "work";
const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

/** The open session, read from the store on every render as the app shell does. */
function Shown({ chrome }: { chrome?: SessionChrome }) {
  const session = useSessionStore().sessions.find((entry) => entry.id === S);
  return session ? <SessionView session={session} sidebarOpen onToggleSidebar={() => undefined} chrome={chrome} /> : null;
}

async function show(chrome?: SessionChrome) {
  await bootSessions();
  await act(async () => { await refreshEverything(); });
  selectSession(S);
  const view = render(<TooltipProvider><Shown chrome={chrome} /></TooltipProvider>);
  await flush();
  await flush();
  return view;
}

/** The chat on screen in the center. */
const chatShown = () => [...document.querySelectorAll<HTMLElement>('[role="tabpanel"][aria-hidden="false"][id^="session-agent-panel-"]')].map((panel) => panel.id.slice("session-agent-panel-".length));

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  backend.reset();
  backend.pages = [];
  backend.sessions = [sessionEntry(S, MAIN, [tab("one", 1, { title: "First chat" }), tab("two", 2, { title: "Second chat" }), tab("three", 3, { title: "Third chat" })], { title: "Work", activeTab: "two" })];
  resetTabLayouts();
  resetPanelTabs();
  resetRightPanelDockInit();
  confirm.answer = true;
  confirm.asked = [];
  confirm.bodies = [];
  confirm.busyFails = false;
  setPrefs({ panelOpen: false, zenMode: false, panelTerminalOpen: false, shortcuts: {}, defaultNewTab: undefined });
});

afterEach(async () => {
  cleanup();
  editors.dropEditors(() => true);
  terminal.dropSessionTerminals([S]);
  await flush();
});

const pr = { url: "https://github.com/example/lab/pull/7", number: 7, head: "work", scope: { kind: "local" as const, cwd: MAIN } };
const range = { base: "a".repeat(40), head: "b".repeat(40) };
const REVIEWS: [string, string, () => string][] = [
  ["the full review", "Review · All changes", () => editors.openReviewStack(S, MAIN, "src/a.ts", { scope: "all", range })],
  ["a single file's diff", "a.ts · All changes", () => editors.openDiff(S, MAIN, "src/a.ts", { scope: "all", range })],
  ["a merge conflict", "a.ts · 1 conflict", () => editors.openConflict(S, MAIN, "src/a.ts", { head: "a".repeat(40), mergeHead: "b".repeat(40) }, 1)],
  ["a pull request", "PR #7", () => editors.openPr(S, MAIN, pr)],
  ["a check's log", "test · log", () => editors.openCheckLog(S, MAIN, pr, { name: "test", url: "https://example.test/run/1", state: "failure", runId: 1, jobId: 2 }, 1)],
  ["an artifact", "Report", () => editors.openArtifactTab(S, MAIN, { slug: "report", title: "Report" })],
  ["an attachment", "notes.md", () => editors.openAttachment(S, { path: "/data/attachments/work/m1/notes.md", name: "notes.md" })],
];
const panel = () => document.querySelector<HTMLElement>("aside[data-right-panel]")!;
const tabNamed = (name: string) => within(panel()).getByRole("tab", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });

describe("what a session opens beside its chat", () => {
  it.each(REVIEWS)("%s opens in the right panel, and the chat stays", async (_kind, name, open) => {
    await show();
    expect(panel()).toBeNull();
    act(() => { open(); });
    const body = await screen.findByRole("tabpanel", { name });
    await waitFor(() => expect(within(body).getByTestId("shown-content").textContent).toBe(name));
    expect(panel().contains(body)).toBe(true);
    expect(tabNamed(name).getAttribute("aria-selected")).toBe("true");
    expect(chatShown()).toEqual(["two"]);
    // Closed, it leaves the panel.
    fireEvent.click(within(panel()).getByRole("button", { name: `Close ${name} tab` }));
    await waitFor(() => expect(screen.queryByRole("tabpanel", { name })).toBeNull());
    expect(editors.getEditors().editors).toEqual([]);
  });

  it("keeps the chat that was on screen, not the session's saved one, when something opens", async () => {
    await show();
    act(() => terminal.setSelectedAgent(S, "three"));
    await flush();
    act(() => { editors.openPr(S, MAIN, pr); });
    await screen.findByRole("tabpanel", { name: "PR #7" });
    expect(chatShown()).toEqual(["three"]);
  });

  it("asks before closing a diff with unsaved text, and keeps it when the answer is no", async () => {
    await show();
    let id = "";
    act(() => { id = editors.openDiff(S, MAIN, "src/a.ts", { scope: "all", range }); });
    await screen.findByRole("tabpanel", { name: "a.ts · All changes" });
    act(() => editors.setEditorDirty(id, true));
    expect(within(tabNamed("a.ts")).getByLabelText("Unsaved")).toBeTruthy();
    confirm.answer = false;
    fireEvent.click(within(panel()).getByRole("button", { name: "Close a.ts · All changes tab" }));
    await flush();
    expect(confirm.asked).toEqual(["Close a.ts · All changes without saving?"]);
    expect(screen.getByRole("tabpanel", { name: "a.ts · All changes" })).toBeTruthy();
  });

  it("opens on the review that was last on screen after a restart", async () => {
    act(() => { editors.openPr(S, MAIN, pr); });
    resetPanelTabs();
    setPrefs({ panelOpen: true });
    await show();
    expect(await screen.findByRole("tabpanel", { name: "PR #7" })).toBeTruthy();
  });

  it("leaves Zen mode to show it, and goes back when it is closed", async () => {
    setPrefs({ zenMode: true });
    await show();
    act(() => { editors.openPr(S, MAIN, pr); });
    await screen.findByRole("tabpanel", { name: "PR #7" });
    expect(getPrefs()).toMatchObject({ zenMode: false, panelOpen: true });
    fireEvent.click(within(panel()).getByRole("button", { name: "Close PR #7 tab" }));
    await waitFor(() => expect(getPrefs()).toMatchObject({ zenMode: true, panelOpen: false }));
  });
});

describe("a session's shells", () => {
  it("a new shell is a tab of the right panel, still running, and can go to the dock", async () => {
    await show();
    await act(async () => { await terminal.openTerminal(S, MAIN); });
    const id = terminal.getTerminalState().panes[0].id;
    const view = await screen.findByTestId(`xterm-${id}`);
    expect(view.dataset).toMatchObject({ visible: "true", dockable: "true" });
    expect(panel().contains(view)).toBe(true);
    expect(chatShown()).toEqual(["two"]);
    expect(backend.callsOf("pty_kill")).toEqual([]);
  });

  it("a shell moved out of the dock is shown, not lost", async () => {
    await show();
    await act(async () => { await terminal.openDockTerminal(S, MAIN); });
    const id = terminal.getTerminalState().panes[0].id;
    await act(async () => { await terminal.moveTerminal(id, false); });
    expect((await screen.findByTestId(`panel-terminal-tab-${id}`)).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId(`xterm-${id}`).dataset.visible).toBe("true");
    expect(backend.callsOf("pty_kill")).toEqual([]);
  });

  it("lists shells that were open before the window was", async () => {
    setPrefs({ panelOpen: true });
    await show();
    act(() => backend.emit("pty_opened", { id: `${S}:late`, sessionId: S, title: "Watcher", cwd: MAIN, exited: false }));
    expect(await screen.findByTestId(`panel-terminal-tab-${S}:late`)).toBeTruthy();
    // It is only listed: what is on screen stays.
    expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  });

  it("asks before Close all tabs ends a running command", async () => {
    await show();
    await act(async () => { await terminal.openTerminal(S, MAIN, 100, 24, { title: "Server" }); });
    const id = terminal.getTerminalState().panes[0].id;
    backend.busy.add(id);
    confirm.answer = false;
    fireEvent.contextMenu(await screen.findByTestId(`panel-terminal-tab-${id}`));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close all tabs" }));
    await waitFor(() => expect(confirm.asked).toEqual(["Close “Server” while its command runs?"]));
    expect(backend.callsOf("pty_kill")).toEqual([]);
  });
});

describe("closing one shell's tab", () => {
  const ways: [string, (id: string) => void | Promise<void>][] = [
    ["its ×", (id) => { fireEvent.click(screen.getByTestId(`panel-terminal-tab-close-${id}`)); }],
    ["the middle click", (id) => { fireEvent(screen.getByTestId(`panel-terminal-tab-${id}`), new MouseEvent("auxclick", { bubbles: true, button: 1 })); }],
    ["Close tab in its menu", async (id) => {
      fireEvent.contextMenu(screen.getByTestId(`panel-terminal-tab-${id}`));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Close tab" }));
    }],
    ["the Close tab key", () => { fireEvent.keyDown(document.body, { key: "w", code: "KeyW", ctrlKey: true }); }],
  ];
  const server = async () => {
    await show();
    await act(async () => { await terminal.openTerminal(S, MAIN, 100, 24, { title: "Server" }); });
    const id = terminal.getTerminalState().panes[0].id;
    fireEvent.pointerDown(await screen.findByTestId(`xterm-${id}`));
    return id;
  };

  it.each(ways)("with %s asks before it ends a running command", async (_way, close) => {
    const id = await server();
    backend.busy.add(id);
    confirm.answer = false;
    await close(id);
    await waitFor(() => expect(confirm.asked).toEqual(["Close “Server” while its command runs?"]));
    await flush();
    expect(backend.callsOf("pty_kill")).toEqual([]);
    confirm.answer = true;
    await close(id);
    await waitFor(() => expect(backend.callsOf("pty_kill")).toEqual([{ id }]));
    await waitFor(() => expect(screen.queryByTestId(`panel-terminal-tab-${id}`)).toBeNull());
  });

  it("closes an idle shell without a question", async () => {
    const id = await server();
    fireEvent.click(screen.getByTestId(`panel-terminal-tab-close-${id}`));
    await waitFor(() => expect(backend.callsOf("pty_kill")).toEqual([{ id }]));
    expect(confirm.asked).toEqual([]);
  });

  it("asks when it cannot be told whether a command runs, and does not claim that one does", async () => {
    const id = await server();
    confirm.busyFails = true;
    confirm.answer = false;
    fireEvent.click(screen.getByTestId(`panel-terminal-tab-close-${id}`));
    await waitFor(() => expect(confirm.asked).toEqual(["Close “Server”?"]));
    expect(confirm.bodies).toEqual(["It may still be running a command. Closing it stops that command."]);
    expect(backend.callsOf("pty_kill")).toEqual([]);
  });
});

describe("a session with no right panel (the floating window, a bot's chat)", () => {
  const compact: SessionChrome = { compact: true };

  it("opens files and reviews in its editor pane, which hides and closes back to the chat", async () => {
    await show(compact);
    act(() => { editors.openFile(S, MAIN, "src/a.ts"); });
    const pane = await screen.findByRole("region", { name: "a.ts" });
    expect(pane.getAttribute("aria-hidden")).toBe("false");
    act(() => { editors.openPr(S, MAIN, pr); });
    expect((await screen.findByRole("region", { name: "PR #7" })).getAttribute("aria-hidden")).toBe("false");
    // No panel is opened behind the reader's back.
    expect(getPrefs().panelOpen).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Hide editor pane" }));
    expect(screen.getByLabelText("PR #7").getAttribute("aria-hidden")).toBe("true");
    act(() => { editors.openPr(S, MAIN, pr); });
    expect(screen.getByRole("region", { name: "PR #7" }).getAttribute("aria-hidden")).toBe("false");
  });

  it("shows a shell, with a way back to the chat", async () => {
    await show(compact);
    await act(async () => { await terminal.openTerminal(S, MAIN); });
    const id = terminal.getTerminalState().panes[0].id;
    expect(screen.getByTestId(`xterm-${id}`).dataset.visible).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    await flush();
    expect(chatShown()).toEqual(["two"]);
    expect(screen.getByTestId(`xterm-${id}`).dataset.visible).toBe("false");
  });
});
