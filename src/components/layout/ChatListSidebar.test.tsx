import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectNoAutocorrect } from "@/test/autocorrect";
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
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Project, SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("./AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/components/account/AccountSidebarEntry", () => ({ AccountSidebarEntry: () => null }));
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations: [], runs: {} }) }));

const { ProjectRail } = await import("./ProjectRail");
const store = await import("@/lib/sessions");
const prefs = await import("@/lib/prefs");
const selection = await import("@/lib/rowSelection");
const botStore = await import("@/lib/bots");

const chatsPath = "/store/Chats";
const projects: Project[] = [{ path: "/repos/web", name: "web", kind: "git", color: "blue" }];
const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
const session = (id: string, projectPath: string, modified: string, extra: Partial<SessionEntry> = {}, status: SessionEntry["tabs"][number]["status"] = "idle"): SessionEntry => ({
  id, projectPath, cwd: projectPath, title: `Session ${id}`, created: modified, modified, pinned: false, archived: false, worktreeRemoved: false, activeTab: `${id}-tab`,
  tabs: [{ id: `${id}-tab`, title: `Talk ${id}`, harness: "claude", model: "", permissionMode: "auto", status, created: "", modified: "" }],
  ...extra,
});
let sessions: SessionEntry[];
let summaries: Record<string, { lastPrompt?: string; lastReply?: string; waitingOn?: string }>;

beforeEach(async () => {
  store.setShowArchived(false);
  prefs.setPrefs({ sidebarLayout: "list", sidebarSections: {}, sidebarSort: "updated", sidebarProject: null, sidebarFilters: {} });
  summaries = {};
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: { sessionIds?: string[] }) => {
    if (command === "list_projects") return { projects, lastSelected: null };
    if (command === "list_sessions") return sessions;
    if (command === "list_harnesses") return [];
    if (command === "chats_dir") return chatsPath;
    if (command === "list_workspaces") return [];
    // As the backend answers: the sessions as they are now, archived or back.
    if (command === "set_sessions_archived") {
      const { sessionIds, archived } = args as unknown as { sessionIds: string[]; archived: boolean };
      sessions = sessions.map((entry) => (sessionIds.includes(entry.id) ? { ...entry, archived } : entry));
      return sessionIds.map((id) => sessions.find((entry) => entry.id === id)!);
    }
    if (command === "session_summaries") {
      return (args?.sessionIds ?? []).flatMap((sessionId) => (summaries[sessionId] ? [{ sessionId, tabId: `${sessionId}-tab`, lastPrompt: null, lastReply: null, waitingOn: null, updatedAt: at(1), ...summaries[sessionId] }] : []));
    }
    return undefined;
  });
});
afterEach(cleanup);

const mount = (visibility?: Partial<import("./ProjectRail").SidebarVisibilityConfig>) => render(<TooltipProvider><ProjectRail visibility={visibility} onHide={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} /></TooltipProvider>);

async function boot(list: SessionEntry[]) {
  sessions = list;
  await act(async () => {
    await store.bootSessions();
    await store.refreshEverything();
  });
}

// A session row's own list item: groups (the Idle group, the active block) are list items too, around theirs.
const rows = () => within(screen.getByTestId("conversation-list")).getAllByRole("listitem").filter((item) => item.querySelector(":scope > [data-row-sessions]"));
const titleOf = (row: HTMLElement) => row.querySelector("[data-row-sessions] [data-row-title]")?.textContent;
const rowTitles = () => [...screen.getByTestId("conversation-list").querySelectorAll("[data-row-title]")].map((title) => title.textContent);

