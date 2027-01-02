import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, SessionEntry, TabStatus } from "@/types/session";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), automations: [] as unknown[], runs: {} as Record<string, unknown[]>, loadRuns: vi.fn(async (_id: string) => [] as unknown[]), bots: [] as unknown[], folders: [] as unknown[], arranged: [] as unknown[], unreadable: 0 }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("./AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/components/account/AccountSidebarEntry", () => ({ AccountSidebarEntry: () => null }));
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations: mocks.automations, runs: mocks.runs }), loadAutomationRuns: mocks.loadRuns }));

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
  mocks.folders = [];
  mocks.arranged = [];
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
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: { change?: unknown }) => {
    if (command === "data_privacy_status") return { enabled: false, managed: false };
    if (command === "list_projects") return { projects, lastSelected: null };
    if (command === "list_sessions") return list;
    if (command === "list_harnesses" || command === "list_workspaces") return [];
    if (command === "chats_dir") return "/store/Chats";
    if (command === "bot_list") return { revision: 1, bots: mocks.bots, folders: mocks.folders, unreadable: mocks.unreadable };
    // The rules are the runtime's (`bots::arrange`): here, what was asked is kept and the list set for it is answered.
    if (command === "bots_arrange") { mocks.arranged.push(args?.change); return { revision: 1 + mocks.arranged.length, bots: mocks.bots, folders: mocks.folders, unreadable: 0 }; }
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

describe("a chat whose turn failed", () => {
  const failed = (id: string, hours: number, more = {}) => { const entry = chat(id, hours, more, "completed"); return { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, turnFailed: true })), rowStatus: { tabs: [{ status: "completed", activity: "turn_failed" }] } } as SessionEntry; };

  it("has the mark of a failure on its row, in place of the unread dot, and says it in its tooltip and to a screen reader, for a bot's chat and for any session", async () => {
    const own = session("own", 4, { branch: "own" }, "completed");
    await show([home(), failed("broke", 3), { ...own, rowStatus: { tabs: [{ status: "completed", activity: "turn_failed" }] } } as SessionEntry, session("fine", 5, { branch: "fine" }, "completed")]);
    for (const title of ["Title broke", "Title own"]) {
      const mark = within(rowOf(title)).getByTestId("row-status-dot");
      expect([mark.dataset.statusTone, mark.textContent, mark.title]).toEqual(["error", "", "Failed"]);
      expect(within(rowOf(title)).queryByTestId("row-unread-dot")).toBeNull();
      expect(within(rowOf(title)).getByRole("button", { description: /Unread\.\s*Failed/ })).toBeTruthy();
    }
    expect(within(rowOf("Title fine")).queryByTestId("row-status-dot")).toBeNull();
    expect(within(rowOf("Title fine")).getByTestId("row-unread-dot")).toBeTruthy();
  });

  it("is counted on its bot's row while that is folded", async () => {
    prefs.setPrefs({ sidebarSections: { "bot:b1": "collapsed" } });
    await show([home(), failed("broke", 3)]);
    expect(screen.queryAllByTestId("bot-row-folded-mark").map((mark) => [mark.dataset.state, mark.title])).toEqual([["failed", "1 chat failed"]]);
    expect(screen.getByRole("button", { name: /^Atlas, CTO.*1 chat failed/ })).toBeTruthy();
  });

  it("has a row however old it is", async () => {
    await show([home(), ...Array.from({ length: 8 }, (_, i) => chat(`c${i}`, 50 - i)), failed("broke", 1)]);
    expect(titles(bots())).toContain("Title broke");
  });
});

