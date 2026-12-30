import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/types/bots";

// A bot's chat is an ordinary session: the same header, right panel, terminal drawer and shortcuts. So these mount the
// real bot page over the real SessionView, WorkspacePanes and RightPanel; only what draws the content is stood in.
const bots = vi.hoisted(() => ({ list: [] as unknown[], checkins: [] as unknown[] }));
vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return {
    Channel: class {},
    isTauri: () => false,
    convertFileSrc: (path: string) => path,
    invoke: async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "bot_list") return { revision: 1, bots: bots.list, unreadable: 0 };
      if (command === "bot_checkins_list") return { checkins: bots.checkins };
      return backend.invoke(command, args);
    },
  };
});
vi.mock("@tauri-apps/api/event", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { listen: backend.listen };
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(), open: vi.fn() }));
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
vi.mock("@/components/terminal/TerminalView", () => ({
  TerminalView: ({ id, visible }: { id: string; visible: boolean }) => <div data-testid={`xterm-${id}`} data-visible={String(visible)} />,
  createTerminal: () => undefined,
}));
vi.mock("@/components/terminal/TerminalDrawer", () => ({ TerminalDrawer: ({ sessionId }: { sessionId: string }) => <div data-testid="terminal-drawer" data-session={sessionId} /> }));
vi.mock("@/components/browser/BrowserView", () => ({ BrowserView: ({ page }: { page: { id: string } }) => <div data-testid={`browser-${page.id}`} /> }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonRunner: () => null, RaccoonScene: () => null }));
vi.mock("@/components/chat/Composer", () => ({ Composer: () => <textarea data-testid="composer" aria-label="Message" /> }));
vi.mock("@/components/editor/EditorPane", () => ({ EditorPane: ({ entry }: { entry: { name: string } }) => <div data-testid="shown-content">{entry.name}</div> }));

const { backend, MAIN, session: entry, tab } = await import("@/test/tabsBackend");
const store = await import("@/lib/sessions");
const { bootBots, resetBotsForTests, useBotStore } = await import("@/lib/bots");
const { resetBotCheckinsForTests } = await import("@/lib/botCheckins");
const { botViewFor } = await import("@/lib/botChats");
const { getPrefs, setPrefs } = await import("@/lib/prefs");
const { resetTabLayouts } = await import("@/lib/tabLayouts");
const editors = await import("@/lib/editors");
const terminal = await import("@/lib/terminal");
const { resetPanelTabs, showPanelTab } = await import("@/lib/panelTab");
const { openBotInspector, resetBotsPageForTests } = await import("@/lib/botsPage");
const { resetRightPanelDockInit } = await import("@/components/layout/RightPanel");
const { SessionView } = await import("@/components/session/SessionView");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { BotView } = await import("./BotView");

const HOME = "/data/bots/b1";
const bot: Bot = {
  id: "b1", slug: "kestrel", name: "Kestrel", roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac",
  reportsTo: "owner", worksIn: ["personal"], created: "2026-11-20T10:00:00Z", modified: "2026-11-20T10:00:00Z",
};
const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

/** The main slot as the app shell fills it: a bot's chat in its bot's page, any other session by itself. */
function Slot() {
  const state = store.useSessionStore();
  const { bots: listed } = useBotStore();
  const selected = state.sessions.find((session) => session.id === state.selectedSessionId) ?? null;
  const view = botViewFor(true, listed, selected, state);
  if (view) return <BotView botId={view.botId} chatId={view.chatId} sidebarOpen onToggleSidebar={() => {}} titlebarInset={78} />;
  return selected ? <SessionView key={selected.id} session={selected} sidebarOpen onToggleSidebar={() => {}} /> : null;
}

async function show(open: () => void = () => store.openBot("b1")) {
  await store.bootSessions();
  await act(async () => { await store.refreshEverything(); await bootBots(); });
  act(open);
  render(<TooltipProvider><Slot /></TooltipProvider>);
  await flush();
  await flush();
}

const panel = () => document.querySelector<HTMLElement>("aside[data-right-panel]")!;
const openTabs = () => within(within(panel()).getByRole("tablist", { name: "Panel views" })).getAllByRole("tab").map((item) => item.textContent);
/** The header's buttons a person sees, by name, without what is the bot's own. */
const headerButtons = () => within(document.querySelector<HTMLElement>("[data-testid=session-header-actions]")!).getAllByRole("button")
  .filter((button) => !button.closest("[aria-hidden=true]") && button.dataset.testid !== "bot-new-chat")
  .map((button) => button.getAttribute("aria-label"));

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  backend.reset();
  backend.pages = [];
  bots.list = [bot];
  bots.checkins = [];
  resetBotCheckinsForTests();
  const quick = { kind: "quick" as const, projectPath: "/scratch/x" };
  backend.sessions = [
    entry("home", HOME, [tab("home-tab", 1)], { ...quick, title: "Home chat", bot: { id: "b1", home: true } }),
    entry("other", HOME, [tab("other-tab", 2)], { ...quick, title: "Release notes", bot: { id: "b1" } }),
    entry("plain", "/scratch/plain", [tab("plain-tab", 3)], { kind: "quick", projectPath: "/scratch/plain", title: "A quick chat" }),
    entry("work", MAIN, [tab("work-tab", 4)], { title: "Work" }),
  ];
  resetTabLayouts();
  resetPanelTabs();
  resetRightPanelDockInit();
  resetBotsPageForTests();
  setPrefs({ panelOpen: true, zenMode: false, terminalDrawerOpen: false, panelTerminalOpen: false, shortcuts: {} });
});
afterEach(async () => {
  cleanup();
  editors.dropEditors(() => true);
  terminal.dropSessionTerminals(["home", "other", "plain", "work"]);
  resetBotsForTests();
  resetBotCheckinsForTests();
  await flush();
});

