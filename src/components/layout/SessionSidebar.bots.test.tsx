import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, SessionEntry, TabStatus } from "@/types/session";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), automations: [] as unknown[], runs: {} as Record<string, unknown[]>, loadRuns: vi.fn(async (_id: string) => [] as unknown[]), bots: [] as unknown[], unreadable: 0 }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("./AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/components/account/AccountSidebarEntry", () => ({ AccountSidebarEntry: () => null }));
vi.mock("@/lib/automations", () => ({ getAutomationStore: () => ({ automations: [], runs: {}, loaded: true }), subscribeAutomationStore: () => () => {}, useAutomationStore: () => ({ automations: mocks.automations, runs: mocks.runs }), loadAutomationRuns: mocks.loadRuns }));

const { TooltipProvider } = await import("@/components/ui/tooltip");
const { ProjectRail } = await import("./ProjectRail");
const { resetSavedSidebarScrollTop } = await import("./SessionSidebar");
const store = await import("@/lib/sessions");
const botStore = await import("@/lib/bots");
const botsPage = await import("@/lib/botsPage");
const prefs = await import("@/lib/prefs");
const experimental = await import("@/lib/experimentalSettings");

const at = (minute: number) => new Date(Date.UTC(2026, 10, 20) + minute * 60_000).toISOString();
const projects: Project[] = [{ path: "/repos/web", name: "web", kind: "git" }];
const session = (id: string, minute: number, extra: Partial<SessionEntry> = {}, status: TabStatus = "idle"): SessionEntry => ({
  id, projectPath: "/repos/web", cwd: "/repos/web", title: `Title ${id}`, created: at(minute), modified: at(minute), pinned: false, archived: false, worktreeRemoved: false, activeTab: `${id}-tab`,
  tabs: [{ id: `${id}-tab`, title: `Title ${id}`, harness: "codex", model: "", permissionMode: "auto", status, created: at(minute), modified: at(minute) }],
  ...extra,
});
const chat = (id: string, minute: number, extra: Partial<SessionEntry> = {}, status: TabStatus = "idle") =>
  session(id, minute, { kind: "quick", projectPath: `/scratch/${id}`, cwd: "/home/bots/b1", bot: { id: "b1" }, ...extra }, status);
const home = () => chat("home", 1, { title: "Home chat", bot: { id: "b1", home: true } });
const started = (id: string, minute: number, extra: Partial<SessionEntry> = {}) => session(id, minute, { branch: "cart-tests", botStarted: { id: "b1" }, parent: { sessionId: "home" }, ...extra });
const atlas = { id: "b1", slug: "atlas", name: "Atlas", roleTitle: "CTO", roleTemplateId: "cto", harness: "codex", model: "", access: "full", runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: at(0), modified: at(0) };

const scrolled = vi.fn();
beforeEach(() => {
  mocks.automations = [];
  mocks.runs = {};
  mocks.loadRuns.mockClear();
  mocks.bots = [atlas];
  mocks.unreadable = 0;
  scrolled.mockReset();
  Element.prototype.scrollIntoView = function (this: Element) { scrolled(this.querySelector("[data-row-title]")?.textContent ?? null); };
  resetSavedSidebarScrollTop();
  store.setShowArchived(false);
  prefs.setPrefs({ sidebarLayout: "simple", sidebarGroupBy: "project", sidebarSections: { "bot:b1": "expanded" }, sidebarProviderIcons: true, sidebarProject: null });
  experimental.noteExperimentalSettings({ bots: true, orchestratorRuns: false } as never);
});
afterEach(() => { cleanup(); botStore.resetBotsForTests(); botsPage.resetBotsPageForTests(); experimental.resetExperimentalSettingsForTests(); });