describe("a bot whose agent stopped at a usage limit", () => {
  const limited = (id: string, resetsAtMs: number | undefined, more = {}) => { const entry = chat(id, 3, more); return { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, usageLimit: { resetsAtMs } })) } as SessionEntry; };
  const line = () => screen.getByTestId("bot-row-status");

  it("says so on its row, with the time it resets, open or folded, and beside a pause", async () => {
    const resets = Date.now() + 5 * 60_000;
    await show([home(), limited("stopped", resets)]);
    expect(line().textContent).toMatch(/^Limit until \S+/);
    expect(line().className).not.toContain("sr-only");
    expect(screen.getByRole("button", { name: /^Atlas, CTO, Limit until/ })).toBeTruthy();
    cleanup(); botStore.resetBotsForTests();
    mocks.bots = [{ ...atlas, paused: { at: at(1), by: "owner" } }];
    prefs.setPrefs({ sidebarSections: { "bot:b1": "collapsed" } });
    await show([home(), limited("stopped", undefined)]);
    expect(line().textContent).toMatch(/^Paused.* · Usage limit reached$/);
  });

  it("says nothing of a limit that has reset, or while the bot is at work", async () => {
    await show([home(), limited("stopped", Date.now() - 1000)]);
    expect(line().textContent).toBe("Quiet");
    cleanup(); botStore.resetBotsForTests();
    await show([home(), limited("stopped", Date.now() + 60_000), chat("works", 4, {}, "in_progress")]);
    expect(line().textContent).not.toContain("limit");
  });
});