describe("one list of sessions (View → Group by Sections)", () => {
  it("lists every conversation in one list of one-line rows, pinned ones in the Pinned group, then newest, whatever project it is in", async () => {
    await boot([
      session("chat", chatsPath, at(3)),
      session("work", "/repos/web", at(2), { worktreeName: "fix-login", cwd: "/repos/web/.raccoon/worktrees/fix-login", branch: "raccoon/fix-login" }),
      session("old", "/repos/web", at(1), { pinned: true }),
      session("gone", chatsPath, at(4), { archived: true }),
    ]);
    mount();
    // A row is named by its session's title, never its branch (PRO-384).
    expect(rows().map(titleOf).filter(Boolean)).toEqual(["Talk old", "Talk chat", "Talk work"]);
    // Pinned sessions render cleanly without a heavy bordered Pinned header card by default.
    expect(within(screen.getByTestId("pinned-group")).getByText("Talk old")).toBeTruthy();
    expect(within(screen.getByTestId("pinned-group")).queryByRole("button", { name: "Pinned 1" })).toBeNull();
    // No project level, and no second line or bot face: the same compact rows as the project layout.
    expect(screen.queryByRole("group", { name: "web" })).toBeNull();
    expect(screen.queryByTestId("chat-preview")).toBeNull();
    expect(screen.queryByTestId("chat-mark")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: /^Group by/ }), { key: "ArrowRight" });
    expect((await screen.findByRole("menuitemradio", { name: "None" })).getAttribute("aria-checked")).toBe("true");
  });

  it("puts where a session works in its tooltip, and marks the unread and waiting ones", async () => {
    await boot([
      session("asks", "/repos/web", at(4), { worktreeName: "fix-login", cwd: "/repos/web/.raccoon/worktrees/fix-login", branch: "raccoon/fix-login" }, "waiting"),
      session("said", chatsPath, at(3), {}, "completed"),
      session("quiet", "/repos/web", at(1), { branch: "main" }),
    ]);
    mount();
    const [asks, said, quiet] = rows();
    // A mark, not a label: its name is the label.
    expect(within(asks!).getByRole("button", { description: /^Needs you/ })).toBeTruthy();
    expect(asks!.querySelector("[data-row-place]")?.getAttribute("data-row-place")).toBe("web · raccoon/fix-login · Talk asks");
    // Where a row lives is in its hover card now, not a native tooltip that would show beside it.
    expect(asks!.querySelector("[data-row-place]")!.hasAttribute("title")).toBe(false);
    // Unread is the title in the foreground colour plus a quiet dot, never bold (bold widens the text and re-truncates it);
    // it is still read out with the row's description.
    expect(within(said!).getByRole("button", { name: "Talk said", description: /^Unread\./ })).toBeTruthy();
    const saidTitle = said!.querySelector<HTMLElement>("[data-row-title]")!;
    expect(saidTitle.dataset.unread).toBe("true");
    expect(saidTitle.className).not.toContain("font-semibold");
    expect(saidTitle.className).toContain("text-foreground");
    const unreadDot = within(said!).getByTestId("row-unread-dot");
    // In the list layout the dot sits in the row's right slot, before its age.
    expect(unreadDot.closest("[data-row-slot]")).toBeTruthy();
    expect(unreadDot.getAttribute("aria-hidden")).toBe("true");
    expect(unreadDot.className).toContain("bg-info");
    expect(within(said!).queryByRole("img", { name: "Unread" })).toBeNull();
    expect(within(quiet!).queryByTestId("row-unread-dot")).toBeNull();
    expect(quiet!.querySelector<HTMLElement>("[data-row-title]")!.className).not.toContain("font-semibold");
    expect(said!.querySelector("[data-row-place]")?.getAttribute("data-row-place")).toBe("Talk said");
    // Nothing unread, nothing waiting.
    expect(within(quiet!).queryAllByRole("img")).toEqual([]);
    expect(quiet!.querySelector<HTMLElement>("[data-row-title]")!.dataset.unread).toBeUndefined();
  });

  it("opens a chat on click, and switches back to the project view from the View menu", async () => {
    await boot([session("one", chatsPath, at(1))]);
    mount();
    fireEvent.click(within(rows()[0]!).getByRole("button", { name: "Talk one" }));
    expect(store.getSessionStore().selectedSessionId).toBe("one");
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: /^Group by/ }), { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Project" }));
    expect(prefs.getPrefs().sidebarLayout).toBe("simple");
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: /^Group by/ }), { key: "ArrowRight" });
    expect((await screen.findByRole("menuitemradio", { name: "Project" })).getAttribute("aria-checked")).toBe("true");
  });
});

it("offers conversation-preserving cleanup in the list view and marks kept history", async () => {
  await boot([
    session("live", "/repos/web", at(2), { worktreeName: "live", cwd: "/repos/web/.raccoon/worktrees/live" }),
    session("kept", "/repos/web", at(1), { worktreeRemoved: true, removedWorkspace: { name: "old", path: "/repos/web/.raccoon/worktrees/old", branch: "topic" } }),
  ]);
  mount();
  // Set apart from the live chats under its fold (#696).
  expect(screen.queryByRole("button", { name: /^Talk kept/ })).toBeNull();
  // Folded, it stays in the page out of reach, so it can ease open.
  expect(screen.getByRole("button", { name: /^Talk kept/, hidden: true }).closest("[inert]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Removed workspaces (1)" }));
  const kept = screen.getByRole("button", { name: "Talk kept (workspace removed)" });
  expect(within(kept).getByText("removed")).toBeTruthy();
  expect(kept.closest("[data-row-place]")?.getAttribute("data-row-place")).toContain("/repos/web/.raccoon/worktrees/old · workspace removed · resumes in /repos/web");
  fireEvent.click(screen.getByRole("button", { name: "Menu for Talk live" }));
  expect(await screen.findByRole("menuitem", { name: "Delete…" })).toBeTruthy();
  expect(await screen.findByRole("menuitem", { name: /^Remove workspace…/ })).toBeTruthy();
});

describe("renaming a chat in the list", () => {
  it("opens Rename from a double-click, a right-click or the row's menu, with the developer's few actions beside it", async () => {
    await boot([session("a", "/repos/web", at(1), { branch: "dc/payments" })]);
    const { useDialogs, closeRenameSession } = await import("@/lib/dialogs");
    let opened: string | null = null;
    const Probe = () => {
      opened = useDialogs().renameSession;
      return null;
    };
    render(<Probe />);
    mount();
    const row = screen.getByRole("button", { name: "Talk a" });
    fireEvent.doubleClick(row);
    expect(opened).toBe("a");
    act(() => closeRenameSession());

    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      "Rename",
      expect.stringMatching(/^Pin$/),
      "Mark as unread",
      "Set aside",
      "Fork into a new session",
      "Share…",
      "Move to section",
      "Open",
      "Copy",
      "Issue and pull request",
      expect.stringMatching(/^Archive/),
      "Delete…",
    ]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Rename" }));
    expect(opened).toBe("a");
  });

  it("shows a branch by the label it was given", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: { sessionIds?: string[] }) =>
      command === "list_projects" ? { projects: [{ ...projects[0], branchLabels: { "dc/payments": "Payments" } }], lastSelected: null } : base(command, args),
    );
    await boot([session("a", "/repos/web", at(1), { branch: "dc/payments" })]);
    mount();
    expect(rows()[0]!.querySelector("[data-row-place]")?.getAttribute("data-row-place")).toBe("web · Payments · Talk a");
  });
});