async function show(list: SessionEntry[], visibility?: Partial<import("./ProjectRail").SidebarVisibilityConfig>) {
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "data_privacy_status") return { enabled: false, managed: false };
    if (command === "list_projects") return { projects, lastSelected: null };
    if (command === "list_sessions") return list;
    if (command === "list_harnesses" || command === "list_workspaces") return [];
    if (command === "chats_dir") return "/store/Chats";
    if (command === "bot_list") return { revision: 1, bots: mocks.bots, unreadable: mocks.unreadable };
    return undefined;
  });
  await act(async () => { await store.bootSessions(); await store.refreshEverything(); store.selectSession(null); await botStore.bootBots(); });
  const noop = () => {};
  render(<TooltipProvider><ProjectRail onHide={noop} onOpenSettings={noop} onOpenAccount={noop} onOpenHome={noop} onNewSession={noop} onOpenIssues={noop} onOpenAgents={noop} onOpenAutomations={noop} onOpenSkills={noop} onSearch={noop} visibility={visibility} /></TooltipProvider>);
}
const titles = (within: ParentNode = document) => [...within.querySelectorAll("[data-row-title]")].filter((title) => !title.closest("[inert]")).map((title) => title.textContent);
const bots = () => screen.getByTestId("bots-sidebar-section");
const rowOf = (title: string) => [...document.querySelectorAll<HTMLElement>("[data-row-place]")].find((row) => row.querySelector("[data-row-title]")?.textContent === title)!;

describe("a session a bot started", () => {
  it.each(["simple", "status", "list"] as const)("is one row in the normal list of the %s layout, with a mark that names its bot", async (sidebarLayout) => {
    prefs.setPrefs({ sidebarLayout });
    await show([home(), started("cart", 5), session("own", 4, { branch: "own" })]);
    expect(titles().filter((title) => title === "Title cart")).toHaveLength(1);
    expect(titles(bots())).toEqual(["Home chat"]);
    const row = rowOf("Title cart");
    expect(row.closest("[data-testid=bots-sidebar-section]")).toBeNull();
    if (sidebarLayout === "simple") expect(screen.getByRole("group", { name: "web" }).contains(row)).toBe(true);
    expect(row.dataset.rowPlace).toContain("cart-tests");
    expect(within(row).getByTestId("provider-icon-stack").dataset.providers).toBe("codex");
    expect(within(row).getByTestId("started-by-bot").title).toBe("Started by Atlas");
    expect(within(row).getByRole("button", { description: /Started by Atlas/ })).toBeTruthy();
    expect(within(rowOf("Title own")).queryByTestId("started-by-bot")).toBeNull();
  });

  it("is counted in one quiet line under its bot, which leads to the list of them", async () => {
    await show([home(), started("cart", 5), started("ledger", 6)]);
    const line = screen.getByTestId("bot-started-sessions");
    expect(line.textContent).toBe("Started 2 sessions");
    expect(screen.getByRole("button", { name: "Started 2 sessions, show in Atlas's Chats" })).toBe(line);
    fireEvent.click(line);
    expect(botsPage.getBotInspectorRequest()).toMatchObject({ botId: "b1", tab: "chats" });
  });

  it("can be pinned like any other, and then has its one row under Pinned", async () => {
    await show([home(), started("cart", 5, { pinned: true })]);
    expect(titles(screen.getByTestId("pinned-group"))).toEqual(["Title cart"]);
    expect(titles().filter((title) => title === "Title cart")).toHaveLength(1);
  });
});

describe("a bot's own chats", () => {
  it("stay findable when their bot is gone, cannot be read, or the Bots section is hidden", async () => {
    const list = [home(), chat("ask", 3), started("cart", 5)];
    mocks.bots = [];
    mocks.unreadable = 1;
    await show(list);
    expect(titles()).toEqual(expect.arrayContaining(["Home chat", "Title ask", "Title cart"]));
    expect(screen.queryByTestId("started-by-bot")).toBeNull();
    cleanup();
    botStore.resetBotsForTests();
    mocks.bots = [atlas];
    mocks.unreadable = 0;
    await show(list, { showBots: false });
    expect(screen.queryByTestId("bots-sidebar-section")).toBeNull();
    expect(titles()).toEqual(expect.arrayContaining(["Home chat", "Title ask", "Title cart"]));
  });

  it("stay under a paused bot, and an archived one is in the Archived list", async () => {
    mocks.bots = [{ ...atlas, paused: { at: at(1), by: "owner" } }];
    await show([home(), chat("ask", 3), chat("old", 2, { archived: true })]);
    expect(titles(bots())).toEqual(["Home chat", "Title ask"]);
    fireEvent.click(screen.getByTestId("sidebar-archived-entry"));
    expect(titles(screen.getByTestId("sidebar-archived-view"))).toEqual(["Title old"]);
  });

  it("keep the name they were given after a reply, and only a chat with no name goes by what was asked", async () => {
    const tab = (title: string) => [{ ...session("x", 1).tabs[0], title }];
    await show([home(), chat("named", 4, { title: "Release plan", tabs: tab("What is left before we ship") }), chat("unnamed", 3, { title: "Chat with Atlas", tabs: tab("Sort the inbox") })]);
    expect(titles(bots())).toEqual(["Home chat", "Release plan", "Sort the inbox"]);
  });

  it("hold the workers of a run one of them leads, under that chat and nowhere else", async () => {
    await show([home(), chat("lead", 4), session("piece", 6, { branch: "piece", runWorker: true, botStarted: { id: "b1" }, parent: { sessionId: "lead" } })], { showWorkerSessions: true });
    expect(titles(bots())).toEqual(["Home chat", "Title lead", "Title piece"]);
    expect(within(bots()).getByRole("list", { name: "Agents of Title lead" })).toBeTruthy();
    expect(titles().filter((title) => title === "Title piece")).toHaveLength(1);
    expect(screen.queryByTestId("bot-started-sessions")).toBeNull();
  });

  it("shows the first six and any at work, and the rest on a press", async () => {
    await show([home(), ...Array.from({ length: 9 }, (_, i) => chat(`c${i}`, 50 - i, {}, i === 8 ? "in_progress" : "idle"))]);
    expect(titles(bots())).toEqual(["Home chat", "Title c0", "Title c1", "Title c2", "Title c3", "Title c4", "Title c8"]);
    const more = screen.getByTestId("bot-show-more");
    expect(more.textContent).toBe("Show 3 more");
    fireEvent.click(more);
    expect(titles(bots())).toHaveLength(10);
  });
});