describe("folders and pins of the bots", () => {
  const release = { id: "f1", name: "Release" };
  const bot = (id: string, name: string, extra = {}) => ({ ...atlas, id, slug: name.toLowerCase(), name, ...extra });
  const order = () => screen.getAllByTestId("bot-row").filter((row) => !row.closest("[inert]")).map((row) => row.dataset.bot);
  const menuOf = async (id: string) => { fireEvent.contextMenu(screen.getAllByTestId("bot-row").find((row) => row.dataset.bot === id)!); return screen.findByTestId("bot-row-menu"); };
  const press = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); };
  const submenu = async (menu: HTMLElement) => { const trigger = within(menu).getByTestId("bot-row-move"); trigger.focus(); fireEvent.keyDown(trigger, { key: "ArrowRight" }); return screen.findByTestId("bot-row-new-folder"); };

  it("lists the pinned bots, then the folders with theirs, then the rest", async () => {
    mocks.bots = [bot("b1", "Atlas"), bot("b2", "Wren", { folder: "f1" }), bot("b3", "Heron", { pinned: true })];
    mocks.folders = [release, { id: "f2", name: "Later" }];
    await show([home()]);
    expect(order()).toEqual(["b3", "b2", "b1"]);
    expect(within(screen.getByRole("list", { name: "Bots in Release" })).getAllByTestId("bot-row")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Heron, CTO, pinned/ })).toBeTruthy();
    // An empty folder is there to be filled.
    expect(within(screen.getByRole("group", { name: "Later" })).getByText("Drag a bot here")).toBeTruthy();
  });

  it("folds a folder, which then says how many things need the person, that one failed and that one works", async () => {
    mocks.bots = [bot("b1", "Atlas", { folder: "f1" })];
    mocks.folders = [release];
    prefs.setPrefs({ sidebarSections: {} });
    await show([home(), chat("asks", 3, {}, "waiting"), chat("asks2", 4, {}, "waiting"), chat("works", 5, {}, "in_progress")]);
    const fold = screen.getByTestId("bot-folder-fold");
    expect([fold.getAttribute("aria-expanded"), fold.getAttribute("aria-label")]).toEqual(["true", "Release, folder, 1 bot"]);
    expect(screen.queryByTestId("bot-folder-needs-you")).toBeNull();
    await press(fold);
    expect(prefs.getPrefs().sidebarSections["bot-folder:f1"]).toBe("collapsed");
    expect(fold.getAttribute("aria-label")).toBe("Release, folder, 1 bot, 2 need you, 1 at work");
    expect(screen.getByTestId("bot-folder-needs-you").textContent).toBe("2");
    expect(order()).toEqual([]);
  });

  it("unfolds the folder of a chat that is opened from elsewhere", async () => {
    mocks.bots = [bot("b1", "Atlas", { folder: "f1" })];
    mocks.folders = [release];
    prefs.setPrefs({ sidebarSections: { "bot-folder:f1": "collapsed", "bot:b1": "collapsed" } });
    await show([home(), chat("ask", 3)]);
    await act(async () => { store.selectSession("ask"); });
    expect(prefs.getPrefs().sidebarSections["bot-folder:f1"]).toBe("expanded");
    expect(titles(bots())).toContain("Title ask");
  });

  it("pins, moves in and out, and makes a folder, all by the row's menu", async () => {
    mocks.bots = [bot("b1", "Atlas"), bot("b2", "Wren", { folder: "f1" })];
    mocks.folders = [release];
    await show([home()]);
    await press(within(await menuOf("b1")).getByTestId("bot-row-pin"));
    await submenu(await menuOf("b1"));
    await press(screen.getByRole("menuitemradio", { name: "Release" }));
    await submenu(await menuOf("b2"));
    expect(screen.getByRole("menuitemradio", { name: "Release" }).getAttribute("aria-checked")).toBe("true");
    await press(screen.getByTestId("bot-row-move-out"));
    await press(await submenu(await menuOf("b1")));
    fireEvent.change(await screen.findByRole("textbox", { name: "Folder name" }), { target: { value: "Later" } });
    await press(screen.getByRole("button", { name: "Make folder" }));
    expect(mocks.arranged).toEqual([
      { do: "pin", bot: "b1", pinned: true }, { do: "move", bot: "b1", folder: "f1" }, { do: "move", bot: "b2", folder: null }, { do: "makeFolder", name: "Later", bot: "b1" },
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("puts a dragged bot where it is let go, also when the page was not redrawn since the pointer's last move", async () => {
    mocks.bots = [bot("b1", "Atlas"), bot("b2", "Wren", { folder: "f1" })];
    mocks.folders = [release, { id: "f2", name: "Later" }];
    await show([]);
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-testid=bot-row][data-bot=${id}]`)!;
    const folder = (id: string) => document.querySelector<HTMLElement>(`[data-folder=${id}]`)!;
    let under: Element = document.body;
    document.elementsFromPoint = () => { const all: Element[] = []; for (let node: Element | null = under; node; node = node.parentElement) all.push(node); return all; };
    const pointer = (type: string, y: number) => new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" ? 0 : 1, clientX: 20, clientY: y });
    const drag = async (id: string, to: Element) => {
      await act(async () => { row(id).dispatchEvent(pointer("pointerdown", 100)); });
      await act(async () => { document.dispatchEvent(pointer("pointermove", 120)); });
      under = to;
      // Both in one go: nothing is drawn between them.
      await act(async () => { document.dispatchEvent(pointer("pointermove", 300)); document.dispatchEvent(pointer("pointerup", 300)); });
    };
    try {
      await drag("b1", folder("f2"));
      expect(mocks.arranged).toEqual([{ do: "move", bot: "b1", folder: "f2" }]);
      await drag("b2", row("b1"));
      expect(mocks.arranged.at(-1)).toEqual({ do: "move", bot: "b2", folder: null });
      // Beside the list, and back on its own folder: nothing is asked for.
      await drag("b2", document.body);
      await drag("b2", folder("f1"));
      expect(mocks.arranged).toHaveLength(2);
      // For a moment after a drop the next click is swallowed, so that the drop is none. The next test clicks.
      const heard = vi.fn();
      document.body.addEventListener("click", heard);
      await vi.waitFor(() => { document.body.click(); expect(heard).toHaveBeenCalled(); });
      document.body.removeEventListener("click", heard);
    } finally {
      delete (document as Partial<Document>).elementsFromPoint;
    }
  });

  it("renames a folder, and asks before it deletes one that holds bots", async () => {
    mocks.bots = [bot("b1", "Atlas", { folder: "f1" })];
    mocks.folders = [release];
    await show([home()]);
    const { answerConfirm, pendingConfirm } = await import("@/lib/confirm");
    const menu = () => fireEvent.contextMenu(screen.getByTestId("bot-folder-fold"));
    menu();
    await press(await screen.findByTestId("bot-folder-rename"));
    fireEvent.change(await screen.findByRole("textbox", { name: "Folder name" }), { target: { value: "Shipping" } });
    await press(screen.getByRole("button", { name: "Rename" }));
    menu();
    await press(await screen.findByTestId("bot-folder-delete"));
    expect(pendingConfirm()!.request).toMatchObject({ title: "Delete the folder “Release”?", body: "The bot in it stays in the sidebar, in no folder." });
    expect(mocks.arranged).toEqual([{ do: "renameFolder", folder: "f1", name: "Shipping" }]);
    await act(async () => { answerConfirm(pendingConfirm()!.id, "action"); });
    expect(mocks.arranged.at(-1)).toEqual({ do: "deleteFolder", folder: "f1" });
  });
});

describe("a chat that goes on by itself", () => {
  const cutOff = (goesOnAt: number) => { const entry = chat("cut", 3, {}, "waiting"); return { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, goesOnAt })) } as SessionEntry; };
  const marks = () => screen.queryAllByTestId("bot-row-folded-mark").map((mark) => mark.dataset.state);

  it("is at work on its bot's row, and calls for the person by itself once its time has run out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      prefs.setPrefs({ sidebarSections: { "bot:b1": "collapsed" } });
      await show([home(), cutOff(Date.now() + 5_000)]);
      expect(marks()).toEqual(["working"]);
      expect(screen.getByTestId("bot-row-status").textContent).toMatch(/^Working/);
      // Nobody says anything more: the runtime may have ended.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000 + 30_000 + 200); });
      expect(marks()).toEqual(["waiting"]);
      expect(store.getSessionStore().sessions.find((entry) => entry.id === "cut")!.tabs[0]).not.toHaveProperty("goesOnAt", expect.any(Number));
    } finally { vi.useRealTimers(); }
  });

  it("takes the mark off once, and leaves no timer, where a later runtime tells it with a failed turn", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show([home()]);
      const quiet = vi.getTimerCount();
      const entry = cutOff(Date.now() - 60_000);
      await act(async () => { store.upsertSession({ ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, turnFailed: true })) }); });
      const armed = vi.spyOn(globalThis, "setTimeout");
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(armed.mock.calls.filter(([run]) => run.name === "dropRunOut")).toEqual([]);
      armed.mockRestore();
      expect(store.getSessionStore().sessions.find((session) => session.id === "cut")!.tabs[0]).toMatchObject({ goesOnAt: undefined, turnFailed: true });
      expect(vi.getTimerCount()).toBeLessThanOrEqual(quiet + 1); // the rows' own next look
    } finally { vi.useRealTimers(); }
  });

  it("says Working on its own row as soon as the time is known, without waiting for the next look", async () => {
    await show([home(), chat("cut", 3, {}, "waiting")]);
    expect(within(rowOf("Title cut")).getByTestId("row-status-dot").dataset.statusTone).toBe("waiting");
    await act(async () => { store.upsertSession(cutOff(Date.now() + 10_000)); });
    expect(within(rowOf("Title cut")).getByTestId("row-status-dot").dataset.statusTone).toBe("working");
    expect(within(rowOf("Title cut")).getByRole("button", { description: /Working/ })).toBeTruthy();
  });
});

describe("a chat whose turn failed and left its warning", () => {
  it("is told as failed on its row and on its folded bot, not as one that asks", async () => {
    const entry = chat("broke", 3, {}, "waiting");
    const broke = { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, turnFailed: true })) } as SessionEntry;
    await show([home(), broke]);
    expect(within(rowOf("Title broke")).getByTestId("row-status-dot").title).toBe("Failed");
    fireEvent.click(screen.getByTestId("bot-fold"));
    expect(screen.queryAllByTestId("bot-row-folded-mark").map((mark) => mark.dataset.state)).toEqual(["failed"]);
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