describe("the archive in the chat list (#718)", () => {
  beforeEach(() => {
    store.setShowArchived(false);
    selection.clearPicked();
  });

  it("opens archived chats in the dedicated Archived sub-view via View or footer disclosure, and Unarchive puts one back", async () => {
    await boot([session("live", chatsPath, at(3)), session("old", chatsPath, at(5), { archived: true }), session("older", "/repos/web", at(1), { archived: true })]);
    mount();
    expect(rows().map(titleOf)).toEqual(["Talk live"]);
    expect(within(screen.getByTestId("sidebar-archived-entry")).getByTestId("sidebar-archived-count").textContent).toBe("2");

    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Archived only" }));
    const archivedView = screen.getByTestId("sidebar-archived-view");
    expect(within(archivedView).getByText("Archived (2)")).toBeTruthy();
    expect(rowTitles()).toEqual(["Talk older", "Talk old"]);
    expect([...archivedView.querySelectorAll("[data-row-place=\"web · Talk older\"]")]).toHaveLength(1);

    await act(async () => { fireEvent.click(within(archivedView).getByRole("button", { name: "Unarchive Talk old" })); });
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "set_session_archived").map(([, args]) => args)).toEqual([{ sessionId: "old", archived: false }]);
    expect(within(screen.getByTestId("sidebar-archived-view")).getByText("Archived (1)")).toBeTruthy();
    expect(rowTitles()).toEqual(["Talk older"]);

    fireEvent.click(screen.getByTestId("sidebar-archived-back"));
    expect(rowTitles()).toEqual(["Talk old", "Talk live"]);

    // Unarchiving the last remaining archived session auto-returns to Active view.
    fireEvent.click(screen.getByTestId("sidebar-archived-entry"));
    expect(screen.getByTestId("sidebar-archived-view")).toBeTruthy();
    await act(async () => { fireEvent.click(within(screen.getByTestId("sidebar-archived-view")).getByRole("button", { name: "Unarchive Talk older" })); });
    expect(screen.queryByTestId("sidebar-archived-view")).toBeNull();
    expect(screen.queryByTestId("sidebar-archived-entry")).toBeNull();
    expect(rowTitles()).toEqual(["Talk old", "Talk live", "Talk older"]);
  });

  it("picks chats for the bulk bar as the project view does", async () => {
    await boot([session("a", chatsPath, at(3)), session("b", chatsPath, at(2))]);
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Talk a" }), { metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Talk b" }), { shiftKey: true });
    const bar = screen.getByRole("toolbar", { name: "2 conversations selected" });
    expect(store.getSessions().selectedSessionId).toBeNull();
    await act(async () => { fireEvent.click(within(bar).getByRole("button", { name: /^Archive/ })); });
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "set_sessions_archived").map(([, args]) => args)).toEqual([{ sessionIds: ["a", "b"], archived: true }]);
    expect(screen.queryByRole("button", { name: "Talk a" })).toBeNull();
  });
});