describe("a folded bot", () => {
  it.each([null, { at: at(1), by: "owner" }])("says on its own row that a chat waits, a duty run failed and another works, none hiding the others (paused: %o)", async (paused) => {
    mocks.bots = [{ ...atlas, paused }];
    mocks.automations = [{ id: "d-fails", lastOutcome: "failed" }];
    mocks.runs = { "d-fails": [{ runId: "r1", runNumber: 1, sessionId: "fails", status: "failed" }] };
    prefs.setPrefs({ sidebarSections: { "bot:b1": "collapsed" } });
    await show([home(), chat("asks", 3, {}, "waiting"), chat("works", 4, {}, "in_progress"), chat("fails", 5, { botDuty: { id: "d-fails" } }, "completed")]);
    expect(titles(bots())).toEqual([]);
    const marks = () => screen.queryAllByTestId("bot-row-folded-mark").map((mark) => [mark.dataset.state, mark.title]);
    expect(marks()).toEqual([["waiting", "1 session waits for you"], ["failed", "1 duty run failed"], ["working", "1 session at work"]]);
    expect(screen.getByRole("button", { name: /^Atlas, CTO.*1 session waits for you, 1 duty run failed, 1 session at work/ })).toBeTruthy();
    // Open, the rows say it themselves.
    fireEvent.click(screen.getByTestId("bot-fold"));
    expect(marks()).toEqual([]);
    expect(titles(bots())).toHaveLength(4);
  });
});