describe("a bot's chat beside any other session", () => {
  it("has one right column, the session's own panel, open on the bot's page", async () => {
    await show();
    expect(store.getSessionStore().selectedSessionId).toBe("home");
    expect(document.querySelectorAll("aside")).toHaveLength(1);
    expect(openTabs()).toEqual(["Bot"]);
    expect(within(panel()).getByTestId("bot-inspector-panel")).toBeTruthy();
    for (const id of ["right-panel-maximize", "right-panel-close", "right-panel-resize", "right-panel-new-tab"]) expect(within(panel()).getByTestId(id)).toBeTruthy();
  });

  it("has the header of a session: the same buttons in the same order, and New chat before them", async () => {
    await show(() => store.selectSession("plain"));
    const plain = headerButtons();
    expect(plain.length).toBeGreaterThan(2);
    cleanup();
    resetPanelTabs();
    await show();
    expect(headerButtons()).toEqual(plain);
    expect(screen.getAllByRole("banner")).toHaveLength(1);
    expect(screen.getByTestId("session-title").textContent).toBe("Home chat");
    expect(screen.getByTestId("bot-menu").textContent).toBe("Kestrel");
    expect(screen.getByTestId("bot-new-chat")).toBeTruthy();
  });

  it("follows the one open state: closed for a session, it is closed for a bot, with the same button to show it", async () => {
    setPrefs({ panelOpen: false });
    await show();
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByTestId("header-panel-toggle"));
    expect(getPrefs().panelOpen).toBe(true);
    await waitFor(() => expect(panel()).toBeTruthy());
  });

  it("opens files, pages and teams beside the chat, which stays", async () => {
    await show();
    act(() => showPanelTab("files"));
    act(() => showPanelTab("browser"));
    act(() => showPanelTab("swarm"));
    expect(openTabs()).toEqual(["Bot", "Files", "Browser", "Team"]);
    act(() => { editors.openPanelFile("home", HOME, "ROLE.md"); });
    await flush();
    expect(openTabs()).toHaveLength(5);
    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  it("has the terminal drawer and Zen mode, and leaves Zen mode for one of the bot's pages", async () => {
    await show();
    expect(screen.getByTestId("terminal-drawer").dataset.session).toBe("home");
    fireEvent.click(screen.getByTestId("header-terminal-drawer-toggle"));
    expect(getPrefs().terminalDrawerOpen).toBe(true);
    act(() => setPrefs({ zenMode: true }));
    expect(panel()).toBeNull();
    act(() => openBotInspector("b1", "chats"));
    await waitFor(() => expect(screen.getByTestId("inspector-sessions")).toBeTruthy());
    expect(getPrefs().zenMode).toBe(false);
    expect(openTabs()).toEqual(["Bot"]);
  });

  it("goes to another chat of the bot without drawing the panel anew, each chat with its own tabs", async () => {
    await show();
    const column = panel();
    act(() => showPanelTab("files"));
    act(() => store.selectSession("other"));
    await flush();
    expect(panel()).toBe(column);
    expect(screen.getByTestId("session-title").textContent).toBe("Release notes");
    expect(openTabs()).toEqual(["Bot"]);
    expect(screen.getByTestId("terminal-drawer").dataset.session).toBe("other");
    act(() => store.selectSession("home"));
    await flush();
    expect(openTabs()).toEqual(["Bot", "Files"]);
  });

  it("heads the bot's folder in Files with the bot's name, not the id the folder is called by", async () => {
    await show();
    act(() => showPanelTab("files"));
    await flush();
    expect(within(panel()).getByText("Kestrel")).toBeTruthy();
    expect(within(panel()).queryByText("b1")).toBeNull();
  });

  it("has no Bot tab in the panel of any other session", async () => {
    await show(() => store.selectSession("work"));
    expect(panel()).toBeTruthy();
    expect(within(panel()).queryByTestId("panel-core-tab-bot")).toBeNull();
    expect(within(panel()).queryByTestId("hub-open-bot")).toBeNull();
  });

  it("shows a neutral Waiting state in the top bar when a check-in is pending for this chat", async () => {
    bots.checkins = [
      {
        id: "chk_wait",
        botId: "b1",
        sessionId: "home",
        tabId: "home-tab",
        title: "Check CI",
        prompt: "INTERNAL_PROMPT",
        everySeconds: 180,
        remaining: 2,
        maxTimes: 3,
        nextAt: new Date(Date.now() + 180_000).toISOString(),
        silentOnChatApps: true,
        createdAt: new Date().toISOString(),
        state: "pending",
      },
    ];
    await show();
    const waiting = await screen.findByTestId("bot-header-waiting");
    expect(waiting.textContent).toBe("Waiting");
    // Neutral tone only — never blue (text-info / bg-info is reserved for actively working).
    expect(waiting.innerHTML).toContain("text-muted-foreground");
    expect(waiting.innerHTML).toContain("bg-faint");
    expect(waiting.innerHTML).not.toContain("text-info");
    expect(waiting.innerHTML).not.toContain("bg-info");
    expect(screen.queryByTestId("bot-header-working")).toBeNull();
  });
});