describe("a bot's chats (PRO-468)", () => {
  afterEach(async () => {
    botStore.resetBotsForTests();
    (await import("@/lib/experimentalSettings")).resetExperimentalSettingsForTests();
  });

  it("keeps the Bots panel visible and bot sessions under their bot in both list and status layouts", async () => {
    const experimental = await import("@/lib/experimentalSettings");
    experimental.noteExperimentalSettings({
      nativeCodex: false,
      orchestratorRuns: false,
      localVmTasks: false,
      experimentalChatTerminalHandoff: false,
      experimentalLegacyPtyAgent: false,
      worktreeFromRemoteMain: true,
      antigravityClaudeGptLimits: false,
      bots: true,
    });
    const bot = { id: "b1", slug: "atlas", name: "Atlas", roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: at(1), modified: at(1) };
    const listing = { revision: 1, bots: [bot], unreadable: 0 };
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => (command === "bot_list" ? listing : answer(command, args)));
    await boot([
      session("plain", chatsPath, at(2)),
      session("home", chatsPath, at(3), { title: "Home chat", bot: { id: "b1", home: true } }, "idle"),
      session("slack-run", chatsPath, at(5), { title: "Deploy check", bot: { id: "b1" }, botChannel: { kind: "slack", label: "#eng-ops", url: "https://slack.example/eng-ops" } }, "in_progress"),
      session("gh-ask", chatsPath, at(6), { title: "Approve PR #42", bot: { id: "b1" }, botChannel: { kind: "github", label: "acme/app#42", url: "https://github.com/acme/app/pull/42" } }, "waiting"),
      session("duty-unread", chatsPath, at(4), { title: "Nightly audit", bot: { id: "b1" }, botDuty: { id: "d1" } }, "completed"),
      session("bot-archived", chatsPath, at(1), { title: "Old bot chat", bot: { id: "b1" }, archived: true }, "idle"),
      session("orphan", chatsPath, at(1), { bot: { id: "gone" } }),
    ]);
    await act(async () => botStore.bootBots());

    // Flat list layout: bot sessions stay under BotsSidebarSection (never duplicated in the flat Sessions list).
    prefs.setPrefs({ sidebarLayout: "list" });
    mount();
    expect(screen.getByTestId("bots-sidebar-section")).toBeTruthy();
    // Every row outside the Bots section: a bot's chats have their one row in it.
    const titlesOutside = () => [...document.querySelectorAll("[data-row-title]")].filter((title) => !title.closest("[data-testid=bots-sidebar-section]")).map((title) => title.textContent);
    const listTitles = titlesOutside();
    expect(listTitles).toContain("Talk plain");
    expect(listTitles, "a chat whose bot is gone stays where it can be found").toContain("Session orphan");
    expect(listTitles).not.toContain("Home chat");
    expect(listTitles).not.toContain("Deploy check");
    cleanup();

    // By-status layout: BotsSidebarSection stays visible above Sessions and bot sessions stay under their bot
    // without duplicating into the status groups.
    prefs.setPrefs({ sidebarLayout: "status" });
    mount();
    const botsSection = screen.getByTestId("bots-sidebar-section");
    expect(botsSection).toBeTruthy();
    expect(within(botsSection).getByTestId("bot-row").textContent).toContain("Atlas");
    // The home chat first, then the others in the list's own order; the duty's finished run is behind its line.
    const underBot = () => [...botsSection.querySelectorAll("[data-row-title]")].map((title) => title.textContent);
    expect(underBot()).toEqual(["Home chat", "Approve PR #42", "Deploy check"]);
    expect(within(botsSection).getByTestId("bot-quiet-runs").textContent).toBe("1 earlier duty run");

    // Only non-bot sessions (and orphaned bot sessions whose bot is gone) appear in the status groups.
    expect(screen.queryByRole("button", { name: /^Needs attention / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Running / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Unread / })).toBeNull();
    expect(screen.getByRole("button", { name: "Idle 2" })).toBeTruthy();

    const statusTitles = titlesOutside();
    expect(statusTitles).toContain("Talk plain");
    expect(statusTitles, "a chat whose bot is gone stays where it can be found").toContain("Session orphan");
    expect(statusTitles).not.toContain("Home chat");
    expect(statusTitles).not.toContain("Deploy check");
    expect(statusTitles).not.toContain("Old bot chat");

    // Clicking a bot session inside the Bots panel in status layout selects that exact session.
    fireEvent.click(within(botsSection).getByRole("button", { name: "Deploy check" }));
    expect(store.getSessionStore().selectedSessionId).toBe("slack-run");

    // Next/Previous session goes by the rows as they are drawn: through the bot's chats, its duty runs, and into the
    // status-grouped sessions, in both directions.
    const { stepVisibleSession } = await import("@/lib/sessionNavigation");
    const step = (direction: 1 | -1) => {
      act(() => {
        stepVisibleSession(direction);
      });
      return store.getSessionStore().selectedSessionId;
    };
    expect(step(-1)).toBe("gh-ask");
    expect(step(-1)).toBe("home");
    expect(step(1)).toBe("gh-ask");
    expect(step(1)).toBe("slack-run");
    expect(step(1)).toBe("duty-unread");
    // Open, a duty's run has a row though its line is closed.
    expect(underBot()).toContain("Nightly audit");
    expect(step(1)).toBe("plain");
    expect(step(1)).toBe("orphan");
    expect(step(-1)).toBe("plain");
  });
});

