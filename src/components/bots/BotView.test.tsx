import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Automation, AutomationRun } from "@/types/automations";
import type { Bot } from "@/types/bots";
import type { BotItem, NeedsYou } from "@/types/botItems";
import type { Run } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  bots: { loaded: true, bots: [] as Bot[], revision: 1, unreadable: 0, error: null as string | null, templates: null },
  sessions: { sessions: [] as SessionEntry[], harnesses: [{ id: "claude", name: "Claude Code" }] },
  automations: { loaded: true, automations: [] as Automation[], runs: {} as Record<string, AutomationRun[]>, loadingRuns: {}, issueStates: {} },
  runsByLead: {} as Record<string, Run | null>,
  needs: null as NeedsYou | null,
  needsError: null as string | null,
  openingItem: null as number | null,
  itemsByBot: {} as Record<string, { items: BotItem[]; unreadable: number }>,
  selectSession: vi.fn(),
  upsertSession: vi.fn(),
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
}));
vi.mock("@/lib/sessions", async (original) => ({
  ...(await original<typeof import("@/lib/sessions")>()),
  useSessionStore: () => mocks.sessions,
  selectSession: mocks.selectSession,
  upsertSession: mocks.upsertSession,
  openBot: vi.fn(),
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
  useBotItems: (botId: string) => ({ list: mocks.itemsByBot[botId] ? { botId, revision: 1, ...mocks.itemsByBot[botId] } : null, error: null }),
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
vi.mock("@/components/session/SessionView", () => ({
  SessionView: ({ session, chrome }: { session: SessionEntry; chrome?: { noNewTab?: boolean; hideHeader?: boolean; emptyState?: ReactNode } }) => (
    <div data-testid="session-view" data-no-new-tab={String(!!chrome?.noNewTab)} data-hide-header={String(!!chrome?.hideHeader)}>
      {session.id}
      {chrome?.emptyState}
    </div>
  ),
}));
vi.mock("@/components/bots/BotDuties", () => ({ BotDuties: ({ bot }: { bot: Bot }) => <div data-testid="bot-duties">{bot.name}'s duties</div> }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("./BotSettings", () => ({ BotSettings: ({ bot }: { bot: Bot }) => <div data-testid="bot-settings">{bot.id}</div> }));
vi.mock("@/components/settings/BotDetailSettings", () => ({
  BotDetailSettings: ({ bot, part }: { bot: Bot; part?: string | null }) => <div data-testid="bot-settings" data-part={part ?? ""}>{bot.id}</div>,
}));
vi.mock("./BotMenu", () => ({ BotMenu: ({ bot }: { bot: Bot }) => <button type="button" data-testid="bot-menu">{bot.name}'s menu</button> }));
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
  mocks.sessions = { sessions: [home, other, started], harnesses: [{ id: "claude", name: "Claude Code" }] };
  mocks.automations = { loaded: true, automations: [], runs: {}, loadingRuns: {}, issueStates: {} };
  mocks.runsByLead = {};
  mocks.needs = null;
  mocks.needsError = null;
  mocks.openingItem = null;
  mocks.itemsByBot = {};
  resetBotsPageForTests();
  resetBotChannelsForTests();
  resetChatAppsForTests();
  for (const mock of [
    mocks.selectSession, mocks.upsertSession, mocks.pauseBot, mocks.resumeBot, mocks.dismissResume,
    mocks.homeChat, mocks.newChat, mocks.giveBotWork, mocks.answerBotItem, mocks.tookOpening,
    mocks.showBotsTeam, mocks.showBotsDuties, mocks.dutySwitch, mocks.dutyRun,
  ]) mock.mockClear();
});
afterEach(cleanup);

describe("Chat-First BotView + Contextual Right Inspector (V2.1)", () => {
  it("has the bot's name, menu and new chat in one row, something to begin with in an empty chat, and a panel that repeats none of it", async () => {
    mocks.sessions = { ...mocks.sessions, sessions: [{ ...home, tabs: [{ id: "home-t" }], activeTab: "home-t" } as SessionEntry, other, started] };
    view();
    const header = screen.getByTestId("bot-header");
    expect(within(header).getByRole("heading", { name: "Atlas" })).toBeTruthy();
    // A top-level pane header sits on the titlebar row, at the titlebar's height.
    expect(header.className).toContain("h-(--titlebar-h)");
    expect(header.className).not.toMatch(/\bh-(9|10|12)\b/);
    expect(within(header).getByTestId("bot-avatar").dataset.role).toBe("cto");
    // The home chat is the bot itself: only another chat is named beside it.
    expect(within(header).queryByTestId("bot-header-session")).toBeNull();
    expect(within(header).getByTestId("bot-menu").textContent).toBe("Atlas's menu");

    // Inner SessionView header is hidden so there is no stacked double header.
    expect(screen.getByTestId("session-view").dataset.hideHeader).toBe("true");
    const emptyState = screen.getByTestId("bot-home-empty-state");
    expect(emptyState.textContent).toContain("Tell Atlas what you need");
    expect(emptyState.textContent).toContain("CTO, running on Claude Code");
    // A starter goes in the message box, to be changed or sent.
    fireEvent.click(within(emptyState).getAllByTestId("bot-starter")[0]);
    const { getDraft } = await import("@/lib/drafts");
    expect(getDraft("home-t")).toBe("What can you do for me here?");

    const panel = screen.getByTestId("bot-inspector-panel");
    expect(within(panel).queryByTestId("bot-menu")).toBeNull();
    expect(within(panel).getAllByRole("tab").map((tab) => tab.textContent?.trim())).toEqual(["Work", "Chats", "Apps", "Setup"]);
    expect(within(panel).getByTestId("inspector-no-items").textContent).toContain("Nothing in hand");
    act(() => within(panel).getByTestId("inspector-tab-home").focus());
    fireEvent.keyDown(within(panel).getByTestId("inspector-tab-home"), { key: "ArrowRight" });
    expect(within(panel).getByTestId("inspector-tab-chats").getAttribute("aria-selected")).toBe("true");

    fireEvent.click(within(header).getByTestId("bot-back-team"));
    expect(mocks.showBotsTeam).toHaveBeenCalled();
  });

  it("toggles the right Inspector open and closed, and responds to openBotInspector requests", async () => {
    view();
    expect(screen.getByTestId("bot-inspector-panel")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bot-inspector-toggle"));
    expect(screen.queryByTestId("bot-inspector-panel")).toBeNull();

    // Legacy "setup" request maps cleanly to the Setup tab.
    act(() => openBotInspector("b1", "setup"));
    expect(await screen.findByTestId("bot-inspector-panel")).toBeTruthy();
    expect(screen.getByTestId("inspector-tab-files").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("inspector-setup")).toBeTruthy();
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

    // Amber badge on Inspector toggle
    expect(screen.getByTestId("bot-inspector-count").textContent).toBe("1");
    expect(screen.getByTestId("bot-inspector-count").className).toContain("text-warning");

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
    expect(screen.getByTestId("bot-header-session").textContent).toBe("acme/app#7: Move CI");
    fireEvent.click(screen.getByTestId("inspector-tab-chats"));
    const chats = within(screen.getByRole("region", { name: "Chats with Atlas" }));
    const source = chats.getByTestId("bot-chat-source");
    expect(source.textContent).toMatch(/^GitHub · acme\/app#7 · /);
  });

  it("makes the home chat when there is none, and handles failure cleanly", async () => {
    mocks.sessions = { ...mocks.sessions, sessions: [] };
    mocks.homeChat.mockResolvedValue(home);
    view();
    expect(screen.getByText(/Opening the home chat/)).toBeTruthy();
    await waitFor(() => expect(mocks.upsertSession).toHaveBeenCalledWith(home));
    expect(mocks.homeChat).toHaveBeenCalledWith("b1");

    cleanup();
    mocks.homeChat.mockRejectedValue("The bot's home folder cannot be read.");
    view();
    expect(await screen.findByText(/home folder cannot be read/)).toBeTruthy();
    expect(screen.getByText(/The home chat could not be opened/)).toBeTruthy();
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
    const banner = screen.getByRole("status");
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
    expect(screen.getByText("This bot cannot be read by this version of TerminalX.")).toBeTruthy();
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

describe("BotView panel toggles", () => {
  const icon = (button: HTMLElement) => button.querySelector("svg")?.getAttribute("data-icon");
  const sidebarToggles = () => screen.queryAllByRole("button", { name: /sidebar/i });

  it("draws one Show sidebar toggle while the sidebar is closed, none while it is open, with or without the bot", () => {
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

  it("ends the header with one right-panel toggle whose icon and label follow the inspector", () => {
    view();
    const header = screen.getByTestId("bot-header");
    const toggle = screen.getByTestId("bot-inspector-toggle");
    expect(screen.getAllByRole("button", { name: /right panel/i })).toHaveLength(1);
    expect(toggle.getAttribute("aria-label")).toBe("Hide right panel");
    expect(icon(toggle)).toBe("panel-right-filled");
    expect(within(header).getAllByRole("button").at(-1)).toBe(toggle);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-label")).toBe("Show right panel");
    expect(icon(toggle)).toBe("panel-right");
    expect(within(header).getAllByRole("button").at(-1)).toBe(toggle);
  });
});
