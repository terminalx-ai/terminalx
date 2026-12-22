import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionChrome } from "./SessionView";

// The tab keys in the real session view. They were registered by a "+" button the center no longer has, so every one of
// them was dead in the app from 3a43c2eda on, while the tests that mounted the old strip kept passing.
const confirm = vi.hoisted(() => ({ answer: true, asked: [] as string[] }));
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
  confirmInApp: vi.fn(async ({ title }: { title: string }) => { confirm.asked.push(title); return confirm.answer; }),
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
const { setPrefs } = await import("@/lib/prefs");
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
  setPrefs({ panelOpen: false, zenMode: false, panelTerminalOpen: false, shortcuts: {}, defaultNewTab: undefined });
});

afterEach(async () => {
  cleanup();
  editors.dropEditors(() => true);
  terminal.dropSessionTerminals([S]);
  await flush();
});

const press = (key: string, code: string, mods: { shift?: boolean; alt?: boolean } = {}, target: Element = document.body) =>
  act(async () => {
    fireEvent.keyDown(target, { key, code, ctrlKey: true, shiftKey: !!mods.shift, altKey: !!mods.alt });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const closeTab = () => press("w", "KeyW");
const removed = () => backend.callsOf("remove_tab").map((call) => call.tabId);
const openPr = () => act(() => { editors.openPr(S, MAIN, { url: "https://github.com/example/lab/pull/7", number: 7, head: "work", scope: { kind: "local", cwd: MAIN } }); });

describe("the tab keys in the session view", () => {
  it("switch chats by position, to the last one, and to the next and previous", async () => {
    await show();
    expect(chatShown()).toEqual(["two"]);
    await press("!", "Digit1", { shift: true });
    expect(chatShown()).toEqual(["one"]);
    await press("(", "Digit9", { shift: true });
    expect(chatShown()).toEqual(["three"]);
    await press("}", "BracketRight", { shift: true });
    expect(chatShown()).toEqual(["one"]);
    await press("{", "BracketLeft", { shift: true });
    expect(chatShown()).toEqual(["three"]);
    // No seventh chat: nothing changes.
    await press("&", "Digit7", { shift: true });
    expect(chatShown()).toEqual(["three"]);
  });

  it("count chats only: a shell or a review beside them is the panel's", async () => {
    await show();
    await act(async () => { await terminal.openTerminal(S, MAIN); });
    openPr();
    await press("!", "Digit1", { shift: true });
    await press("{", "BracketLeft", { shift: true });
    expect(chatShown()).toEqual(["three"]);
    await press("}", "BracketRight", { shift: true });
    expect(chatShown()).toEqual(["one"]);
  });

  it("act once, and show nothing", async () => {
    await show();
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
    expect(screen.queryByTestId("workspace-tab-strip")).toBeNull();
    await press("B", "KeyB", { shift: true });
    expect(backend.callsOf("browser_open_tab")).toHaveLength(1);
  });

  it("New tab opens the menu when no default is set, and gives the keyboard back when it closes", async () => {
    await show();
    const composer = document.querySelector<HTMLElement>(`#session-agent-panel-two [data-testid="composer"]`)!;
    composer.focus();
    await press("t", "KeyT", {}, composer);
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(composer));
  });

  it("New tab opens the default straight away when one is set", async () => {
    setPrefs({ defaultNewTab: "terminal" });
    await show();
    await press("t", "KeyT");
    await waitFor(() => expect(backend.callsOf("pty_spawn")).toHaveLength(1));
    expect(await screen.findByTestId(`xterm-${terminal.getTerminalState().panes[0].id}`)).toBeTruthy();
  });
});

describe("Close tab", () => {
  it("closes an idle chat at once, and the neighbour takes its place", async () => {
    await show();
    await closeTab();
    await waitFor(() => expect(removed()).toEqual(["two"]));
    expect(confirm.asked).toEqual([]);
    await waitFor(() => expect(chatShown()).toEqual(["three"]));
    // And it can be brought back.
    await press("T", "KeyT", { shift: true, alt: true });
    await waitFor(() => expect(backend.callsOf("reopen_tab")).toEqual([{ sessionId: S, tabId: "two" }]));
  });

  it.each([["in_progress", "Close “Second chat” while its agent is working?"], ["waiting", "Close “Second chat” while it waits for your answer?"]] as const)("asks before it stops an agent that is %s", async (status, question) => {
    backend.sessions[0].tabs[1].status = status;
    confirm.answer = false;
    await show();
    await closeTab();
    expect(confirm.asked).toEqual([question]);
    expect(removed()).toEqual([]);
    expect(chatShown()).toEqual(["two"]);
    confirm.answer = true;
    await closeTab();
    await waitFor(() => expect(removed()).toEqual(["two"]));
  });

  it("closes what was just opened in the panel, never the chat behind it", async () => {
    await show();
    openPr();
    await screen.findByRole("tabpanel", { name: "PR #7" });
    await closeTab();
    await waitFor(() => expect(editors.getEditors().editors).toEqual([]));
    // Pressed once more with the panel empty, it still leaves the chat alone.
    await closeTab();
    expect(removed()).toEqual([]);
    // Back in the chat, it is the chat's again.
    fireEvent.pointerDown(document.querySelector("#session-agent-panel-two")!);
    await closeTab();
    await waitFor(() => expect(removed()).toEqual(["two"]));
  });

  it("brings a closed review back with Reopen closed tab", async () => {
    await show();
    openPr();
    await closeTab();
    await waitFor(() => expect(screen.queryByRole("tabpanel", { name: "PR #7" })).toBeNull());
    await press("T", "KeyT", { shift: true, alt: true });
    expect(await screen.findByRole("tabpanel", { name: "PR #7" })).toBeTruthy();
  });

  it("asks before it ends a running command in a shell of the panel", async () => {
    await show();
    await act(async () => { await terminal.openTerminal(S, MAIN, 100, 24, { title: "Server" }); });
    const id = terminal.getTerminalState().panes[0].id;
    backend.busy.add(id);
    fireEvent.pointerDown(await screen.findByTestId(`xterm-${id}`));
    confirm.answer = false;
    await closeTab();
    await waitFor(() => expect(confirm.asked).toEqual(["Close “Server” while its command runs?"]));
    expect(backend.callsOf("pty_kill")).toEqual([]);
    confirm.answer = true;
    await closeTab();
    await waitFor(() => expect(backend.callsOf("pty_kill")).toEqual([{ id }]));
    expect(removed()).toEqual([]);
  });

  it("closes the file in use where the session has no right panel", async () => {
    await show({ compact: true });
    act(() => { editors.openFile(S, MAIN, "src/a.ts"); });
    await closeTab();
    await waitFor(() => expect(editors.getEditors().editors).toEqual([]));
    expect(removed()).toEqual([]);
  });
});

describe("two chats side by side", () => {
  it("moving a chat to the next pane shows both, and the keys act on the one in use", async () => {
    await show();
    await press("O", "KeyO", { shift: true, alt: true });
    // The chat after it takes its place on the left.
    await waitFor(() => expect(chatShown().sort()).toEqual(["three", "two"]));
    fireEvent.pointerDown(document.querySelector("#session-agent-panel-three")!);
    await flush();
    await closeTab();
    await waitFor(() => expect(removed()).toEqual(["three"]));
    await waitFor(() => expect(chatShown().sort()).toEqual(["one", "two"]));
  });

  it("are still side by side after a restart", async () => {
    await show();
    await press("O", "KeyO", { shift: true, alt: true });
    await waitFor(() => expect(chatShown().sort()).toEqual(["three", "two"]));
    // What the backend kept is all that a new launch has.
    cleanup();
    localStorage.clear();
    resetTabLayouts({ workspaces: structuredClone(backend.layouts), closed: [] });
    await show();
    await waitFor(() => expect(chatShown().sort()).toEqual(["three", "two"]));
  });

  it("gives no room to a saved split of tabs that are not chats", async () => {
    backend.layouts = { [MAIN]: { order: [], pinned: [], muted: [], titles: {}, panes: [{ id: "left", tabs: ["agent:one", "agent:two", "agent:three"], active: "agent:two" }, { id: "right", tabs: ["terminal:gone"], active: "terminal:gone" }], focusedPane: "left" } };
    await show();
    expect(chatShown()).toEqual(["two"]);
    expect(screen.queryByRole("separator", { name: /Resize tab panes/ })).toBeNull();
  });
});