describe("rows inside a status group", () => {
  it("drop the working pill and mark that repeat their group's header, and keep the word for what the person is wanted for", async () => {
    await boot([
      session("busy", "/repos/web", at(3), {}, "in_progress"),
      session("asks", "/repos/web", at(2), {}, "waiting"),
      session("quiet", chatsPath, at(1)),
    ]);
    const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-row-sessions="${id}"]`)!;
    // The list layout keeps them: there is no header to repeat.
    prefs.setPrefs({ sidebarLayout: "list" });
    const pills = { showStatusPills: true, showStatusMarks: true };
    const { unmount } = render(<TooltipProvider><ProjectRail onHide={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} visibility={pills} /></TooltipProvider>);
    expect(within(rowOf("busy")).getByTestId("row-status-pill").textContent).toBe("Working");
    expect(rowOf("busy").querySelector("[data-session-status]")).toBeTruthy();
    unmount();
    // Grouped by status, the Running row has no Working pill or mark. The Needs attention header does not say what is wanted, so the word stays.
    prefs.setPrefs({ sidebarLayout: "status" });
    render(<TooltipProvider><ProjectRail onHide={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} visibility={pills} /></TooltipProvider>);
    expect(rowOf("busy").closest("[data-status-group]")?.getAttribute("data-status-group")).toBe("running");
    expect(within(rowOf("busy")).queryByTestId("row-status-pill")).toBeNull();
    expect(rowOf("busy").querySelector("[data-session-status]")).toBeNull();
    expect(rowOf("asks").closest("[data-status-group]")?.getAttribute("data-status-group")).toBe("needs_attention");
    expect(within(rowOf("asks")).getByTestId("row-status-pill").textContent).toBe("Needs you");
    // Still read out for screen readers.
    expect(within(rowOf("busy")).getByRole("button", { name: "Talk busy", description: /Working/ })).toBeTruthy();
    cleanup();
    // The default quiet dot repeats the group too.
    render(<TooltipProvider><ProjectRail onHide={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} /></TooltipProvider>);
    expect(within(rowOf("busy")).queryByTestId("row-status-dot")).toBeNull();
    expect(within(rowOf("asks")).queryByTestId("row-status-dot")).toBeNull();
    expect(within(rowOf("asks")).getByTestId("row-status-pill").textContent).toBe("Needs you");
  });
});

describe("status groups under a filter", () => {
  it("open a folded group while a status filter is on, and fold again once it is off", async () => {
    await boot([session("said", chatsPath, at(2), {}, "completed"), session("other", chatsPath, at(1), {}, "completed")]);
    prefs.setPrefs({ sidebarLayout: "status", sidebarSections: { "status:local:unread": "collapsed" } });
    mount();
    const header = () => screen.getByRole("button", { name: /^Unread / });
    expect(header().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Talk said" })).toBeNull();
    act(() => prefs.setPrefs({ sidebarFilters: { local: "unread" } }));
    expect(header().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Talk said" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Talk other" })).toBeTruthy();
    // The fold is remembered, not overwritten by the filter.
    expect(prefs.getPrefs().sidebarSections["status:local:unread"]).toBe("collapsed");
    act(() => prefs.setPrefs({ sidebarFilters: {} }));
    expect(header().getAttribute("aria-expanded")).toBe("false");
  });
});

describe("row shapes in the status and list layouts", () => {
  const sessionsFor = () => [
    session("busy", "/repos/web", at(3), { worktreeName: "fix-login", cwd: "/repos/web/.raccoon/worktrees/fix-login", branch: "raccoon/fix-login" }, "in_progress"),
    session("quiet", "/repos/web", at(1), { branch: "main" }),
  ];
  const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-row-sessions="${id}"]`)!;

  it("draws a session that wants attention on two fixed-height lines, an idle one on one, each with a fixed right slot", async () => {
    await boot(sessionsFor());
    prefs.setPrefs({ sidebarLayout: "status" });
    mount();
    const busy = rowOf("busy");
    expect(busy.getAttribute("data-row-lines")).toBe("2");
    expect(busy.className).toContain("h-11.5");
    const subline = within(busy).getByTestId("row-second-line");
    expect(subline.textContent).toBe("web · raccoon/fix-login");
    expect(subline.className).toContain("text-xs");
    expect(subline.className).toContain("truncate");
    const quiet = rowOf("quiet");
    expect(quiet.getAttribute("data-row-lines")).toBe("1");
    expect(within(quiet).queryByTestId("row-second-line")).toBeNull();
    // The time sits in a fixed-width slot that archive and ⋮ take over on hover, so the title never re-truncates.
    for (const row of [busy, quiet]) {
      const slot = row.querySelector<HTMLElement>("[data-row-slot]")!;
      // As wide as the archive and ⋮ that cover it, never narrower; wider only for opted-in extras such as line counts.
      expect(slot.className).toContain("min-w-12");
      expect(slot.className).toContain("shrink-0");
      expect(row.querySelector("[data-row-actions]")!.className).toContain("right-2");
    }
  });

  it("keeps an idle row's draft on its one line, after the title", async () => {
    await boot([session("quiet", "/repos/web", at(1), { worktreeName: "tidy-docs", cwd: "/repos/web/.raccoon/worktrees/tidy-docs", branch: "raccoon/tidy-docs" })]);
    prefs.setPrefs({ sidebarLayout: "status" });
    mount({ showDraftPreview: true });
    const quiet = rowOf("quiet");
    // An idle row of these layouts has no second line, and nothing after its title until there is a draft.
    expect(within(quiet).queryByTestId("row-suffix")).toBeNull();
    expect(within(quiet).queryByTestId("row-second-line")).toBeNull();
    const { setDraft, clearDrafts } = await import("@/lib/drafts");
    act(() => setDraft("quiet-tab", "Finish the summary"));
    const suffix = within(quiet).getByTestId("row-suffix");
    expect(within(suffix).getByTestId("row-draft").textContent).toBe("Finish the summary");
    // On the title's own line, giving way to it, so the row keeps its height.
    expect(suffix.parentElement).toBe(quiet.querySelector("[data-row-title]")!.parentElement);
    expect(suffix.className).toContain("max-w-[45%]");
    expect(quiet.getAttribute("data-row-lines")).toBe("1");
    act(() => clearDrafts((id) => id === "quiet-tab"));
  });

  it("draws every row on one line once the second line is off", async () => {
    await boot(sessionsFor());
    prefs.setPrefs({ sidebarLayout: "list", sidebarSecondLine: false });
    mount();
    expect(rowOf("busy").getAttribute("data-row-lines")).toBe("1");
    expect(document.querySelector('[data-testid="row-second-line"]')).toBeNull();
    act(() => prefs.setPrefs({ sidebarSecondLine: true }));
    expect(rowOf("busy").getAttribute("data-row-lines")).toBe("2");
  });

  it("lists active sessions first as two-line rows, then idle ones under a folding Idle header", async () => {
    await boot(sessionsFor());
    prefs.setPrefs({ sidebarLayout: "list" });
    mount();
    const active = document.querySelector<HTMLElement>("[data-active-sessions]")!;
    expect(within(active).getByRole("button", { name: "Talk busy" })).toBeTruthy();
    expect(rowOf("busy").getAttribute("data-row-lines")).toBe("2");
    const idle = document.querySelector<HTMLElement>("[data-status-group='idle']")!;
    expect(within(idle).getByRole("button", { name: "Idle 1" })).toBeTruthy();
    expect(within(idle).getByRole("button", { name: "Talk quiet" })).toBeTruthy();
    expect(rowOf("quiet").getAttribute("data-row-lines")).toBe("1");
    // The busy row keeps its own working mark, in its right slot: no header above it says it.
    const mark = within(rowOf("busy")).getByTestId("row-status-dot");
    expect(mark.getAttribute("data-status-tone")).toBe("working");
    expect(mark.closest("[data-row-slot]")).toBeTruthy();
  });

  it("leaves Group by Project rows one line when the second line is off, with no subline or fixed slot, and marks unread with the dot there too", async () => {
    await boot([...sessionsFor(), session("said", "/repos/web", at(2), { worktreeName: "notes", cwd: "/repos/web/.raccoon/worktrees/notes", branch: "raccoon/notes" }, "completed")]);
    prefs.setPrefs({ sidebarLayout: "simple", sidebarSecondLine: false });
    mount();
    // Here a row stands for a branch: its sessions are listed in its attribute (sessions on main fold under main).
    const branchRow = (id: string) => document.querySelector<HTMLElement>(`[data-row-sessions~="${id}"]`)!;
    for (const id of ["busy", "said"]) {
      const row = branchRow(id);
      expect(row.hasAttribute("data-row-lines")).toBe(false);
      expect(within(row).queryByTestId("row-second-line")).toBeNull();
      expect(row.querySelector("[data-row-slot]")).toBeNull();
      expect(row.className).not.toContain("h-11.5");
    }
    const said = branchRow("said");
    expect(within(said).getByTestId("row-unread-dot")).toBeTruthy();
    expect(said.querySelector("[data-row-title]")!.className).not.toContain("font-semibold");
    expect(said.querySelector("[data-row-title]")!.className).toContain("text-foreground");
  });
});

