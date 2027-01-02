import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Automation, AutomationRun } from "@/types/automations";
import type { Bot } from "@/types/bots";
import type { BotItem, NeedsYou } from "@/types/botItems";
import type { Run } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";
import type { SessionChrome } from "@/components/session/SessionView";

const mocks = vi.hoisted(() => ({
  bots: { loaded: true, bots: [] as Bot[], revision: 1, unreadable: 0, error: null as string | null, templates: null },
  sessions: { selectedSessionId: null as string | null, sessions: [] as SessionEntry[], harnesses: [{ id: "claude", name: "Claude Code" }] },
  automations: { loaded: true, automations: [] as Automation[], runs: {} as Record<string, AutomationRun[]>, loadingRuns: {}, issueStates: {} },
  runsByLead: {} as Record<string, Run | null>,
  needs: null as NeedsYou | null,
  needsError: null as string | null,
  openingItem: null as number | null,
  itemsByBot: {} as Record<string, { items: BotItem[]; unreadable: number }>,
  selectSession: vi.fn(),
  upsertSession: vi.fn(),
  openBot: vi.fn(),
  openTarget: vi.fn(),
  reloadBots: vi.fn(async () => undefined),
  reloadBotItems: vi.fn(async () => undefined),
  itemsError: null as string | null,
  checkForUpdate: vi.fn(async () => undefined),
  pauseBot: vi.fn(async () => undefined),
  resumeBot: vi.fn(async () => undefined),
  dismissResume: vi.fn(async () => undefined),
  homeChat: vi.fn(),
  newChat: vi.fn(),
  spentToday: vi.fn(async () => ({ usd: 3.5, day: "2026-11-20" })),
  channels: vi.fn(async () => ({ handle: "@atlas", mentions: [], posts: [] })),
  chatApps: vi.fn(async () => ({ services: [], alsoSendsTo: [], activity: [] })),
  giveBotWork: vi.fn(async () => ({})),
  answerBotItem: vi.fn(async () => ({})),
  tookOpening: vi.fn(),
  showBotsTeam: vi.fn(),
  showBotsDuties: vi.fn(),
  dutySwitch: vi.fn(async () => ({})),
  dutyRun: vi.fn(async () => ({})),
  dutyState: vi.fn(async () => ({ quietHours: { from: "22:00", to: "07:00" }, notes: {}, home: "/bots/b1" })),
  roleMemoryView: vi.fn(() => ({
    role: { path: "/bots/b1/ROLE.md", text: "CTO", hash: "h1", editable: true, limit: 16384, shownLimit: 32768, cut: 0, bytes: 1024, overLimit: false, templateTitle: "CTO", versions: [] },
    memory: { off: false, budget: 200, readLimit: 65536, workingPlace: "personal", read: 42, places: [], topics: [] },
    changes: [],
    totalChanges: 0,
    unreadableChanges: 0,
    secrets: [] as string[],
  })),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: (path: string) => path, isTauri: () => false }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/bots", async (original) => ({
  ...(await original<typeof import("@/lib/bots")>()),
  useBotStore: () => mocks.bots,
  pauseBot: mocks.pauseBot,
  resumeBot: mocks.resumeBot,
  dismissResume: mocks.dismissResume,
  reloadBots: mocks.reloadBots,
}));
vi.mock("@/lib/updates", async (original) => ({ ...(await original<typeof import("@/lib/updates")>()), checkForUpdate: mocks.checkForUpdate }));
vi.mock("@/lib/sessions", async (original) => ({
  ...(await original<typeof import("@/lib/sessions")>()),
  useSessionStore: () => mocks.sessions,
  getSessionStore: () => mocks.sessions,
  openTarget: mocks.openTarget,
  selectSession: mocks.selectSession,
  upsertSession: mocks.upsertSession,
  openBot: mocks.openBot,
  conversationTitle: (session: SessionEntry) => session.title,
}));
vi.mock("@/lib/automations", () => ({
  useAutomationStore: () => mocks.automations,
  loadAutomationRuns: vi.fn(async () => []),
}));
vi.mock("@/lib/orchestration", () => ({
  useRunsByLead: (enabled: boolean) => (enabled ? mocks.runsByLead : {}),
}));
vi.mock("@/lib/botDuties", async (original) => ({
  ...(await original<typeof import("@/lib/botDuties")>()),
  dutiesApi: {
    state: mocks.dutyState,
    switch: mocks.dutySwitch,
    run: mocks.dutyRun,
  },
}));
vi.mock("@/lib/botItems", async (original) => ({
  ...(await original<typeof import("@/lib/botItems")>()),
  useNeedsYou: () => mocks.needs,
  useNeedsYouError: () => mocks.needsError,
  useOpeningItem: () => mocks.openingItem,
  tookOpening: mocks.tookOpening,
  useBotItems: (botId: string) => ({ list: mocks.itemsByBot[botId] ? { botId, revision: 1, ...mocks.itemsByBot[botId] } : null, error: mocks.itemsError }),
  reloadBotItems: mocks.reloadBotItems,
  giveBotWork: mocks.giveBotWork,
  answerBotItem: mocks.answerBotItem,
}));
vi.mock("@/lib/botMemory", async (original) => ({
  ...(await original<typeof import("@/lib/botMemory")>()),
  useBotRoleMemory: () => ({ view: mocks.roleMemoryView(), error: null, loading: false, reload: vi.fn(async () => {}) }),
}));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  botsApi: {
    homeChat: mocks.homeChat,
    newChat: mocks.newChat,
    spentToday: mocks.spentToday,
    channels: mocks.channels,
    chatApps: mocks.chatApps,
  },
  gh: { connectionStatus: vi.fn(async () => ({ state: "connected", details: null })) },
  issues: { linearStatus: vi.fn(async () => ({ connected: false })) },
  errorMessage: (error: unknown) => String(error),
}));
vi.mock("@/lib/botsPage", async (original) => ({
  ...(await original<typeof import("@/lib/botsPage")>()),
  showBotsTeam: mocks.showBotsTeam,
  showBotsDuties: mocks.showBotsDuties,
}));
// The session view's own tests, and BotView.panel.test.tsx, draw the real one. This one puts what the bot gives it in its
// places: the header, the strips over the chat, and the page in the right panel while that is open.
vi.mock("@/components/session/SessionView", async () => {
  const { usePrefs } = await import("@/lib/prefs");
  const { useRef } = await import("react");
  let drawn = 0;
  return {
    SessionView: ({ session, chrome, sidebarOpen }: { session: SessionEntry; sidebarOpen: boolean; chrome?: SessionChrome }) => {
      const { panelOpen } = usePrefs();
      const mount = useRef(0);
      if (!mount.current) mount.current = ++drawn;
      return (
        <div data-sidebar-open={String(sidebarOpen)}>
          <header data-testid="session-header">
            {chrome?.bot?.place}
            <span data-testid="session-title">{session.title}</span>
            {chrome?.bot?.state}
            {chrome?.bot?.actions}
            {!panelOpen && chrome?.bot?.badge}
          </header>
          {chrome?.bot?.notices}
          <div data-testid="session-view" data-mount={mount.current} data-compact={String(!!chrome?.compact)} data-no-new-tab={String(!!chrome?.noNewTab)}>
            {session.id}
            {chrome?.emptyState}
          </div>
          {panelOpen && chrome?.bot?.page}
        </div>
      );
    },
  };
});
vi.mock("@/components/bots/BotDuties", () => ({ BotDuties: ({ bot }: { bot: Bot }) => <div data-testid="bot-duties">{bot.name}'s duties</div> }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("./BotSettings", () => ({ BotSettings: ({ bot }: { bot: Bot }) => <div data-testid="bot-settings">{bot.id}</div> }));
vi.mock("@/components/settings/BotDetailSettings", () => ({
  BotDetailSettings: ({ bot, part }: { bot: Bot; part?: string | null }) => <div data-testid="bot-settings" data-part={part ?? ""}>{bot.id}</div>,
}));
vi.mock("./BotMenu", () => ({ BotMenu: ({ trigger }: { trigger?: ReactNode }) => trigger }));
vi.mock("./BotItemPage", () => ({
  BotItemPage: ({ bot, number, onBack }: { bot: Bot; number: number; onBack: () => void }) => (
    <div data-testid="bot-item-page">
      <span>{bot.name} item #{number}</span>
      <button type="button" onClick={onBack} data-testid="bot-item-back">Back</button>
    </div>
  ),
}));
vi.mock("@/components/bots/BotRoleMemory", () => ({
  BotRoleMemory: ({ bot, bots, unreadable }: { bot: Bot; bots: Bot[]; unreadable: number }) => (
    <div data-testid="bot-role-memory">{`${bot.id} of ${bots.length}, ${unreadable} unreadable`}</div>
  ),
}));

const { BotView } = await import("./BotView");
const { roleMark } = await import("./BotAvatar");
const { openBotInspector, resetBotsPageForTests } = await import("@/lib/botsPage");
const { resetPanelTabs, takePanelTab } = await import("@/lib/panelTab");
const { getPrefs, setPrefs } = await import("@/lib/prefs");
const { resetBotChannelsForTests } = await import("@/lib/botChannels");
const { resetChatAppsForTests } = await import("@/lib/botChatApps");

const atlas: Bot = {
  id: "b1", slug: "atlas", name: "Atlas", roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac",
  reportsTo: "owner", worksIn: ["personal"], created: "2026-11-20T10:00:00Z", modified: "2026-11-20T10:00:00Z",
};
const session = (id: string, extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id, kind: "quick", projectPath: `/scratch/${id}`, cwd: "/bots/b1", title: id, created: "2026-11-20T09:00:00Z", modified: "2026-11-20T09:00:00Z",
  archived: false, pinned: false, tabs: [], activeTab: null, ...extra,
} as SessionEntry);
const home = session("home", { bot: { id: "b1", home: true }, title: "Home chat" });
const other = session("other", { bot: { id: "b1" }, title: "Chat with Atlas" });
const started = session("started", { kind: undefined, projectPath: "/repo", parent: { sessionId: "home" }, title: "Fix the relay log" });

const view = (chatId: string | null = null) => render(<BotView botId="b1" chatId={chatId} sidebarOpen onToggleSidebar={() => {}} titlebarInset={78} />);

beforeEach(() => {
  mocks.bots = { loaded: true, bots: [atlas], revision: 1, unreadable: 0, error: null, templates: null };
  mocks.sessions = { selectedSessionId: null, sessions: [home, other, started], harnesses: [{ id: "claude", name: "Claude Code" }] };
  mocks.automations = { loaded: true, automations: [], runs: {}, loadingRuns: {}, issueStates: {} };
  mocks.runsByLead = {};
  mocks.needs = null;
  mocks.needsError = null;
  mocks.openingItem = null;
  mocks.itemsByBot = {};
  mocks.itemsError = null;
  resetBotsPageForTests();
  resetPanelTabs();
  setPrefs({ panelOpen: true, zenMode: false });
  resetBotChannelsForTests();
  resetChatAppsForTests();
  for (const mock of [
    mocks.selectSession, mocks.upsertSession, mocks.pauseBot, mocks.resumeBot, mocks.dismissResume,
    mocks.homeChat, mocks.newChat, mocks.giveBotWork, mocks.answerBotItem, mocks.tookOpening,
    mocks.showBotsTeam, mocks.showBotsDuties, mocks.dutySwitch, mocks.dutyRun, mocks.openBot, mocks.openTarget,
    mocks.reloadBots, mocks.reloadBotItems, mocks.checkForUpdate,
  ]) mock.mockClear();
});
afterEach(cleanup);

describe("a bot's page", () => {
  it("draws its chat as any session, with the bot's name, menu and new chat in the session's header, and a page in the panel that repeats none of it", async () => {
    mocks.sessions = { ...mocks.sessions, sessions: [{ ...home, tabs: [{ id: "home-t" }], activeTab: "home-t" } as SessionEntry, other, started] };
    view();
    // One header, the session's: the bot has none of its own, and the chat is not the narrow form of a session.
    expect(screen.getAllByRole("banner")).toHaveLength(1);
    expect(screen.getByTestId("session-view").dataset.compact).toBe("false");
    const header = screen.getByTestId("session-header");
    expect(within(header).getByTestId("bot-avatar").dataset.role).toBe("cto");
    expect(within(header).getByTestId("bot-menu").textContent).toBe("Atlas");
    expect(within(header).getByTestId("session-title").textContent).toBe("Home chat");
    // The home chat came from nowhere else.
    expect(within(header).queryByTestId("bot-header-source")).toBeNull();
    const emptyState = screen.getByTestId("bot-home-empty-state");
    expect(emptyState.textContent).toContain("Tell Atlas what you need");
    expect(emptyState.textContent).toContain("CTO, running on Claude Code");
    // A starter goes in the message box, to be changed or sent.
    fireEvent.click(within(emptyState).getAllByTestId("bot-starter")[0]);
    const { getDraft } = await import("@/lib/drafts");
    expect(getDraft("home-t")).toBe("What can you do for me here?");

    const panel = screen.getByTestId("bot-inspector-panel");
    expect(within(panel).queryByTestId("bot-menu")).toBeNull();
    expect(within(panel).getAllByRole("tab").map((tab) => tab.textContent?.trim())).toEqual(["Work", "Chats", "Apps", "Settings"]);
    expect(within(panel).getByTestId("inspector-no-items").textContent).toContain("Nothing in hand");
    act(() => within(panel).getByTestId("inspector-tab-home").focus());
    fireEvent.keyDown(within(panel).getByTestId("inspector-tab-home"), { key: "ArrowRight" });
    expect(within(panel).getByTestId("inspector-tab-chats").getAttribute("aria-selected")).toBe("true");
  });

  it("says beside a chat's title what that chat does, not what another chat of the bot does", () => {
    const tab = (id: string, status: string) => ({ tabs: [{ id: `${id}-t`, status }], activeTab: `${id}-t` }) as Partial<SessionEntry>;
    mocks.sessions = { ...mocks.sessions, sessions: [
      { ...home, ...tab("home", "idle") }, { ...other, ...tab("other", "in_progress") }, session("asks", { bot: { id: "b1" }, title: "Review the key rotation", ...tab("asks", "waiting") }),
    ] };
    // The bot has an item in hand too: that is the bot's, and not this chat's.
    mocks.needs = { entries: [], counts: [{ botId: "b1", needsYou: 0, inProgress: 1 }] };
    const stateOf = (chatId: string) => {
      const drawn = view(chatId);
      const text = within(screen.getByTestId("session-header")).queryByTestId("bot-header-state")?.textContent ?? null;
      drawn.unmount();
      return text;
    };
    expect(stateOf("home")).toBeNull();
    expect(stateOf("other")).toBe("Working");
    expect(stateOf("asks")).toBe("Waiting for you");
    mocks.bots = { ...mocks.bots, bots: [{ ...atlas, paused: { at: "2026-11-20T10:00:00Z", by: "owner" } } as Bot] };
    expect(stateOf("other")).toBe("Paused");
  });

  it("marks in Chats the chat that waits for the person and the duty run that failed, by that run's own record", () => {
    const run = (id: string) => session(id, { bot: { id: "b1" }, botDuty: { id: "d1" }, title: id });
    mocks.sessions = { ...mocks.sessions, sessions: [
      home, session("asks", { bot: { id: "b1" }, title: "asks", tabs: [{ id: "asks-t", status: "waiting" }] as SessionEntry["tabs"] }), run("broke"), run("went-well"), run("unknown"),
    ] };
    const record = (sessionId: string, status: string) => ({ runId: sessionId, runNumber: 1, automationId: "d1", trigger: "scheduled", status, repeatCount: 1, sessionId }) as unknown as AutomationRun;
    mocks.automations = { ...mocks.automations, runs: { d1: [record("broke", "failed"), record("went-well", "completed")] } };
    view("home");
    fireEvent.click(screen.getByTestId("inspector-tab-chats"));
    const mark = (id: string) => document.querySelector(`[data-bot-chat="${id}"] [data-status-pinwheel]`)?.getAttribute("aria-label") ?? null;
    expect(mark("asks")).toBe("Waiting for you");
    expect(mark("broke")).toBe("The run failed");
    expect(mark("went-well")).toBeNull();
    expect(mark("unknown")).toBeNull();
  });

  it("opens the right panel on the Bot tab, leaving Zen mode, when a page of the bot is asked for elsewhere", async () => {
    setPrefs({ panelOpen: false, zenMode: true });
    view();
    expect(screen.queryByTestId("bot-inspector-panel")).toBeNull();

    act(() => openBotInspector("b1", "setup"));
    expect(await screen.findByTestId("bot-inspector-panel")).toBeTruthy();
    expect(getPrefs()).toMatchObject({ panelOpen: true, zenMode: false });
    expect(takePanelTab()).toBe("bot");
    expect(screen.getByTestId("inspector-tab-files").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("inspector-setup")).toBeTruthy();
  });

  it("keeps the chat that is open when one of its bot's pages is asked for, and opens the bot from anywhere else", () => {
    mocks.sessions = { ...mocks.sessions, selectedSessionId: "other" };
    act(() => openBotInspector("b1", "duties"));
    expect(mocks.selectSession).toHaveBeenCalledWith("other");
    expect(mocks.openBot).not.toHaveBeenCalled();
    mocks.sessions = { ...mocks.sessions, selectedSessionId: "started" };
    act(() => openBotInspector("b1", "duties"));
    expect(mocks.openBot).toHaveBeenCalledWith("b1");
  });

  it("opens an item asked for elsewhere, with the Bot tab beside it", async () => {
    setPrefs({ panelOpen: false });
    mocks.openingItem = 3;
    view();
    expect((await screen.findByTestId("bot-item-page")).textContent).toContain("Atlas item #3");
    expect(mocks.tookOpening).toHaveBeenCalled();
    expect(getPrefs().panelOpen).toBe(true);
    expect(takePanelTab()).toBe("bot");
  });

  it("does not draw the session view and the bot's page anew for another chat of the bot", () => {
    const rendered = view("home");
    const mount = screen.getByTestId("session-view").dataset.mount;
    fireEvent.change(screen.getByPlaceholderText("Give Atlas a task…"), { target: { value: "Half a tas" } });
    rendered.rerender(<BotView botId="b1" chatId="other" sidebarOpen onToggleSidebar={() => {}} titlebarInset={78} />);
    expect(screen.getByTestId("session-view").textContent).toContain("other");
    expect(screen.getByTestId("session-view").dataset.mount).toBe(mount);
    expect((screen.getByPlaceholderText("Give Atlas a task…") as HTMLInputElement).value).toBe("Half a tas");
  });

  it("shows a chat opened from the archive, not the home chat in its place", () => {
    mocks.sessions = { ...mocks.sessions, sessions: [home, { ...other, archived: true }] };
    view("other");
    expect(screen.getByTestId("session-view").textContent).toContain("other");
  });

  it("shows every waiting question where it is asked", () => {
    const items = [1, 2, 3, 4, 5].map((number): BotItem => ({
      number, title: `Item ${number}`, state: "needsYou", askedBy: "owner", addedBy: "b1",
      created: "2026-11-20T09:00:00Z", modified: "2026-11-20T09:00:00Z", spentUsd: 0,
      question: { id: `q${number}`, text: `Question ${number}?`, answers: ["No", "Yes"], asked: "2026-11-20T09:10:00Z" },
    }));
    mocks.needs = { entries: items.map((item) => ({ kind: "item", botId: "b1", at: item.modified, item })), counts: [{ botId: "b1", needsYou: 5, inProgress: 0 }] };
    mocks.itemsByBot = { b1: { items, unreadable: 0 } };
    view();
    const bar = within(screen.getByTestId("bot-needs-you-bar"));
    expect(bar.queryByText("Question 5?")).toBeNull();
    fireEvent.click(bar.getByRole("button", { name: "Show 2 more" }));
    for (const item of items) expect(bar.getByText(item.question!.text)).toBeTruthy();
    fireEvent.click(bar.getByRole("button", { name: "Show fewer" }));
    expect(bar.queryByText("Question 5?")).toBeNull();
  });

  it("asks what needs the person once, in the band over the chat, with the recommended answer and the item a press away", async () => {
    const askingItem: BotItem = {
      number: 14, title: "Move macOS CI", state: "needsYou", askedBy: "owner", addedBy: "b1",
      created: "2026-11-20T09:00:00Z", modified: "2026-11-20T09:00:00Z", spentUsd: 1.25,
      question: { id: "q14", text: "Approve runner migration?", answers: ["Not now", "Approve and start"], recommended: 1, asked: "2026-11-20T09:10:00Z" },
    };
    mocks.needs = {
      entries: [{ kind: "item", botId: "b1", at: "2026-11-20T09:10:00Z", item: askingItem }],
      counts: [{ botId: "b1", needsYou: 1, inProgress: 1 }],
    };
    mocks.itemsByBot = { b1: { items: [askingItem], unreadable: 0 } };
    view();

    // Closed, the panel cannot say what waits: the header counts it, and leads there.
    act(() => setPrefs({ panelOpen: false }));
    const count = screen.getByRole("button", { name: "1 needs you" });
    expect(count.textContent).toBe("1");
    expect(count.className).toContain("text-warning");
    fireEvent.click(count);
    expect(getPrefs().panelOpen).toBe(true);
    expect(takePanelTab()).toBe("bot");
    expect(screen.queryByTestId("bot-inspector-count")).toBeNull();

    // Top Needs you bar: 1-click recommended answer
    const bar = screen.getByTestId("bot-needs-you-bar");
    expect(bar.textContent).toContain("Approve runner migration?");
    // The panel beside it lists the item as work, not the question again.
    expect(within(screen.getByTestId("bot-inspector-panel")).queryByText("Approve runner migration?")).toBeNull();
    expect(screen.getByTestId("inspector-item-row").textContent).toContain("needs you");
    fireEvent.click(within(bar).getByTestId("bot-needs-you-quick-answer"));
    await waitFor(() => expect(mocks.answerBotItem).toHaveBeenCalledWith("b1", 14, { answer: 1 }, "q14"));

    // Inspect opens BotItemPage sheet cleanly, Back closes it
    fireEvent.click(within(bar).getByTestId("bot-needs-you-inspect"));
    expect(await screen.findByTestId("bot-item-page")).toBeTruthy();
    expect(screen.getByTestId("bot-item-page").textContent).toContain("Atlas item #14");
    fireEvent.click(screen.getByTestId("bot-item-back"));
    await waitFor(() => expect(screen.queryByTestId("bot-item-page")).toBeNull());
  });

  it("supports inline Give task, backlog live spend, sessions switcher, and StartedRunRow without experimentalSwitches gate", async () => {
    const activeItem: BotItem = {
      number: 7, title: "Audit token storage", state: "inProgress", askedBy: "owner", addedBy: "b1",
      created: "2026-11-20T09:00:00Z", modified: "2026-11-20T09:00:00Z", spentUsd: 2.45,
    };
    mocks.itemsByBot = { b1: { items: [activeItem], unreadable: 0 } };
    mocks.runsByLead = {
      started: { id: "r1", goal: "Migrate runners", state: "running", pieces: [] } as unknown as Run,
    };

    const { rerender } = view();

    // Inline Give task input
    const input = screen.getByPlaceholderText("Give Atlas a task…");
    fireEvent.change(input, { target: { value: "Review release notes" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(mocks.giveBotWork).toHaveBeenCalledWith("b1", "Review release notes", ""));

    // Backlog item with live $ spend on Home tab
    const itemRow = screen.getByTestId("inspector-item-row");
    expect(itemRow.textContent).toContain("Audit token storage");
    expect(within(itemRow).getByTestId("inspector-item-spend").textContent).toBe("$2.45");

    // Sessions switcher + StartedRunRow live on Chats tab
    fireEvent.click(screen.getByTestId("inspector-tab-chats"));
    const chats = screen.getByRole("region", { name: "Chats with Atlas" });
    expect(within(chats).getAllByRole("button").map((row) => row.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("Home chat"), expect.stringContaining("Chat with Atlas")]),
    );
    expect(within(screen.getByRole("region", { name: "Started by Atlas" })).getByText("Run · Migrate runners")).toBeTruthy();

    // Selecting a chat switches SessionView
    fireEvent.click(screen.getByText("Chat with Atlas"));
    expect(mocks.selectSession).toHaveBeenCalledWith("other");
    rerender(<BotView botId="b1" chatId="other" sidebarOpen onToggleSidebar={() => {}} titlebarInset={78} />);
    expect(screen.getByTestId("session-view").textContent).toContain("other");
    expect(screen.getByTestId("session-view").dataset.noNewTab).toBe("true");
  });

  it("says in the panel that the duties cannot be read, and not that there are none", () => {
    mocks.automations = { ...mocks.automations, automations: [], error: "the runtime does not answer" } as typeof mocks.automations;
    view();
    const why = screen.getByTestId("inspector-duties-unreadable");
    expect(why.textContent).toContain("Couldn't read the duties: the runtime does not answer");
    expect(within(why).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/None yet\. Ask/)).toBeNull();
  });

  it("lists its duties with a switch and Run on each, says which runs now and which waits to be checked, and links to the calendar", async () => {
    const runningDuty: Automation = {
      id: "d1", name: "CI Watch", enabled: true, projectPath: "/bots/b1", harness: "claude", model: "", mode: "bypassPermissions",
      prompt: "Check CI", workspace: "newWorktree", reuseSession: false, archiveOnComplete: false, keepLatestRunVisible: false,
      schedule: { kind: "cron", cron: "*/15 * * * *", weekdays: [], timezone: "UTC", dtstart: "2026-01-01T00:00:00Z" },
      missedRunGraceMinutes: 30, nextRunAt: "2026-11-20T10:15:00Z", created: "2026-11-20T09:00:00Z", modified: "2026-11-20T09:00:00Z",
      bot: { id: "b1", reportsTo: "terminalx" },
    };
    const quarantinedDuty = {
      ...runningDuty,
      id: "d2",
      name: "Imported check",
      enabled: false,
      created: "2026-11-20T09:30:00Z",
      quarantinedShellApproval: true,
    } as Automation;
    mocks.automations = {
      loaded: true,
      automations: [runningDuty, quarantinedDuty],
      runs: { d1: [{ runId: "r1", runNumber: 1, automationId: "d1", trigger: "scheduled", status: "running", repeatCount: 1, startedAt: "2026-11-20T10:00:00Z" }] },
      loadingRuns: {},
      issueStates: {},
    };

    view();
    const rows = screen.getAllByTestId("inspector-duty-row");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByTestId("inspector-duty-running").textContent).toContain("Running");
    expect(within(rows[1]).getByTestId("inspector-duty-quarantined").textContent).toBe("Check its command first");
    expect((within(rows[1]).getByTestId("inspector-duty-run") as HTMLButtonElement).disabled).toBe(true);

    // Inline toggle & Run
    fireEvent.click(within(rows[0]).getByTestId("inspector-duty-switch"));
    await waitFor(() => expect(mocks.dutySwitch).toHaveBeenCalledWith("b1", "d1", false));
    // One that runs already is not started again.
    expect((within(rows[0]).getByTestId("inspector-duty-run") as HTMLButtonElement).disabled).toBe(true);

    // Quiet hours summary & Calendar button
    expect((await screen.findByTestId("inspector-quiet-hours")).textContent).toContain("22:00–07:00");
    fireEvent.click(screen.getByTestId("inspector-open-calendar"));
    expect(mocks.showBotsDuties).toHaveBeenCalled();

    // Manage duties drawer
    fireEvent.click(screen.getByTestId("inspector-manage-duties"));
    expect(await screen.findByTestId("bot-duties")).toBeTruthy();
  });

  it("runs a duty now from its row", async () => {
    const duty = {
      id: "d1", name: "CI Watch", enabled: true, projectPath: "/bots/b1", harness: "claude", model: "", mode: "bypassPermissions",
      prompt: "Check CI", workspace: "newWorktree", reuseSession: false, archiveOnComplete: false, keepLatestRunVisible: false,
      schedule: { kind: "cron", cron: "*/15 * * * *", weekdays: [], timezone: "UTC", dtstart: "2026-01-01T00:00:00Z" },
      missedRunGraceMinutes: 30, nextRunAt: "2026-11-20T10:15:00Z", created: "2026-11-20T09:00:00Z", modified: "2026-11-20T09:00:00Z",
      bot: { id: "b1", reportsTo: "terminalx" },
    } as Automation;
    mocks.automations = { loaded: true, automations: [duty], runs: {}, loadingRuns: {}, issueStates: {} };
    view();
    fireEvent.click(screen.getByTestId("inspector-duty-run"));
    await waitFor(() => expect(mocks.dutyRun).toHaveBeenCalledWith("b1", "d1"));
  });

  it("names what it may do in the words its settings use", async () => {
    mocks.bots = { ...mocks.bots, bots: [{ ...atlas, access: "askOutward" }] };
    view();
    fireEvent.click(screen.getByTestId("inspector-tab-files"));
    expect((await screen.findByTestId("inspector-setup-access")).textContent).toContain("Asks before acting outside");
  });

  it("shows how it is set up, each line opening where it is read and changed", async () => {
    mocks.bots = { ...mocks.bots, unreadable: 2, bots: [{ ...atlas, access: "someday", runsOn: "cloud:w1" }] };
    view();

    fireEvent.click(screen.getByTestId("inspector-tab-files"));
    expect(await screen.findByText(/42 \/ 200 lines/)).toBeTruthy();
    // Only a possible secret is worth a word about secrets.
    expect(screen.queryByTestId("inspector-secret-hygiene")).toBeNull();
    expect(screen.getByTestId("inspector-setup-access").textContent).toContain("someday (read and report here)");
    expect(screen.getByTestId("inspector-setup-runs-on").textContent).toContain("cloud:w1");

    fireEvent.click(screen.getByTestId("inspector-setup-role"));
    expect((await screen.findByTestId("bot-role-memory")).textContent).toBe("b1 of 1, 2 unreadable");
    fireEvent.click(screen.getByTestId("bot-drawer-close"));

    fireEvent.click(screen.getByTestId("inspector-open-settings"));
    expect((await screen.findByTestId("bot-settings")).textContent).toBe("b1");
    expect(screen.getByTestId("bot-settings").dataset.part).toBe("");
    fireEvent.click(screen.getByTestId("bot-drawer-close"));

    fireEvent.click(screen.getByTestId("inspector-setup-runs-on"));
    expect((await screen.findByTestId("bot-settings")).dataset.part).toBe("computer");
  });

  it("names the open chat and where it came from in the header, and lists mention chats with source on Chats tab", () => {
    const mentioned = session("mentioned", { bot: { id: "b1" }, title: "acme/app#7: Move CI", botChannel: { kind: "github", label: "acme/app#7", url: "https://github.com/acme/app/pull/7#c1" } });
    mocks.sessions = { ...mocks.sessions, sessions: [home, other, mentioned] };
    view("mentioned");
    expect(screen.getByTestId("bot-header-source").dataset.source).toBe("github");
    expect(screen.getByRole("img", { name: "From GitHub" })).toBeTruthy();
    expect(screen.getByTestId("session-title").textContent).toBe("acme/app#7: Move CI");
    fireEvent.click(screen.getByTestId("inspector-tab-chats"));
    const chats = within(screen.getByRole("region", { name: "Chats with Atlas" }));
    const source = chats.getByTestId("bot-chat-source");
    expect(source.textContent).toMatch(/^GitHub · acme\/app#7 · /);
  });

  it("makes the home chat when there is none and selects it, and offers to try again when that fails", async () => {
    mocks.sessions = { ...mocks.sessions, sessions: [] };
    mocks.homeChat.mockResolvedValue(home);
    view();
    expect(screen.getByText(/Opening the home chat/)).toBeTruthy();
    await waitFor(() => expect(mocks.upsertSession).toHaveBeenCalledWith(home));
    expect(mocks.homeChat).toHaveBeenCalledWith("b1");
    expect(mocks.openBot).toHaveBeenCalledWith("b1");

    cleanup();
    mocks.homeChat.mockClear();
    mocks.homeChat.mockRejectedValue("The bot's home folder cannot be read.");
    view();
    expect(await screen.findByText(/home folder cannot be read/)).toBeTruthy();
    expect(screen.getByText(/The home chat could not be opened/)).toBeTruthy();
    // The bot's work and setup are there meanwhile, with its menu and New chat.
    expect(screen.getByTestId("bot-inspector-panel")).toBeTruthy();
    expect(screen.getByTestId("bot-menu")).toBeTruthy();
    expect(screen.getByTestId("bot-new-chat")).toBeTruthy();
    mocks.homeChat.mockResolvedValue(home);
    mocks.upsertSession.mockClear();
    fireEvent.click(screen.getByTestId("bot-home-retry"));
    await waitFor(() => expect(mocks.upsertSession).toHaveBeenCalledWith(home));
    expect(mocks.homeChat).toHaveBeenCalledTimes(2);
  });

  it("offers a way on when the home chat never comes", () => {
    vi.useFakeTimers();
    try {
      mocks.sessions = { ...mocks.sessions, sessions: [] };
      mocks.homeChat.mockReturnValue(new Promise(() => {}));
      view();
      expect(screen.queryByTestId("bot-home-retry")).toBeNull();
      act(() => void vi.advanceTimersByTime(8_000));
      expect(screen.getByText("Opening the home chat takes longer than usual")).toBeTruthy();
      fireEvent.click(screen.getByTestId("bot-home-retry"));
      expect(mocks.homeChat).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/Opening the home chat…/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers to try again what failed, and to put the message away", async () => {
    mocks.newChat.mockRejectedValueOnce("The disk is full.").mockResolvedValue(other);
    view();
    fireEvent.click(screen.getByTestId("bot-new-chat"));
    expect(await screen.findByText("The disk is full.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bot-failure-retry"));
    await waitFor(() => expect(mocks.selectSession).toHaveBeenCalledWith("other"));
    expect(screen.queryByTestId("bot-failure")).toBeNull();

    mocks.newChat.mockRejectedValueOnce("The disk is full.");
    fireEvent.click(screen.getByTestId("bot-new-chat"));
    await screen.findByText("The disk is full.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("bot-failure")).toBeNull();
  });

  it("reads its work and what needs the person again when that could not be read", async () => {
    mocks.itemsError = "The list is locked.";
    view();
    expect(screen.queryByTestId("inspector-no-items")).toBeNull();
    fireEvent.click(within(screen.getByTestId("inspector-items-error")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mocks.reloadBotItems).toHaveBeenCalledWith("b1"));
    cleanup();

    mocks.itemsError = null;
    mocks.needsError = "The runtime did not answer.";
    view();
    expect(screen.getByTestId("inspector-needs-error").textContent).toContain("The runtime did not answer.");
    act(() => setPrefs({ panelOpen: false }));
    expect(screen.getByRole("button", { name: "Couldn't read what needs you" })).toBeTruthy();
  });

  it("says what a session of the bot's wants to run, and leads there to answer: nothing is allowed from the band", () => {
    mocks.needs = {
      entries: [{ kind: "permission", botId: "b1", at: "2026-11-20T09:10:00Z", sessionId: "other", tabId: "other-t", requestId: "p1", sessionTitle: "Chat", tool: "Bash", what: "Run git push", detail: "git push origin main", cut: false, options: ["allow", "deny"] }],
      counts: [{ botId: "b1", needsYou: 1, inProgress: 0 }],
    } as unknown as NeedsYou;
    view("home");
    const bar = within(screen.getByTestId("bot-needs-you-bar"));
    expect(bar.getByText(/Run git push/)).toBeTruthy();
    expect(bar.queryByRole("button", { name: /allow/i })).toBeNull();
    fireEvent.click(bar.getByRole("button", { name: "Answer" }));
    expect(mocks.openTarget).toHaveBeenCalledWith({ sessionId: "other", tabId: "other-t" });
    // Folded, it still says what waits.
    fireEvent.click(bar.getByTestId("bot-needs-you-collapse"));
    expect(bar.getByText(/Run git push/)).toBeTruthy();
  });

  it("offers to read Slack and Telegram again when they could not be read", async () => {
    mocks.chatApps.mockRejectedValueOnce("The runtime did not answer.");
    view();
    fireEvent.click(screen.getByTestId("inspector-tab-connectors"));
    fireEvent.click(within(await screen.findByTestId("inspector-chat-apps-error")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId("inspector-chat-apps-error")).toBeNull());
    expect((screen.getByRole("button", { name: "Connect Slack" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("leads to a question another session of the bot's asks, on the tab that asks it, and not to the one on screen", () => {
    const question = (sessionId: string, tabId: string) => ({ kind: "agentQuestion" as const, botId: "b1", at: "2026-11-20T09:10:00Z", sessionId, tabId, requestId: `${sessionId}-q`, sessionTitle: sessionId, questions: [{ question: `Asked in ${sessionId}?`, options: [] }] });
    mocks.sessions = { ...mocks.sessions, sessions: [{ ...home, tabs: [{ id: "home-t" }], activeTab: "home-t" } as SessionEntry, other] };
    mocks.needs = { entries: [question("home", "home-t"), question("other", "other-t")], counts: [{ botId: "b1", needsYou: 2, inProgress: 0 }] } as unknown as NeedsYou;
    view("home");
    const bar = within(screen.getByTestId("bot-needs-you-bar"));
    expect(bar.queryByText("Asked in home?")).toBeNull();
    fireEvent.click(bar.getByRole("button", { name: "Answer" }));
    expect(mocks.openTarget).toHaveBeenCalledWith({ sessionId: "other", tabId: "other-t" });
  });

  it("starts another chat from header button and selects it", async () => {
    mocks.newChat.mockResolvedValue(other);
    view();
    fireEvent.click(screen.getByTestId("bot-new-chat"));
    await waitFor(() => expect(mocks.selectSession).toHaveBeenCalledWith("other"));
    expect(mocks.upsertSession).toHaveBeenCalledWith(other);
  });

  it("uses store dismissResume on CLI resume request and pauses/resumes from header", async () => {
    mocks.bots = { ...mocks.bots, bots: [{ ...atlas, paused: { at: new Date().toISOString(), by: "owner" }, resumeRequest: { at: new Date().toISOString(), by: "cli" } }] };
    view();
    const banner = screen.getByText(/Resume Atlas\?/).closest<HTMLElement>("[role=status]")!;
    expect(banner.textContent).toContain("Resume Atlas? The terminalx command line asked to resume it. Only you can, here.");
    fireEvent.click(within(banner).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(mocks.dismissResume).toHaveBeenCalledWith("b1"));
    expect(mocks.resumeBot).not.toHaveBeenCalled();
    fireEvent.click(within(banner).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(mocks.resumeBot).toHaveBeenCalledWith("b1"));
  });

  it("gives all 8 built-in BotAvatar roles distinct tinted palettes", () => {
    const roles = ["cto", "chief-of-staff", "ux-designer", "qa-engineer", "release-manager", "docs-writer", "security-auditor", "watcher"];
    const tones = roles.map((id) => roleMark(id).tone);
    expect(new Set(tones).size).toBe(8);
    for (const tone of tones) expect(tone).not.toContain("muted-foreground");
  });

  it("never says a bot is gone when unreadable bots exist, and clears error when switching bots", async () => {
    mocks.bots = { ...mocks.bots, bots: [], unreadable: 1 };
    view();
    expect(screen.getByText("This bot cannot be read by this version of TerminalX")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bot-check-update"));
    expect(mocks.checkForUpdate).toHaveBeenCalled();
    cleanup();

    const iris: Bot = { ...atlas, id: "b2", slug: "iris", name: "Iris", roleTitle: "QA" };
    mocks.bots = { ...mocks.bots, bots: [atlas, iris], unreadable: 0 };
    mocks.newChat.mockRejectedValueOnce(new Error("new chat failed on atlas"));
    const rendered = render(<BotView botId="b1" chatId={null} sidebarOpen onToggleSidebar={() => {}} titlebarInset={0} />);
    fireEvent.click(screen.getByTestId("bot-new-chat"));
    expect(await screen.findByText(/new chat failed on atlas/)).toBeTruthy();
    rendered.rerender(<BotView botId="b2" chatId={null} sidebarOpen onToggleSidebar={() => {}} titlebarInset={0} />);
    await waitFor(() => expect(screen.queryByText(/new chat failed on atlas/)).toBeNull());
  });
});

describe("a bot that is not in the list", () => {
  it("says the bots could not be read, reads them again, and leads to all bots", async () => {
    mocks.bots = { ...mocks.bots, bots: [], error: "bots.json is locked." };
    view();
    expect(screen.getByText("bots.json is locked.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bots-read-again"));
    expect(mocks.reloadBots).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((screen.getByTestId("bots-read-again") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("bot-all-bots"));
    expect(mocks.showBotsTeam).toHaveBeenCalled();
  });

  it("offers to read the bots again when reading them takes long", () => {
    vi.useFakeTimers();
    try {
      mocks.bots = { ...mocks.bots, bots: [], loaded: false };
      view();
      expect(screen.getByText("Reading the bots…")).toBeTruthy();
      act(() => void vi.advanceTimersByTime(8_000));
      fireEvent.click(screen.getByTestId("bots-read-again"));
      expect(mocks.reloadBots).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leads from a bot that is gone to the bots that are here", () => {
    mocks.bots = { ...mocks.bots, bots: [] };
    view();
    expect(screen.getByText("This bot is no longer here")).toBeTruthy();
    // The sidebar is open, and the page has its title row all the same: on Windows and Linux the window's buttons are in it.
    expect(within(screen.getByRole("main")).getByRole("banner").hasAttribute("data-tauri-drag-region")).toBe(true);
    fireEvent.click(screen.getByTestId("bot-all-bots"));
    expect(mocks.showBotsTeam).toHaveBeenCalled();
  });
});

describe("the title row while a bot has no chat to show", () => {
  const icon = (button: HTMLElement) => button.querySelector("svg")?.getAttribute("data-icon");
  const sidebarToggles = () => screen.queryAllByRole("button", { name: /sidebar/i });

  it("draws one Show sidebar toggle while the sidebar is closed, none while it is open, with or without the bot", () => {
    mocks.sessions = { ...mocks.sessions, sessions: [] };
    mocks.homeChat.mockReturnValue(new Promise(() => {}));
    const rendered = render(<BotView botId="b1" chatId={null} sidebarOpen={false} onToggleSidebar={() => {}} titlebarInset={0} />);
    expect(sidebarToggles()).toHaveLength(1);
    const show = screen.getByRole("button", { name: "Show sidebar" });
    expect(icon(show)).toBe("panel-left");
    expect(show.hasAttribute("aria-pressed")).toBe(false);

    rendered.rerender(<BotView botId="b1" chatId={null} sidebarOpen onToggleSidebar={() => {}} titlebarInset={0} />);
    expect(sidebarToggles()).toHaveLength(0);

    // A bot that is not there draws the bare title strip, which has the one toggle too.
    mocks.bots = { ...mocks.bots, bots: [] };
    rendered.rerender(<BotView botId="gone" chatId={null} sidebarOpen={false} onToggleSidebar={() => {}} titlebarInset={0} />);
    expect(sidebarToggles()).toHaveLength(1);
    expect(icon(screen.getByRole("button", { name: "Show sidebar" }))).toBe("panel-left");
  });

  it("tells the session view whether the sidebar is open, so its header has the one toggle", () => {
    const { container } = render(<BotView botId="b1" chatId="home" sidebarOpen={false} onToggleSidebar={() => {}} titlebarInset={0} />);
    expect(container.querySelector("[data-sidebar-open]")!.getAttribute("data-sidebar-open")).toBe("false");
    expect(sidebarToggles()).toHaveLength(0);
  });

  it("keeps Needs you disclosure before actions in DOM order and separates a paused banner with a hairline", () => {
    const askingItem: BotItem = {
      number: 14, title: "Move macOS CI", state: "needsYou", askedBy: "owner", addedBy: "b1",
      created: "2026-11-20T09:00:00Z", modified: "2026-11-20T09:00:00Z", spentUsd: 1.25,
      question: { id: "q14", text: "Approve runner migration?", answers: ["Not now", "Approve and start"], recommended: 1, asked: "2026-11-20T09:10:00Z" },
    };
    mocks.bots = { ...mocks.bots, bots: [{ ...mocks.bots.bots[0]!, paused: { at: "2026-11-20T09:00:00Z", by: "owner" } }] };
    mocks.needs = { entries: [{ kind: "item", botId: "b1", at: "2026-11-20T09:10:00Z", item: askingItem }], counts: [{ botId: "b1", needsYou: 1, inProgress: 0 }] };
    mocks.itemsByBot = { b1: { items: [askingItem], unreadable: 0 } };
    view();
    const bar = screen.getByTestId("bot-needs-you-bar");
    expect(bar.className).toContain("@container/needs-you");
    // All that stands above the chat shares one limit and scrolls as one, so the band has none of its own.
    const notices = bar.closest("[data-testid=bot-notices]")!;
    expect(notices.className).toContain("max-h-[max(6rem,min(55%,calc(100%-15rem)))]");
    expect(notices.className).toContain("overflow-y-auto");
    expect(bar.className).not.toMatch(/max-h-|overflow-/);
    const collapse = within(bar).getByTestId("bot-needs-you-collapse");
    const quick = within(bar).getByTestId("bot-needs-you-quick-answer");
    // Disclosure trigger precedes entry actions in DOM order (WCAG 2.4.3), with no CSS order flip.
    expect(collapse.compareDocumentPosition(quick) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(collapse.className).not.toContain("order-");
    const pausedBanner = screen.getByRole("status");
    expect(pausedBanner.className).toContain("border-b");
    expect(pausedBanner.className).toContain("border-hairline");
  });
});