describe("a bot's duty runs", () => {
  const run = (id: string, minute: number, duty: string, status: TabStatus = "completed") => chat(id, minute, { botDuty: { id: duty } }, status);

  it("fold into one line once they ended, while one that waits, runs or failed keeps its row", async () => {
    mocks.automations = [{ id: "d-fails", lastOutcome: "failed" }, { id: "d-fine", lastOutcome: "completed" }];
    mocks.runs = { "d-fails": [{ runId: "r2", runNumber: 2, sessionId: "fails-2", status: "failed" }, { runId: "r1", runNumber: 1, sessionId: "fails-1", status: "failed" }] };
    await show([home(), run("fine-1", 2, "d-fine"), run("fine-2", 3, "d-fine"), run("fails-1", 4, "d-fails"), run("fails-2", 5, "d-fails"), run("asks", 6, "d-ask", "waiting"), run("works", 7, "d-work", "in_progress")]);
    expect(titles(bots())).toEqual(["Home chat", "Title works", "Title asks", "Title fails-2"]);
    expect(within(rowOf("Title fails-2")).getByRole("button", { description: /the run failed/ })).toBeTruthy();
    const line = screen.getByTestId("bot-quiet-runs");
    expect(line.textContent).toBe("3 earlier duty runs");
    expect(line.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(line);
    expect(titles(bots())).toEqual(expect.arrayContaining(["Title fine-1", "Title fine-2", "Title fails-1"]));
  });
});

describe("a duty whose last run failed without a chat to show for it", () => {
  const good = () => chat("good", 5, { botDuty: { id: "d" } }, "completed");
  const failedRow = () => within(bots()).queryAllByRole("button", { description: /the run failed/ });

  it.each([
    ["before it had a session", { runId: "r2", runNumber: 2, status: "failed" }, []],
    ["and its session was archived", { runId: "r2", runNumber: 2, sessionId: "bad", status: "failed" }, [chat("bad", 6, { botDuty: { id: "d" }, archived: true }, "completed")]],
  ])("leaves the run before it, which went well, without a mark (%s)", async (_how, bad, archived) => {
    mocks.automations = [{ id: "d", lastOutcome: "failed" }];
    mocks.runs = { d: [bad, { runId: "r1", runNumber: 1, sessionId: "good", status: "completed" }] };
    await show([home(), good(), ...archived]);
    expect(failedRow()).toEqual([]);
    expect(screen.getByTestId("bot-quiet-runs").textContent).toBe("1 earlier duty run");
  });

  it("is not guessed at while its runs are not read: they are asked for once, and only for a duty that failed", async () => {
    mocks.automations = [{ id: "d", lastOutcome: "failed", lastRunAt: at(6) }, { id: "fine", lastOutcome: "completed", lastRunAt: at(6) }];
    await show([home(), good(), chat("other", 4, { botDuty: { id: "fine" } }, "completed")]);
    expect(failedRow()).toEqual([]);
    expect(mocks.loadRuns.mock.calls).toEqual([["d"]]);
    act(() => store.selectSession("home"));
    expect(mocks.loadRuns).toHaveBeenCalledTimes(1);
  });
});

describe("opening a session from somewhere else", () => {
  it("unfolds its project and scrolls to its row, and leaves other folds alone", async () => {
    prefs.setPrefs({ sidebarSections: { "project:/repos/web": "collapsed", "bot:b1": "collapsed" } });
    await show([home(), chat("ask", 3), started("cart", 5)]);
    expect(titles()).toEqual([]);
    vi.useFakeTimers();
    try {
      act(() => store.selectSession("cart"));
      act(() => { vi.advanceTimersByTime(400); });
    } finally { vi.useRealTimers(); }
    expect(titles()).toEqual(["Title cart"]);
    expect(prefs.getPrefs().sidebarSections).toMatchObject({ "project:/repos/web": "expanded", "bot:b1": "collapsed" });
    expect(scrolled).toHaveBeenLastCalledWith("Title cart");
    act(() => store.selectSession("ask"));
    expect(titles(bots())).toEqual(["Home chat", "Title ask"]);
  });
});

describe("the ages of the rows", () => {
  it.each(["simple", "list", "status"] as const)("go on by themselves in the %s layout, also while nothing changes", async (sidebarLayout) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      vi.setSystemTime(new Date(at(100)));
      prefs.setPrefs({ sidebarLayout });
      await show([session("a", 100, { branch: "a" })]);
      const age = () => rowOf("Title a").querySelector("[data-row-meta=time]")?.textContent;
      expect(age()).toBe("now");
      act(() => { vi.advanceTimersByTime(5 * 60_000); });
      expect(age()).toBe("5m");
      act(() => { vi.advanceTimersByTime(3 * 60 * 60_000); });
      expect(age()).toBe("3h");
    } finally { vi.useRealTimers(); }
  });
});

describe("quick jump", () => {
  it("numbers the rows from top to bottom as they are drawn, a bot's chats among them", async () => {
    await show([home(), chat("old", 2), chat("new", 9), started("cart", 5), session("own", 4, { branch: "own" })]);
    const drawn = titles();
    expect(drawn).toEqual(["Home chat", "Title new", "Title old", "Title cart", "Title own"]);
    act(() => { fireEvent.keyDown(window, { key: "Control", ctrlKey: true }); fireEvent.keyDown(window, { key: "Meta", metaKey: true }); });
    const numbered = [...document.querySelectorAll<HTMLElement>("[data-testid=quick-jump-badge]")].map((badge) => [badge.textContent!.replace(/\D/g, ""), badge.closest("[data-row-place]")!.querySelector("[data-row-title]")!.textContent]);
    expect(numbered).toEqual(drawn.map((title, index) => [String(index + 1), title]));
  });
});