describe("swarm and run worker sessions in list layouts", () => {
  it("hides worker sessions from the top-level list and status layouts while keeping them in the store", async () => {
    await boot([
      session("main-chat", chatsPath, at(3)),
      session("run-worker", "/repos/web", at(2), { runWorker: true }),
      session("swarm-worker", "/repos/web", at(1), { branch: "swarm/abcdef12/worker-1" }),
    ]);
    for (const layout of ["list", "status"] as const) {
      prefs.setPrefs({ sidebarLayout: layout });
      mount();
      const titles = [...document.querySelectorAll("[data-row-title]")].map((title) => title.textContent);
      expect(titles, layout).toEqual(["Talk main-chat"]);
      cleanup();
    }
    expect(store.getSessions().sessions.map((entry) => entry.id)).toEqual(["main-chat", "run-worker", "swarm-worker"]);
  });
});

describe("status grouping and view controls (PRO-164)", () => {
  it("groups each session independently by live runtime status, updates counts and remembers collapsed headers", async () => {
    await boot([
      session("one", "/repos/web", at(1), {}, "in_progress"),
      session("two", "/repos/web", at(2), {}, "in_progress"),
      session("three", chatsPath, at(3)),
    ]);
    mount();
    expect(screen.getByRole("button", { name: "Talk one" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("button", { name: "View" }), { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: /^Group by/ }), { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Status" }));
    const header = screen.getByRole("button", { name: "Running 2" });
    expect(screen.getByRole("button", { name: "Idle 1" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Needs attention/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Unread/ })).toBeNull();
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Talk one" })).toBeNull();
    expect(prefs.getPrefs().sidebarSections["status:local:running"]).toBe("collapsed");
    await act(async () => {
      store.upsertSession({
        ...sessions[0],
        tabs: sessions[0].tabs.map((tab) => ({ ...tab, status: "completed" as const })),
      });
    });
    expect(screen.getByRole("button", { name: "Running 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unread 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Talk one" })).toBeTruthy();
  });

  it("combines a project with Needs you and creation order, and keeps the archive project-filtered", async () => {
    await boot([
      session("old", "/repos/web", at(1), { lastMessageAt: at(10) }, "waiting"),
      session("new", chatsPath, at(2), { link: { path: "/repos/web/" } }, "waiting"),
      session("other", "/repos/other", at(3), {}, "waiting"),
      session("read", "/repos/web", at(4)),
      session("archive", "/repos/web", at(5), { archived: true }),
      session("hidden-archive", "/repos/other", at(6), { archived: true }),
    ]);
    act(() => {
      store.selectSession(null);
      prefs.setPrefs({ sidebarLayout: "status", sidebarProject: "/repos/web", sidebarSort: "created", sidebarFilters: { local: "needs" } });
    });
    mount();
    expect(screen.queryByRole("button", { name: "Talk other" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Talk read" })).toBeNull();
    expect(screen.getByRole("button", { name: "Needs attention 2" })).toBeTruthy();
    // DOM order follows creation while the older session has newer messages.
    const buttons = screen.getAllByRole("button").map((button) => button.textContent);
    expect(buttons.findIndex((text) => text?.includes("Talk new"))).toBeLessThan(buttons.findIndex((text) => text?.includes("Talk old")));
    act(() => { prefs.setPrefs({ sidebarFilters: {} }); store.setShowArchived(true); });
    expect(screen.getByRole("button", { name: "Talk archive" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Talk hidden-archive" })).toBeNull();
  });

  it("keeps the selected session visible when its project does not match", async () => {
    await boot([session("web", "/repos/web", at(1)), session("other", "/repos/other", at(2)), session("hidden", "/repos/other", at(3))]);
    act(() => { store.selectSession("other"); prefs.setPrefs({ sidebarProject: "/repos/web", sidebarFilters: { local: "needs" } }); });
    mount();
    expect(screen.getByRole("button", { name: "Talk other" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Talk hidden" })).toBeNull();
    act(() => prefs.setPrefs({ sidebarFilters: {} }));
    expect(screen.getByRole("button", { name: "Talk web" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Talk other" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Talk hidden" })).toBeNull();
  });

  it("searches project choices with the keyboard without hover stealing focus", async () => {
    await boot([session("web", "/repos/web", at(1)), session("other", "/repos/other", at(2))]);
    act(() => store.selectSession(null));
    mount();
    fireEvent.keyDown(screen.getByRole("button", { name: "View" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByTestId("view-advanced-toggle"));
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Filters" }), { key: "ArrowRight" });
    const trigger = await screen.findByRole("menuitem", { name: /^Project/ });
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const search = await screen.findByRole("textbox", { name: "Search projects" });
    expectNoAutocorrect(search);
    await waitFor(() => expect(document.activeElement).toBe(search));
    const all = screen.getByRole("menuitemradio", { name: "All projects" });
    // With no query, mouse users still get the usual highlighted result.
    fireEvent.pointerMove(all, { pointerType: "mouse" });
    expect(document.activeElement).toBe(all);
    fireEvent.keyDown(all, { key: "ArrowUp" });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "web" } });
    expect(screen.queryByRole("menuitemradio", { name: "other" })).toBeNull();
    // Moving from the formerly hovered row fires leave before the next move.
    // Radix otherwise focuses the menu content and interrupts the typed query.
    fireEvent.pointerLeave(all, { pointerType: "mouse" });
    expect(document.activeElement).toBe(search);
    fireEvent.pointerMove(screen.getByRole("menuitemradio", { name: "web" }), { pointerType: "mouse" });
    expect(document.activeElement).toBe(search);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(all);
    fireEvent.keyDown(all, { key: "ArrowUp" });
    expect(document.activeElement).toBe(search);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(all, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "web" })));
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(prefs.getPrefs().sidebarProject).toBe("/repos/web");
    expect(screen.queryByRole("button", { name: "Talk other" })).toBeNull();
  });
});

describe("the Machines section (PRO-345)", () => {
  const machines = async (paired: boolean) => {
    const experimental = await import("@/lib/experimentalSettings");
    const connections = await import("@/lib/machineConnections");
    const { pairedMachine } = await import("@/components/machines/machineFixtures.test-utils");
    experimental.resetExperimentalSettingsForTests();
    connections.resetMachineConnectionsForTests();
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: never) => {
      if (command === "machines_list") return !paired ? [] : [pairedMachine({ machineId: "m1", name: "Mac mini" }), pairedMachine({ machineId: "m2", name: "dev-server", os: { family: "linux", version: null } })];
      if (command === "machines_connections") return !paired ? [] : [{ machineId: "m1", state: { state: "direct", route: { kind: "lan", endpoint: "ws://192.168.1.20:6768/machine/1" }, since: 1, rttMs: 3 } }, { machineId: "m2", state: { state: "offline", lastSeenAt: null, retryInMs: 10_000 } }];
      return answer(command, args);
    });
    await connections.refreshPairedMachines();
    return connections;
  };
  afterEach(async () => {
    (await import("@/lib/experimentalSettings")).resetExperimentalSettingsForTests();
    (await import("@/lib/machineConnections")).resetMachineConnectionsForTests();
    store.selectCloudWorkspace(null);
  });

  it("lists each paired machine with its state in place of the Development section, and opens its view", async () => {
    await machines(true);
    await boot([session("one", "/repos/web", new Date().toISOString())]);
    mount();
    const section = await screen.findByTestId("machines-section");
    expect(screen.queryByTestId("dev-runtime-section")).toBeNull();
    const mini = within(section).getByRole("region", { name: "Mac mini" });
    expect(within(mini).getByTestId("machine-state-label").textContent).toBe("Direct");
    expect(within(within(section).getByRole("region", { name: "dev-server" })).getByTestId("machine-state-label").textContent).toBe("Offline");
    fireEvent.click(within(mini).getByRole("button"));
    expect(store.getSessionStore().selectedCloudWorkspace).toBe("machine:m1");
  });

  it("shows nothing with no machine paired (PRO-360)", async () => {
    await machines(false);
    await boot([session("one", "/repos/web", new Date().toISOString())]);
    mount();
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_list"));
    expect(screen.queryByTestId("machines-section")).toBeNull();
  });
});

describe("status grouping shortcuts and last-response descending order", () => {
  it("orders sessions by last response descending and assigns quick-jump shortcuts sequentially across status groups and grouping changes", async () => {
    const t = (day: number) => new Date(Date.UTC(2026, 9, day)).toISOString();
    await boot([
      // Running sessions with older and newer last responses
      session("run-old", "/repos/web", t(1), { lastMessageAt: t(2) }, "in_progress"),
      session("run-new", "/repos/web", t(1), { lastMessageAt: t(9) }, "in_progress"),
      // Idle sessions whose creation dates differ from their last response timestamps
      session("idle-newest-reply", "/repos/web", t(1), { lastMessageAt: t(10) }, "idle"),
      session("idle-mid-reply", "/repos/web", t(8), { lastMessageAt: t(6) }, "idle"),
      session("idle-oldest-reply", "/repos/web", t(9), { lastMessageAt: t(3) }, "idle"),
    ]);
    act(() => {
      store.selectSession(null);
      prefs.setPrefs({ sidebarLayout: "status", sidebarGroupBy: "status", sidebarSort: "updated" });
    });
    mount();

    const { isMac } = await import("@/lib/platform");
    const mod = isMac ? "⌘" : "Ctrl+";
    // The rows in reach: a folded group's stay in the page, inert, so it can fold open smoothly.
    const rowBadges = () =>
      [...screen.getByTestId("conversation-list").querySelectorAll("[data-row-sessions]")].filter((el) => !el.closest("[inert]")).map((el) => [
        el.getAttribute("data-row-sessions"),
        el.querySelector('[data-testid="quick-jump-badge"]')?.textContent ?? null,
      ]);

    act(() => { fireEvent.keyDown(window, { key: isMac ? "Meta" : "Control", metaKey: isMac, ctrlKey: !isMac }); });

    // Running group gets ⌘1..⌘2 (ordered by lastMessageAt desc), Idle group gets ⌘3..⌘5 (ordered by lastMessageAt desc).
    expect(rowBadges()).toEqual([
      ["run-new", `${mod}1`],
      ["run-old", `${mod}2`],
      ["idle-newest-reply", `${mod}3`],
      ["idle-mid-reply", `${mod}4`],
      ["idle-oldest-reply", `${mod}5`],
    ]);

    // Mod+2 jumps to run-old (slot 2 in status grouping), NOT idle-newest-reply.
    act(() => { fireEvent.keyDown(window, { key: "2", code: "Digit2", metaKey: isMac, ctrlKey: !isMac }); });
    expect(store.getSessionStore().selectedSessionId).toBe("run-old");

    // Collapsing the Running group renumbers the rows still drawn: the open session, kept under its header, then Idle.
    fireEvent.click(screen.getByRole("button", { name: "Running 2" }));
    expect(rowBadges()).toEqual([
      ["run-old", `${mod}1`],
      ["idle-newest-reply", `${mod}2`],
      ["idle-mid-reply", `${mod}3`],
      ["idle-oldest-reply", `${mod}4`],
    ]);

    // Next and Previous session go down the list as grouped, into a folded group too, and around its ends.
    const { stepVisibleSession } = await import("@/lib/sessionNavigation");
    const steps = (direction: 1 | -1, count: number) => Array.from({ length: count }, () => {
      act(() => stepVisibleSession(direction));
      return store.getSessionStore().selectedSessionId;
    });
    expect(steps(1, 5)).toEqual(["idle-newest-reply", "idle-mid-reply", "idle-oldest-reply", "run-new", "run-old"]);
    expect(steps(-1, 3)).toEqual(["run-new", "idle-oldest-reply", "idle-mid-reply"]);
    act(() => store.selectSession("run-old"));

    // Group by None numbers them as that list draws them: active sessions, then idle ones, each by last response.
    act(() => prefs.setPrefs({ sidebarLayout: "list", sidebarGroupBy: "none" }));
    expect(rowBadges()).toEqual([
      ["run-new", `${mod}1`],
      ["run-old", `${mod}2`],
      ["idle-newest-reply", `${mod}3`],
      ["idle-mid-reply", `${mod}4`],
      ["idle-oldest-reply", `${mod}5`],
    ]);
    // Folded, its Idle group's rows give up their numbers.
    fireEvent.click(screen.getByRole("button", { name: "Idle 3" }));
    expect(rowBadges().map(([, badge]) => badge)).toEqual([`${mod}1`, `${mod}2`]);
    fireEvent.click(screen.getByRole("button", { name: "Idle 3" }));

    act(() => store.selectSession("run-new"));
    expect(steps(1, 5)).toEqual(["run-old", "idle-newest-reply", "idle-mid-reply", "idle-oldest-reply", "run-new"]);
    act(() => store.selectSession("run-old"));

    // Mod+3 now jumps to idle-newest-reply.
    act(() => { fireEvent.keyDown(window, { key: "3", code: "Digit3", metaKey: isMac, ctrlKey: !isMac }); });
    expect(store.getSessionStore().selectedSessionId).toBe("idle-newest-reply");

    act(() => { fireEvent.keyUp(window, { key: isMac ? "Meta" : "Control", metaKey: false, ctrlKey: false }); });
  });
});
